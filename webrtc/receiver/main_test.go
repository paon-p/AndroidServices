package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestReceiverTransfersFileOverDataChannel(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	peer, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	channel, err := peer.CreateDataChannel("file", nil)
	if err != nil {
		t.Fatal(err)
	}
	opened := make(chan struct{})
	channel.OnOpen(func() { close(opened) })
	controls := make(chan controlMessage, 2)
	channel.OnMessage(func(msg webrtc.DataChannelMessage) {
		var command controlMessage
		if msg.IsString && json.Unmarshal(msg.Data, &command) == nil {
			controls <- command
		}
	})

	local, err := peer.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(peer)
	if err := peer.SetLocalDescription(local); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gathered:
	case <-ctx.Done():
		t.Fatal("sender did not collect ICE candidates")
	}
	offerMessage := offer{ID: "test", Offer: *peer.LocalDescription()}
	answers := make(chan answer, 1)
	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer dev-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /api/next":
			json.NewEncoder(w).Encode(offerMessage)
		case "POST /api/answer":
			var message answer
			if json.NewDecoder(r.Body).Decode(&message) != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			answers <- message
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer broker.Close()
	inbox := t.TempDir()
	receiver := &receiver{baseURL: broker.URL, token: "dev-token", inbox: inbox, http: broker.Client()}
	pending, err := receiver.next(ctx)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		receiver.handle(ctx, pending)
	}()
	defer func() {
		cancel()
		<-done
	}()
	select {
	case negotiated := <-answers:
		if negotiated.ID != "test" || negotiated.Answer == nil {
			t.Fatal("receiver did not negotiate an answer")
		}
		if err := peer.SetRemoteDescription(*negotiated.Answer); err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("receiver timed out before returning an answer")
	}
	select {
	case <-opened:
	case <-ctx.Done():
		t.Fatal("data channel did not open")
	}
	if err := channel.SendText(`{"type":"file","name":"sample.txt","size":5}`); err != nil {
		t.Fatal(err)
	}
	select {
	case reply := <-controls:
		if reply.Type != "ready" {
			t.Fatalf("expected ready acknowledgment, got %q", reply.Type)
		}
	case <-ctx.Done():
		t.Fatal("no ready acknowledgment")
	}
	if err := channel.Send([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	if err := channel.SendText(`{"type":"end"}`); err != nil {
		t.Fatal(err)
	}
	select {
	case reply := <-controls:
		if reply.Type != "complete" || reply.Name != "sample.txt" || reply.Size == nil || *reply.Size != 5 {
			t.Fatalf("incorrect completion acknowledgment: %+v", reply)
		}
	case <-ctx.Done():
		t.Fatal("no completion acknowledgment")
	}
	content, err := os.ReadFile(filepath.Join(inbox, "sample.txt"))
	if err != nil || !bytes.Equal(content, []byte("hello")) {
		t.Fatalf("incorrect received content: %v", err)
	}
}
