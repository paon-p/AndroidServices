package main

import "golang.org/x/sys/unix"

func publishNoReplace(partial string, target string) error {
	// Android can deny hard links even inside the application's own directory.
	return unix.Renameat2(unix.AT_FDCWD, partial, unix.AT_FDCWD, target, unix.RENAME_NOREPLACE)
}
