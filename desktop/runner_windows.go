//go:build windows

package main

// Windows 平台的执行辅助：临时文件与窗口隐藏。

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

// createTempIn 在工作区根目录下创建临时文件。
func createTempIn(dir, pattern string) (*os.File, error) {
	if dir == "" {
		dir = "."
	}
	return os.CreateTemp(dir, pattern)
}

// removeQuiet 删除文件，忽略错误。
// 临时脚本删不掉不是用户需要处理的错误，不该冒泡。
func removeQuiet(name string) {
	_ = os.Remove(name)
}

// hideWindow 阻止子进程创建黑色控制台窗口。
//
// 为什么需要：GUI 构建（-H windowsgui）本身没有控制台，但 exec 启动的
// python.exe 是控制台程序，默认会凭空弹出一个黑窗口，然后又消失。
// CREATE_NO_WINDOW 让它完全不可见。
//
// 注意：这不让进程"后台化"，它仍然正常继承管道，只是不分配控制台。
func hideWindow(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= 0x08000000 // CREATE_NO_WINDOW
}

// 确保 filepath 被使用（writeTempScript 里用到，此处仅为显式依赖声明）。
var _ = filepath.Base
