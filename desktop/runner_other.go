//go:build !windows

package main

// 非 Windows 平台的执行辅助：临时文件与窗口隐藏（无操作）。

import (
	"os"
	"os/exec"
)

// createTempIn 在工作区根目录下创建临时文件。
func createTempIn(dir, pattern string) (*os.File, error) {
	if dir == "" {
		dir = "."
	}
	return os.CreateTemp(dir, pattern)
}

// removeQuiet 删除文件，忽略错误。
func removeQuiet(name string) {
	_ = os.Remove(name)
}

// hideWindow 在类 Unix 平台上没有意义：终端窗口由启动方决定。
func hideWindow(cmd *exec.Cmd) {}
