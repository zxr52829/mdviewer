package main

// 代码执行：把当前文档作为脚本喂给本机解释器，捕获 stdout/stderr 回传前端。
//
// 定位与边界（必须先读）：
//   - 这是「本机脚本启动器」，不是沙箱。用当前用户的权限执行，
//     与在终端里 `python x.py` 等价。它不提供隔离、不提权、不联网限制。
//   - 只对白名单语言开放（见 runnerTargets）。白名单是"有没有装解释器"的现实约束，
//     不是安全边界。
//   - 必须超时：死循环脚本会让进程一直挂着。默认 10 秒，可配。
//   - 必须限量：print 死循环会把内存打满，输出上限 1 MiB 后截断并如实标注。
//   - 工作目录固定为工作区根目录：脚本里的相对路径才有可预期的语义。
//
// 为什么放后端而不是前端 eval：
//   - 前端 eval 只能跑 JS，跑不了 Python；且同源策略下拿不到子进程。
//   - 但前端的 JS 执行也不需要后端 —— 用 new Function 即可（见前端实现），
//     那条路不经过这里。

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	// 单次执行超时。死循环脚本靠它兜底。
	runTimeout = 10 * time.Second
	// stderr+stdout 合计上限。超出即截断，不静默：返回值里带 truncated=true。
	runMaxOutput = 1 << 20 // 1 MiB
)

// runnerTarget 描述一种可执行语言如何启动。
type runnerTarget struct {
	// label 给人看
	label string
	// candidates 是解释器候选命令名，按顺序试第一个能启动的
	candidates []string
	// args 不含脚本路径；脚本路径会被追加到末尾
	args []string
	// ext 写临时文件时用的扩展名（决定解释器行为，如 Python 需要 .py）
	ext string
}

// runnerTargets 是语言 → 执行方式的映射。
//
// 只列本机能真正跑起来的几种。未列出的语言前端会禁用运行按钮并说明原因，
// 而不是假装支持然后报一个看不懂的错。
var runnerTargets = map[string]runnerTarget{
	"python": {
		label:      "Python",
		candidates: []string{"python", "python3", "py"},
		args:       []string{"-u"}, // -u 关掉缓冲，否则 print 要等进程结束才出来
		ext:        ".py",
	},
	"javascript": {
		label:      "Node.js",
		candidates: []string{"node"},
		args:       []string{},
		ext:        ".mjs",
	},
	"shell": {
		label:      "Shell",
		candidates: []string{"bash", "sh"},
		args:       []string{},
		ext:        ".sh",
	},
	"powershell": {
		label:      "PowerShell",
		candidates: []string{"powershell", "pwsh"},
		args:       []string{"-NoProfile", "-NonInteractive", "-File"},
		ext:        ".ps1",
	},
}

// runRequest 是前端发来的执行请求。
type runRequest struct {
	// Language 决定用哪个解释器
	Language string `json:"language"`
	// Code 是要执行的源码全文
	Code string `json:"code"`
	// Stdin 可选，喂给进程的标准输入（交互式脚本用）
	Stdin string `json:"stdin"`
}

// runResponse 是执行结果。
type runResponse struct {
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr"`
	ExitCode  int    `json:"exitCode"`
	Duration  int64  `json:"durationMs"`
	TimedOut  bool   `json:"timedOut"`
	Truncated bool   `json:"truncated"`
	// Command 是实际执行的命令行，便于用户复现
	Command string `json:"command"`
}

// limitedBuffer 在超过上限后截断，并记下"发生过截断"。
//
// 为什么不用 bytes.Buffer + 事后判断长度：print 死循环每秒能吐几十 MB，
// 事后判断意味着先吃掉全部内存。这里在写入时就封顶。
type limitedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.buf.Len() >= b.limit {
		b.truncated = true
		// 返回 len(p) 而非 0：对 io.Writer 撒谎会被上层当成"写失败"，
		// 那会让子进程收到 EPIPE 而提前死掉，掩盖真实行为。
		return len(p), nil
	}
	room := b.limit - b.buf.Len()
	if len(p) > room {
		b.buf.Write(p[:room])
		b.truncated = true
		return len(p), nil
	}
	b.buf.Write(p)
	return len(p), nil
}

func (b *limitedBuffer) String() string { return b.buf.String() }

// runCode 执行一段代码，返回结构化结果。
//
// 错误分两类，语义不同：
//   - 环境错误（语言不支持 / 解释器找不到）：返回 error，前端提示"没装解释器"
//   - 脚本错误（语法错、抛异常、非零退出）：不是 error，正常返回，
//     把 stderr 与退出码交给前端 —— 那是脚本的正常结果，不是接口失败
func (s *server) runCode(req *runRequest) (*runResponse, error) {
	target, ok := runnerTargets[strings.ToLower(strings.TrimSpace(req.Language))]
	if !ok {
		return nil, errors.New("该语言暂不支持直接运行：" + req.Language)
	}
	if strings.TrimSpace(req.Code) == "" {
		return nil, errors.New("代码为空")
	}

	cmdPath, err := resolveInterpreter(target.candidates)
	if err != nil {
		return nil, err
	}

	// 写临时脚本而不是 `-c`：多行代码经命令行转义极易出错，
	// 且报错里带文件路径与行号，定位体验好得多。
	tmpFile, cleanup, err := writeTempScript(s.getRoot(), target.ext, req.Code)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	ctx, cancel := context.WithTimeout(context.Background(), runTimeout)
	defer cancel()

	args := append([]string{}, target.args...)
	args = append(args, tmpFile)
	cmd := exec.CommandContext(ctx, cmdPath, args...)
	cmd.Dir = s.getRoot()
	hideWindow(cmd) // Windows 下不要弹出黑色控制台窗口

	stdout := &limitedBuffer{limit: runMaxOutput}
	stderr := &limitedBuffer{limit: runMaxOutput}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if req.Stdin != "" {
		cmd.Stdin = strings.NewReader(req.Stdin)
	}

	started := time.Now()
	runErr := cmd.Run()
	elapsed := time.Since(started)

	resp := &runResponse{
		Stdout:    stdout.String(),
		Stderr:    stderr.String(),
		Duration:  elapsed.Milliseconds(),
		Truncated: stdout.truncated || stderr.truncated,
		Command:   strings.Join(append([]string{filepath.Base(cmdPath)}, args...), " "),
	}

	// 超时优先判定：此时 cmd.Run 也会返回 error，但那是被 kill 的结果，
	// 报"执行失败"会误导用户以为是语法错
	if ctx.Err() == context.DeadlineExceeded {
		resp.TimedOut = true
		resp.ExitCode = -1
		return resp, nil
	}

	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			// 脚本自己以非零码退出，属正常结果
			resp.ExitCode = exitErr.ExitCode()
			return resp, nil
		}
		// 真正的执行失败（解释器崩了 / 权限 / 路径）
		return nil, errors.New("启动解释器失败：" + runErr.Error())
	}

	resp.ExitCode = 0
	return resp, nil
}

// resolveInterpreter 按候选顺序找一个可用的解释器。
func resolveInterpreter(candidates []string) (string, error) {
	var tried []string
	for _, name := range candidates {
		path, err := exec.LookPath(name)
		if err == nil {
			return path, nil
		}
		tried = append(tried, name)
	}
	return "", errors.New(
		"找不到可用的解释器（已尝试：" + strings.Join(tried, ", ") +
			"）。请确认已安装并在 PATH 中。")
}

// writeTempScript 把代码写到工作区根下的临时文件，返回路径与清理函数。
//
// 为什么落在工作区而不是系统 temp：一是符合"所有写盘都在工作区内"的约束，
// 二是脚本里的相对路径 import 能正常工作。
func writeTempScript(dir, ext, code string) (string, func(), error) {
	f, err := createTempIn(dir, "mdviewer-run-*"+ext)
	if err != nil {
		return "", nil, errors.New("创建临时脚本失败：" + err.Error())
	}
	name := f.Name()
	cleanup := func() {
		f.Close()
		removeQuiet(name)
	}
	if _, err := io.WriteString(f, code); err != nil {
		cleanup()
		return "", nil, errors.New("写入临时脚本失败：" + err.Error())
	}
	if err := f.Close(); err != nil {
		removeQuiet(name)
		return "", nil, errors.New("关闭临时脚本失败：" + err.Error())
	}
	return name, func() { removeQuiet(name) }, nil
}

/* ---------------- HTTP 处理器 ---------------- */

// handleRun 执行前端发来的代码。
func (s *server) handleRun(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "需要 POST"})
		return
	}
	var req runRequest
	if err := decodeBodyUTF8(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	resp, err := s.runCode(&req)
	if err != nil {
		// 环境类错误（语言不支持 / 找不到解释器）用 400，前端据此给安装提示
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleRunInfo 报告哪些语言可以运行、用的是哪个解释器。
//
// 为什么需要它：前端不该在点运行才失败。启动时问一次，把不能运行的语言
// 的按钮直接禁用并说明原因，比让用户点了再看报错好。
func (s *server) handleRunInfo(w http.ResponseWriter, r *http.Request) {
	type entry struct {
		Language  string `json:"language"`
		Label     string `json:"label"`
		Available bool   `json:"available"`
		Command   string `json:"command,omitempty"`
	}
	out := make([]entry, 0, len(runnerTargets))
	for lang, target := range runnerTargets {
		path, err := resolveInterpreter(target.candidates)
		out = append(out, entry{
			Language:  lang,
			Label:     target.label,
			Available: err == nil,
			Command:   path,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"targets":    out,
		"timeoutMs":  runTimeout.Milliseconds(),
		"maxOutput":  runMaxOutput,
	})
}
