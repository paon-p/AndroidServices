package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestTransferPublish(t *testing.T) {
	inbox := t.TempDir()
	transfer := newTransfer(context.Background(), inbox)
	content := []byte("WebRTC 文件直传")
	size := int64(len(content))
	name := "测试.txt"
	if err := transfer.start(name, &size); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(transfer.cleanup)
	if err := transfer.writeChunk(content); err != nil {
		t.Fatal(err)
	}
	if err := transfer.publish(); err != nil {
		t.Fatal(err)
	}
	transfer.cleanup()
	saved, err := os.ReadFile(filepath.Join(inbox, name))
	if err != nil || !bytes.Equal(saved, content) {
		t.Fatalf("saved file did not match: %v", err)
	}
	files, err := os.ReadDir(inbox)
	if err != nil || len(files) != 1 {
		t.Fatalf("inbox still contains a temporary file: %v", err)
	}
}

func TestTransferDoesNotReplaceFileCreatedConcurrently(t *testing.T) {
	inbox := t.TempDir()
	transfer := newTransfer(context.Background(), inbox)
	var size int64
	name := "existing.txt"
	if err := transfer.start(name, &size); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(transfer.cleanup)
	target := filepath.Join(inbox, name)
	if err := os.WriteFile(target, []byte("existing"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := transfer.publish(); err == nil {
		t.Fatal("expected a collision error")
	}
	saved, err := os.ReadFile(target)
	if err != nil || string(saved) != "existing" {
		t.Fatalf("existing file changed: %v", err)
	}
}

func TestTransferRejectsPathAndIncompleteContent(t *testing.T) {
	inbox := t.TempDir()
	transfer := newTransfer(context.Background(), inbox)
	size := int64(1)
	for _, name := range []string{"../outside", `..\outside`, "bad\nname", ".hidden"} {
		if err := transfer.start(name, &size); err == nil {
			t.Fatalf("accepted unsafe file name %q", name)
		}
	}
	if err := transfer.start("incomplete.txt", &size); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(transfer.cleanup)
	if err := transfer.writeChunk([]byte("too long")); err == nil {
		t.Fatal("accepted more bytes than declared")
	}
	if err := transfer.publish(); err == nil {
		t.Fatal("published incomplete content")
	}
	transfer.cleanup()
	files, err := os.ReadDir(inbox)
	if err != nil || len(files) != 0 {
		t.Fatalf("failed transfer left a file: %v", err)
	}
}
