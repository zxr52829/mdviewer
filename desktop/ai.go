package main

// AI 代码改写代理。
//
// 设计约束：
//  1. API key 只存在于 Go 进程与本机配置文件，绝不通过任何 /api/* 返回给前端。
//     前端只能查到「是否已配置」，拿不到内容。
//  2. 前端不直连 DeepSeek —— 一是 key 会进前端代码（仓库有公开镜像），
//     二是浏览器跨域调 api.deepseek.com 会被 CORS 挡掉。
//  3. 只做「选区改写」这一件事：输入原文 + 指令 + 上下文，输出完整替换文本。
//     不做多轮对话、不做工具调用，保持行为可预测、可 diff、可撤销。

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	deepseekEndpoint = "https://api.deepseek.com/chat/completions"
	deepseekModel    = "deepseek-chat"
	// 单次请求的正文上限。编辑器是文本工具，超过这个量级的选区
	// 既超出模型有效上下文，也说明用户误选（比如全选整个大文件）。
	maxSelectionBytes = 200 * 1024
	maxOutputTokens   = 4096
)

// aiConfig 是落盘配置。Key 字段带 json tag，但永远不会被序列化进任何响应。
type aiConfig struct {
	APIKey string `json:"apiKey"`
	Model  string `json:"model,omitempty"`
}

// aiConfigPath 返回配置文件位置：%APPDATA%/mdviewer/ai.json。
// 与工作根目录无关 —— 换工作区不该丢 key。
func aiConfigPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "mdviewer", "ai.json"), nil
}

func loadAIConfig() (aiConfig, error) {
	cfg := aiConfig{}
	path, err := aiConfigPath()
	if err != nil {
		// 连配置目录都拿不到时，仍然允许环境变量兜底
		cfg.APIKey = strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY"))
		return cfg, err
	}
	raw, readErr := os.ReadFile(path)
	if readErr == nil {
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return aiConfig{}, fmt.Errorf("配置文件损坏: %w", err)
		}
	} else if !os.IsNotExist(readErr) {
		return cfg, readErr
	}
	// 环境变量优先：便于临时覆盖而不写盘。
	// 注意这一步必须在「文件不存在」分支之后，不能提前 return。
	if env := strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY")); env != "" {
		cfg.APIKey = env
	}
	return cfg, nil
}

func saveAIConfig(cfg aiConfig) error {
	path, err := aiConfigPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	// 0600：仅当前用户可读。这层权限在 Windows 上语义较弱，
	// 但配合「永不回传」已经足够；不要把它当成加密。
	return os.WriteFile(path, raw, 0o600)
}

/* ---------------- HTTP 处理器 ---------------- */

// handleAIStatus 报告 AI 能力状态。只回布尔与模型名，绝不回 key。
func (s *server) handleAIStatus(w http.ResponseWriter, r *http.Request) {
	cfg, err := loadAIConfig()
	configured := err == nil && strings.TrimSpace(cfg.APIKey) != ""
	model := deepseekModel
	if cfg.Model != "" {
		model = cfg.Model
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"configured": configured,
		"model":      model,
		"source":     aiKeySource(),
	})
}

// aiKeySource 说明 key 从哪来，便于用户排查"设了却不生效"。
func aiKeySource() string {
	if strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY")) != "" {
		return "env"
	}
	if path, err := aiConfigPath(); err == nil {
		if _, statErr := os.Stat(path); statErr == nil {
			return "file"
		}
	}
	return "none"
}

// handleAISaveKey 保存 key。请求体 {apiKey}。
func (s *server) handleAISaveKey(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "需要 POST", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		APIKey string `json:"apiKey"`
		Model  string `json:"model"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8*1024)).Decode(&body); err != nil {
		http.Error(w, "请求体不是 JSON", http.StatusBadRequest)
		return
	}
	key := strings.TrimSpace(body.APIKey)
	// 允许清空（用户想删掉 key），但不允许写入明显不是 key 的东西
	if key != "" && len(key) < 16 {
		http.Error(w, "key 长度不合理", http.StatusBadRequest)
		return
	}
	cfg, _ := loadAIConfig()
	cfg.APIKey = key
	if m := strings.TrimSpace(body.Model); m != "" {
		cfg.Model = m
	}
	if err := saveAIConfig(cfg); err != nil {
		http.Error(w, "保存失败: "+err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "configured": key != ""})
}

// aiRewriteRequest 是前端发来的改写请求。
type aiRewriteRequest struct {
	// Selected 是用户选中的原文，将被整体替换。
	Selected string `json:"selected"`
	// Instruction 是自然语言指令，如"改成 async/await"。
	Instruction string `json:"instruction"`
	// Language 用于让模型按对应语法作答。
	Language string `json:"language"`
	// Context 是选区前后各若干行，仅供模型理解，不参与替换。
	ContextBefore string `json:"contextBefore"`
	ContextAfter  string `json:"contextAfter"`
}

// handleAIRewrite 执行一次选区改写，返回完整替换文本。
//
// 非流式：改写结果需要整体 diff 后再应用，流式对这里没有收益。
func (s *server) handleAIRewrite(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "需要 POST", http.StatusMethodNotAllowed)
		return
	}

	cfg, err := loadAIConfig()
	if err != nil {
		http.Error(w, "读取配置失败: "+err.Error(), http.StatusInternalServerError)
		return
	}
	if strings.TrimSpace(cfg.APIKey) == "" {
		http.Error(w, "未配置 DeepSeek API key", http.StatusPreconditionFailed)
		return
	}

	var req aiRewriteRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, maxSelectionBytes+64*1024)).Decode(&req); err != nil {
		http.Error(w, "请求体不是 JSON 或过大", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.Selected) == "" {
		http.Error(w, "选区为空", http.StatusBadRequest)
		return
	}
	if len(req.Selected) > maxSelectionBytes {
		http.Error(w, fmt.Sprintf("选区过大（%d 字节，上限 %d）", len(req.Selected), maxSelectionBytes), http.StatusRequestEntityTooLarge)
		return
	}
	if strings.TrimSpace(req.Instruction) == "" {
		http.Error(w, "指令为空", http.StatusBadRequest)
		return
	}

	// 三段式流水线：split → execute → verify。详见 pipeline.go。
	// 出问题时把这一行换回 callDeepSeek(cfg, &req) 即可回到单次调用基线。
	outcome, err := runRewritePipeline(cfg, chosenModel(cfg), &req)
	if err != nil {
		var apiErr *deepseekError
		if errors.As(err, &apiErr) {
			// 上游错误码原样带回，前端据此区分"key 错了"和"限流了"
			writeJSON(w, apiErr.Status, map[string]any{"error": apiErr.Message, "upstreamStatus": apiErr.Upstream})
			return
		}
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}

	// 空改动守卫：模型原样返回选区时判失败，而不是回传一份"零变化的 diff"。
	//
	// 为什么必须有：系统提示词里已经禁止以"已经足够好""无需改动"为由跳过
	// （见 callDeepSeek 的 systemPrompt），但提示词是软约束 —— 模型仍会
	// 在指令与代码不匹配、或它判断无需改动时原样返回。此时前端会渲染一个
	// 无差异的 diff 面板，用户点"应用"后：模型编辑一次、undo 栈多一条、
	// 内容零变化。用户看到的是"点了没反应"，比报错更难排查。
	//
	// 比较用 TrimSpace 后全等：只差行尾空白也算没有实质改动，
	// 那种情况下应用一次同样没有意义。
	if outcome.NeedClarify == "" && strings.TrimSpace(outcome.Text) == strings.TrimSpace(req.Selected) {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]any{
			"error": "模型判定无需改动，已放弃应用。可以换个说法，或先手动改一处再试。",
			"noop":  true,
		})
		return
	}

	resp := map[string]any{
		"text":  outcome.Text,
		"usage": outcome.Usage,
	}
	// 需要用户补充说明时，这是一次正常的中间状态，不是错误。
	// 前端据此保留输入框、留住上下文，用户答完可以接着发。
	if outcome.NeedClarify != "" {
		resp["needClarify"] = outcome.NeedClarify
	}
	// 回传流水线元信息，前端可选择展示。字段缺失等价于单次调用，
	// 所以老的响应格式仍然合法。
	if len(outcome.Tasks) > 0 {
		resp["tasks"] = outcome.Tasks
	}
	if len(outcome.MissingTasks) > 0 {
		resp["missingTasks"] = outcome.MissingTasks
	}
	if outcome.Degraded {
		resp["degraded"] = true
	}
	if outcome.VerifySkipped {
		resp["verifySkipped"] = true
	}
	writeJSON(w, http.StatusOK, resp)
}

// chosenModel 取配置里的模型，没配就用默认。
// 抽出来是因为流水线三步都要用同一个模型名。
func chosenModel(cfg aiConfig) string {
	if strings.TrimSpace(cfg.Model) != "" {
		return cfg.Model
	}
	return deepseekModel
}

type usageInfo struct {
	PromptTokens     int `json:"promptTokens"`
	CompletionTokens int `json:"completionTokens"`
}

// deepseekError 带上 HTTP 状态码，供上层决定回给前端的响应码。
type deepseekError struct {
	Status   int
	Upstream int
	Message  string
}

func (e *deepseekError) Error() string { return e.Message }

// callDeepSeek 调一次 chat/completions。
func callDeepSeek(cfg aiConfig, req *aiRewriteRequest) (string, *usageInfo, error) {
	model := cfg.Model
	if model == "" {
		model = deepseekModel
	}

	lang := req.Language
	if lang == "" {
		lang = "text"
	}

	// 提示词里不给「原样输出」的出口：留任何一条，模型都会把它当成捷径。
	// 「这段代码已经足够好」「无需改动」这类回答一律视为改写失败，
	// 宁可让用户看到明确报错，也不要让他对着一个空 diff 猜哪里出了问题。
	systemPrompt := "你是代码编辑器里的改写引擎。" +
		"输出必须整体替换被改写的片段：不要解释，不要 markdown 代码围栏，不要前后缀说明。" +
		"保持与原文相同的缩进风格与缩进宽度。" +
		"必须真正执行改写要求。「改成箭头函数」「加错误处理」「用 forEach 重写」这类要求都要实际改出来，" +
		"禁止以「已经足够好」「无需改动」为由跳过。" +
		"只有当指令与这段代码完全无关（例如对 JSON 说「加 try/catch」），才允许原样返回。" +
		"当前语言：" + lang + "。"

	userPrompt := buildUserPrompt(req)

	payload := map[string]any{
		"model": model,
		"messages": []map[string]string{
			{"role": "system", "content": systemPrompt},
			{"role": "user", "content": userPrompt},
		},
		"temperature": 0.2, // 改写要稳定，不要发挥
		"max_tokens":  maxOutputTokens,
		"stream":      false,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return "", nil, err
	}

	httpReq, err := http.NewRequest(http.MethodPost, deepseekEndpoint, bytes.NewReader(body))
	if err != nil {
		return "", nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+cfg.APIKey)

	client := &http.Client{Timeout: 120 * time.Second}
	resp, err := client.Do(httpReq)
	if err != nil {
		return "", nil, fmt.Errorf("连接 DeepSeek 失败: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return "", nil, fmt.Errorf("读取响应失败: %w", err)
	}

	if resp.StatusCode != http.StatusOK {
		return "", nil, mapUpstreamError(resp.StatusCode, raw)
	}

	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
			// finish_reason 是判断输出是否完整的唯一依据。
			// 值为 "length" 表示撞上 max_tokens 被截断，此时 content
			// 是一个**半截文本**（实测两次分别停在 ' * @example' 和
			// '* @param {'）。不加判断的话它会被当成完整结果替换选区，
			// 造成「前面几十个函数加了注释、后面几十个原代码被半截注释吞掉」
			// —— 比报错更坏，因为用户不会重试。
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Usage struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", nil, fmt.Errorf("解析响应失败: %w", err)
	}
	if len(parsed.Choices) == 0 {
		return "", nil, fmt.Errorf("响应没有 choices")
	}

	choice := parsed.Choices[0]

	// 截断必须先于任何文本处理判断：stripCodeFence 面对半截围栏
	// 会把内容剥得更烂，更不能进 diff。
	if choice.FinishReason == "length" {
		return "", &usageInfo{
			PromptTokens:     parsed.Usage.PromptTokens,
			CompletionTokens: parsed.Usage.CompletionTokens,
		}, &deepseekError{
			Status:   http.StatusUnprocessableEntity,
			Upstream: resp.StatusCode,
			Message: fmt.Sprintf(
				"模型输出被截断（达到 %d token 上限），结果不完整，已放弃应用。"+
					"请缩小选区或把改写拆成几步再试。",
				maxOutputTokens),
		}
	}

	text := stripCodeFence(choice.Message.Content)
	if strings.TrimSpace(text) == "" {
		return "", nil, fmt.Errorf("模型返回了空内容（finish_reason=%q）", choice.FinishReason)
	}

	usage := &usageInfo{
		PromptTokens:     parsed.Usage.PromptTokens,
		CompletionTokens: parsed.Usage.CompletionTokens,
	}
	return text, usage, nil
}

func buildUserPrompt(req *aiRewriteRequest) string {
	var b strings.Builder
	// 用明确分隔符包住上下文，避免模型把它当成要改写的内容。
	// 分隔符按语言选：给 JavaScript 的上下文套 /**/ 会在原文里制造
	// 未闭合块注释（原文自己也有块注释时更糟），模型读到的是坏代码。
	open, close := fenceFor(req.Language)
	// 无右界符的语言（# / --）不能留尾空格，否则标记行带一行尾随空白
	sep := func(label string) string {
		if close == "" {
			return open + " " + label
		}
		return open + " " + label + " " + close
	}
	if req.ContextBefore != "" {
		b.WriteString(sep("上文（仅供理解，不要出现在输出里）") + "\n")
		b.WriteString(req.ContextBefore)
		b.WriteString("\n" + sep("上文结束") + "\n\n")
	}
	b.WriteString(sep("待改写（这段是要被整体替换的）") + "\n")
	b.WriteString(req.Selected)
	b.WriteString("\n" + sep("待改写结束") + "\n\n")
	if req.ContextAfter != "" {
		b.WriteString(sep("下文（仅供理解，不要出现在输出里）") + "\n")
		b.WriteString(req.ContextAfter)
		b.WriteString("\n" + sep("下文结束") + "\n\n")
	}
	b.WriteString("改写要求：")
	b.WriteString(req.Instruction)
	return b.String()
}

// fenceFor 按语言选注释风格的分隔符。
//
// 这些分隔符只是给模型的视觉边界，但模型会原样复制其中的语法习惯，
// 所以必须与目标语言一致 —— 否则等于在提示里示范了另一种语言的注释。
func fenceFor(language string) (string, string) {
	switch strings.ToLower(language) {
	case "html", "xml":
		return "<!--", "-->"
	case "python", "ruby", "shell", "powershell", "yaml", "toml", "ini":
		return "#", ""
	case "sql":
		return "--", ""
	default:
		// javascript / typescript / css / go / rust / java / c / cpp / …
		return "/*", "*/"
	}
}

// stripCodeFence 去掉模型偶尔仍然吐出的 ```lang ... ``` 包裹。
// 提示词里已经禁止，但小模型不一定听话，兜一层。
func stripCodeFence(s string) string {
	t := strings.TrimSpace(s)
	if !strings.HasPrefix(t, "```") {
		return t
	}
	// 去掉首行围栏
	if i := strings.IndexByte(t, '\n'); i >= 0 {
		t = t[i+1:]
	} else {
		return t
	}
	// 去掉结尾围栏
	if idx := strings.LastIndex(t, "```"); idx >= 0 {
		t = t[:idx]
	}
	return strings.TrimRight(t, "\n")
}

// mapUpstreamError 把 DeepSeek 的错误响应翻成带状态码的错误。
func mapUpstreamError(status int, raw []byte) error {
	msg := strings.TrimSpace(string(raw))
	var parsed struct {
		Error struct {
			Message string `json:"message"`
			Type    string `json:"type"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &parsed) == nil && parsed.Error.Message != "" {
		msg = parsed.Error.Message
	}
	if len(msg) > 300 {
		msg = msg[:300] + "…"
	}

	var front int
	switch status {
	case http.StatusUnauthorized:
		front = http.StatusPreconditionFailed
		msg = "API key 无效或已过期：" + msg
	case http.StatusTooManyRequests:
		front = http.StatusTooManyRequests
		msg = "请求过于频繁或额度不足：" + msg
	case http.StatusPaymentRequired:
		front = http.StatusPaymentRequired
		msg = "账户余额不足：" + msg
	default:
		front = http.StatusBadGateway
	}
	return &deepseekError{Status: front, Upstream: status, Message: msg}
}
