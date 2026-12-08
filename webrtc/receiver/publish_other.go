//go:build !android

package main

import "os"

func publishNoReplace(partial string, target string) error {
	return os.Link(partial, target)
}
