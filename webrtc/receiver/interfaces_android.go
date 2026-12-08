package main

import (
	"os/exec"
	"strconv"
	"strings"

	"github.com/wlynxg/anet"
)

func init() {
	// A pure Go Android build cannot ask the NDK for the platform API level.
	// Android 11 and later need anet's alternate network-interface enumeration.
	value, err := exec.Command("/system/bin/getprop", "ro.build.version.sdk").Output()
	if err != nil {
		anet.SetAndroidVersion(11)
		return
	}
	level, err := strconv.Atoi(strings.TrimSpace(string(value)))
	if err != nil || level >= 30 {
		anet.SetAndroidVersion(11)
	}
}
