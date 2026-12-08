package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/pion/webrtc/v4"
)

const (
	maxSignalBytes = 128 * 1024
	iceTimeout     = 12 * time.Second
	idleTimeout    = 45 * time.Second
	maxSession     = 30 * time.Minute
)

type receiver struct {
	baseURL string
	token   string
	inbox   string
	ice     webrtc.Configuration
	http    *http.Client
}

type offer struct {
	ID    string                    `json:"id"`
	Offer webrtc.SessionDescription `json:"offer"`
}

type answer struct {
	ID     string                     `json:"id"`
	Answer *webrtc.SessionDescription `json:"answer,omitempty"`
	Error  string                     `json:"error,omitempty"`
}

func main() {
	baseURL := flag.String("url", "", "HTTPS signaling base URL (HTTP allowed for loopback tests)")
	tokenFile := flag.String("token-file", "", "file with the agent bearer token")
	inbox := flag.String("inbox", "", "private directory for received files")
	stun := flag.String("stun", "stun:stun.l.google.com:19302", "STUN URL; set to none to disable")
	flag.Parse()

	if *inbox == "" || *tokenFile == "" || !validBaseURL(*baseURL) {
		log.Fatal("a valid -url, -token-file and -inbox are required")
	}
	if *stun != "none" && !strings.HasPrefix(*stun, "stun:") && !strings.HasPrefix(*stun, "stuns:") {
		log.Fatal("-stun must be a STUN URL or none")
	}
	contents, err := os.ReadFile(*tokenFile)
	if err != nil {
		log.Fatal("could not read agent token")
	}
	token := strings.TrimSpace(string(contents))
	if token == "" || strings.ContainsAny(token, " \t\r\n") {
		log.Fatal("invalid agent token")
	}
	if err := os.MkdirAll(*inbox, 0700); err != nil {
		log.Fatal("could not prepare the inbox")
	}
	config := webrtc.Configuration{}
	if *stun != "none" {
		config.ICEServers = []webrtc.ICEServer{{URLs: []string{*stun}}}
	}
	r := &receiver{
		baseURL: strings.TrimRight(*baseURL, "/"), token: token, inbox: *inbox, ice: config,
		http: &http.Client{
			Timeout: 45 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	r.run(ctx)
}

func validBaseURL(value string) bool {
	address, err := url.Parse(value)
	if err != nil || address.Hostname() == "" || address.User != nil || address.RawQuery != "" || address.Fragment != "" {
		return false
	}
	if address.Scheme == "https" {
		return true
	}
	ip := net.ParseIP(address.Hostname())
	return address.Scheme == "http" && ip != nil && ip.IsLoopback()
}

func (r *receiver) run(ctx context.Context) {
	log.Print("WebRTC receiver started")
	for ctx.Err() == nil {
		offer, err := r.next(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Print("could not receive signaling offer; retrying")
			select {
			case <-ctx.Done():
				return
			case <-time.After(3 * time.Second):
			}
			continue
		}
		if offer != nil {
			r.handle(ctx, offer)
		}
	}
}

func (r *receiver) request(ctx context.Context, method string, path string, body io.Reader) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, method, r.baseURL+path, body)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+r.token)
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	return r.http.Do(request)
}

func (r *receiver) next(ctx context.Context) (*offer, error) {
	response, err := r.request(ctx, http.MethodGet, "/api/next", nil)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNoContent {
		return nil, nil
	}
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("signaling HTTP %d", response.StatusCode)
	}
	var received offer
	err = json.NewDecoder(io.LimitReader(response.Body, maxSignalBytes)).Decode(&received)
	if err != nil || received.ID == "" || received.Offer.Type != webrtc.SDPTypeOffer || received.Offer.SDP == "" {
		return nil, errors.New("invalid signaling offer")
	}
	return &received, nil
}

func (r *receiver) sendAnswer(ctx context.Context, value answer) error {
	ctx, stop := context.WithTimeout(ctx, 10*time.Second)
	defer stop()
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	response, err := r.request(ctx, http.MethodPost, "/api/answer", bytes.NewReader(data))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("signaling HTTP %d", response.StatusCode)
	}
	return nil
}

func (r *receiver) handle(ctx context.Context, input *offer) {
	ctx, stop := context.WithTimeout(ctx, maxSession)
	defer stop()
	peer, err := webrtc.NewPeerConnection(r.ice)
	if err != nil {
		r.reject(ctx, input.ID)
		return
	}
	defer peer.Close()
	transfer := newTransfer(ctx, r.inbox)
	defer transfer.cleanup()
	peer.OnDataChannel(transfer.openChannel)
	peer.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
			transfer.connectionClosed()
		}
	})

	description, err := prepareAnswer(ctx, peer, input.Offer)
	if err != nil {
		r.reject(ctx, input.ID)
		return
	}
	if err := r.sendAnswer(ctx, answer{ID: input.ID, Answer: description}); err != nil {
		log.Print("could not return signaling answer")
		return
	}
	transfer.wait()
}

func prepareAnswer(ctx context.Context, peer *webrtc.PeerConnection, offer webrtc.SessionDescription) (*webrtc.SessionDescription, error) {
	if err := peer.SetRemoteDescription(offer); err != nil {
		return nil, err
	}
	description, err := peer.CreateAnswer(nil)
	if err != nil {
		return nil, err
	}
	gathered := webrtc.GatheringCompletePromise(peer)
	if err := peer.SetLocalDescription(description); err != nil {
		return nil, err
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-gathered:
	case <-time.After(iceTimeout):
		// Include the candidates collected before the signaling deadline.
	}
	return peer.LocalDescription(), nil
}

func (r *receiver) reject(ctx context.Context, id string) {
	log.Print("could not negotiate the WebRTC connection")
	if err := r.sendAnswer(ctx, answer{ID: id, Error: "could not negotiate the WebRTC connection"}); err != nil && ctx.Err() == nil {
		log.Print("could not return signaling rejection")
	}
}
