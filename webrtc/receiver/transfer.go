package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/pion/webrtc/v4"
)

const (
	maxFileBytes = 512 * 1024 * 1024
	maxChunk     = 32 * 1024
	maxControl   = 4096
	closeGrace   = 5 * time.Second
)

type controlMessage struct {
	Type string `json:"type"`
	Name string `json:"name"`
	Size *int64 `json:"size"`
}

type transfer struct {
	ctx      context.Context
	inbox    string
	activity chan struct{}
	terminal chan struct{}
	closed   chan struct{}
	close    sync.Once
	mu       sync.Mutex
	channel  *webrtc.DataChannel
	partial  *os.File
	name     string
	want     int64
	received int64
	done     bool
}

func newTransfer(ctx context.Context, inbox string) *transfer {
	return &transfer{
		ctx: ctx, inbox: inbox, activity: make(chan struct{}, 1),
		terminal: make(chan struct{}), closed: make(chan struct{}),
	}
}

func (t *transfer) connectionClosed() {
	t.close.Do(func() { close(t.closed) })
}

func (t *transfer) openChannel(channel *webrtc.DataChannel) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.done || t.channel != nil || channel.Label() != "file" || !channel.Ordered() ||
		channel.MaxRetransmits() != nil || channel.MaxPacketLifeTime() != nil {
		t.connectionClosed()
		return
	}
	t.channel = channel
	channel.OnClose(t.connectionClosed)
	channel.OnError(func(error) { t.connectionClosed() })
	channel.OnMessage(t.onMessage)
}

func (t *transfer) wait() {
	timer := time.NewTimer(idleTimeout)
	defer timer.Stop()
	for {
		select {
		case <-t.ctx.Done():
			return
		case <-t.closed:
			return
		case <-timer.C:
			return
		case <-t.activity:
			timer.Reset(idleTimeout)
		case <-t.terminal:
			// Allow time for the terminal acknowledgment to reach the browser.
			select {
			case <-t.ctx.Done():
			case <-t.closed:
			case <-time.After(closeGrace):
			}
			return
		}
	}
}

func (t *transfer) onMessage(message webrtc.DataChannelMessage) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.done || t.ctx.Err() != nil {
		return
	}
	select {
	case t.activity <- struct{}{}:
	default:
	}
	if !message.IsString {
		if err := t.writeChunk(message.Data); err != nil {
			t.fail(err)
		}
		return
	}
	var command controlMessage
	if len(message.Data) > maxControl || json.Unmarshal(message.Data, &command) != nil {
		t.fail(errors.New("invalid transfer message"))
		return
	}
	switch command.Type {
	case "file":
		if err := t.start(command.Name, command.Size); err != nil {
			t.fail(err)
			return
		}
		t.reply(map[string]string{"type": "ready"})
	case "end":
		if err := t.publish(); err != nil {
			t.fail(err)
			return
		}
		log.Printf("WebRTC file received (%d bytes)", t.received)
		t.reply(struct {
			Type string `json:"type"`
			Name string `json:"name"`
			Size int64  `json:"size"`
		}{Type: "complete", Name: t.name, Size: t.received})
		t.finish()
	default:
		t.fail(errors.New("unknown transfer message"))
	}
}

func (t *transfer) reply(value any) {
	data, err := json.Marshal(value)
	if err != nil || t.channel.SendText(string(data)) != nil {
		t.connectionClosed()
	}
}

func (t *transfer) fail(err error) {
	t.reply(map[string]string{"type": "error", "message": err.Error()})
	t.finish()
}

func (t *transfer) finish() {
	t.done = true
	close(t.terminal)
}

func safeFilename(name string) bool {
	if name == "" || len(name) > 240 || !utf8.ValidString(name) || strings.TrimSpace(name) != name ||
		strings.HasPrefix(name, ".") || strings.HasSuffix(name, ".") || strings.ContainsAny(name, `/\:*?"<>|`) ||
		!filepath.IsLocal(name) {
		return false
	}
	return strings.IndexFunc(name, func(character rune) bool {
		return unicode.IsControl(character) || unicode.Is(unicode.Bidi_Control, character)
	}) == -1
}

func (t *transfer) start(name string, size *int64) error {
	if t.partial != nil || !safeFilename(name) || size == nil || *size < 0 || *size > maxFileBytes {
		return errors.New("invalid file name or size")
	}
	_, err := os.Lstat(filepath.Join(t.inbox, name))
	if err == nil {
		return errors.New("a file with this name already exists")
	}
	if !errors.Is(err, os.ErrNotExist) {
		return errors.New("could not inspect the inbox")
	}
	partial, err := os.CreateTemp(t.inbox, ".webrtc-upload-*")
	if err != nil {
		return errors.New("could not create an inbox file")
	}
	t.partial, t.name, t.want = partial, name, *size
	return nil
}

func (t *transfer) writeChunk(data []byte) error {
	if t.partial == nil || len(data) == 0 || len(data) > maxChunk || int64(len(data)) > t.want-t.received {
		return errors.New("unexpected file data")
	}
	written, err := t.partial.Write(data)
	if err != nil || written != len(data) {
		return errors.New("could not write to the inbox")
	}
	t.received += int64(written)
	return nil
}

func (t *transfer) publish() error {
	if t.partial == nil || t.received != t.want {
		return errors.New("file transfer was incomplete")
	}
	if t.ctx.Err() != nil {
		return errors.New("file transfer was canceled")
	}
	if err := t.partial.Sync(); err != nil {
		return errors.New("could not save the inbox file")
	}
	if err := t.partial.Close(); err != nil {
		return errors.New("could not close the inbox file")
	}
	if t.ctx.Err() != nil {
		return errors.New("file transfer was canceled")
	}
	if err := publishNoReplace(t.partial.Name(), filepath.Join(t.inbox, t.name)); err != nil {
		if errors.Is(err, os.ErrExist) {
			return errors.New("a file with this name already exists")
		}
		return errors.New("could not publish the inbox file")
	}
	return nil
}

func (t *transfer) cleanup() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.done = true
	if t.partial != nil {
		t.partial.Close()
		if err := os.Remove(t.partial.Name()); err != nil && !errors.Is(err, os.ErrNotExist) {
			log.Print("could not remove partial inbox file")
		}
		t.partial = nil
	}
}
