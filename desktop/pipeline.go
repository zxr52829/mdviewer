package main

// 三段式改写流水线：split → execute → verify。
//
// 为什么要有这个文件：单次调用下，模型对「做了几件事、漏了哪件」没有计数能力。
// 实测 12 条用例，三版提示词改动都在「修好一部分、弄坏另一部分」之间摆动 ——
// 根因是约束块越长，模型越倾向随机丢掉其中几条，而不是某条约束写得不够好。
// 所以改成用代码强制：先把指令拆成原子任务清单，再带着清单执行，最后逐条核对。
//
// 为什么单独一个文件：ai.go 里的 callDeepSeek 是可用基线。流水线出问题时
// 把 handleAIRewrite 切回 callDeepSeek 即可，不用回滚整个 ai.go。
//
// 三段的职责与失败策略：
//   split   失败 → 直接降级为单次调用（callDeepSeek），不让用户看到报错
//   execute 失败 → 报错（这是真正改代码的一步，不能猜）
//   verify  失败 → 放行。自检只是增强，不能因为它挂了就说改写失败

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// 单次请求的超时。三段加起来的最坏情况要留够，
// 但也不能让用户对着转圈等太久 —— 见 aiPipelineTimeout。
const (
	splitTimeout   = 30 * time.Second
	executeTimeout = 120 * time.Second
	verifyTimeout  = 30 * time.Second
)

// atomicTask 是拆分器输出的一个原子任务。
// 原子 = 最终代码里一处独立、互不重叠的改动，不是执行步骤。
type atomicTask struct {
	Task        string `json:"task"`
	NeedClarify string `json:"need_clarify"`
}

// splitResult 是 split 阶段的结果。
type splitResult struct {
	Tasks       []string
	NeedClarify string
}

const splitSystemPrompt = `你是指令解析器。把用户的改写要求拆成【原子任务】。

【第一步：清点】先数一数指令里到底提了几件事。你看到的是三步就必须拆出三条。

【原子任务】每个任务对应最终代码里一处独立、互不重叠的改动，不是执行步骤。
反例（错误）：「改函数名」拆成「识别名字」「确定新名」「替换定义」「替换调用」——只有一处改动，应合成一条。
正例（正确）：「改成箭头函数」「加 JSDoc」「参数加类型」是三个独立改动，拆成三条。

【不许合并或省略】指令里的每一件事都必须单独成条，即使两件事看起来相关：
- 「加 JSDoc 注释」和「参数写类型」是两件事：前者是加注释，后者是改类型标注，
  不要把后者当成前者的子步骤吸收掉
- 「改箭头函数」和「参数写类型」也是两件事
判断标准：如果最终代码里少了这条改动，能明显看出来吗？能看出来就必须单独列一条。

【保留原意】任务描述必须忠实于用户原话，不要自行改写用户的要求、
不要把一个要求解释成另一个要求。用户说「参数加类型注解」，
任务就写「参数加类型注解」，不要替换成「加行内注释」。

【重要】你能看到待改写的代码。判断指令是否可执行时要结合代码内容，
不要在代码已给出时还要求用户提供代码。

【歧义】只有当指令本身有歧义 —— 同一段代码可以理解成多种**不同的改法** ——
才输出 {"need_clarify": "..."}，说明有哪几种理解，问用户选哪个。
指令模糊但你结合代码能确定唯一改法时，正常拆任务，不要问。

【必须执行】指令与代码相关时，禁止以「已经足够好」「无需改动」为由不拆任务。

【输出】JSON 数组，元素 {"task": "..."} 或单条 {"need_clarify": "..."}。
上限 5 条。只输出 JSON，不要任何解释或围栏。`

// splitInstruction 调一次模型，把指令拆成原子任务。
//
// 必须把代码一起给它：实测不带代码时，它对「修复 SQL 注入」「把函数名改成有意义的名字」
// 这类需要看代码才能定的指令，会误判成「信息不足」而要求用户提供代码。
func splitInstruction(cfg aiConfig, model string, req *aiRewriteRequest) (*splitResult, error) {
	lang := req.Language
	if lang == "" {
		lang = "text"
	}

	var b strings.Builder
	b.WriteString("待改写代码：\n```\n")
	b.WriteString(req.Selected)
	b.WriteString("\n```\n\n")
	if req.ContextBefore != "" {
		b.WriteString("参考（上文，不要出现在输出里）：\n```\n")
		b.WriteString(req.ContextBefore)
		b.WriteString("\n```\n\n")
	}
	if req.ContextAfter != "" {
		b.WriteString("参考（下文，不要出现在输出里）：\n```\n")
		b.WriteString(req.ContextAfter)
		b.WriteString("\n```\n\n")
	}
	b.WriteString("当前语言：" + lang + "\n\n")
	b.WriteString("改写要求：")
	b.WriteString(req.Instruction)

	raw, _, err := completeOnce(cfg, model, splitSystemPrompt, b.String(), 0, 512, splitTimeout)
	if err != nil {
		return nil, err
	}

	// 拆分器偶尔会套一层围栏或加一句前缀，先剥再解析
	trimmed := extractJSONAny(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("拆分结果不是 JSON")
	}

	// 两种形态都要认：
	//   数组  [{"task": "..."}, ...]   正常拆分
	//   对象  {"need_clarify": "..."}   指令有歧义
	// 之前只按数组解析，导致 need_clarify 分支永远走不到 ——
	// 解析在判断之前就失败了，被当成「拆分失败」降级成单次调用。
	// 实测就是这样把歧义指令硬改掉了，而不是问用户。
	res := &splitResult{}

	if strings.HasPrefix(trimmed, "{") {
		var single atomicTask
		if err := json.Unmarshal([]byte(trimmed), &single); err != nil {
			return nil, fmt.Errorf("拆分结果解析失败: %w", err)
		}
		if single.NeedClarify != "" {
			res.NeedClarify = single.NeedClarify
			return res, nil
		}
		if t := strings.TrimSpace(single.Task); t != "" {
			res.Tasks = append(res.Tasks, t)
			return res, nil
		}
		return nil, fmt.Errorf("拆分结果既无 task 也无 need_clarify")
	}

	var items []atomicTask
	if err := json.Unmarshal([]byte(trimmed), &items); err != nil {
		return nil, fmt.Errorf("拆分结果解析失败: %w", err)
	}
	if len(items) == 0 {
		return nil, fmt.Errorf("拆分结果为空")
	}

	for _, it := range items {
		if it.NeedClarify != "" {
			res.NeedClarify = it.NeedClarify
			return res, nil
		}
		if t := strings.TrimSpace(it.Task); t != "" {
			res.Tasks = append(res.Tasks, t)
		}
	}
	if len(res.Tasks) == 0 {
		return nil, fmt.Errorf("拆分结果没有有效任务")
	}
	return res, nil
}

// extractJSONAny 抠出第一个 JSON 值（数组或对象都认）。
func extractJSONAny(s string) string {
	iArr := strings.Index(s, "[")
	iObj := strings.Index(s, "{")

	// 取更早出现的那个
	switch {
	case iArr < 0 && iObj < 0:
		return ""
	case iObj < 0 || (iArr >= 0 && iArr < iObj):
		j := strings.LastIndex(s, "]")
		if j <= iArr {
			return ""
		}
		return s[iArr : j+1]
	default:
		j := strings.LastIndex(s, "}")
		if j <= iObj {
			return ""
		}
		return s[iObj : j+1]
	}
}

const executeSystemPrompt = `你是代码改写引擎，在编辑器里替换用户选中的代码片段。

【输出】只输出替换后的完整代码。不要解释、不要 markdown 围栏、不要前后缀说明。
缩进与原文一致。

【任务清单】用户消息里给了一份编号任务清单。这是必须全部完成的清单：
- 每一条都要在输出中体现，一条都不能漏
- 不要做清单之外的事：不要重命名清单没提到的标识符，
  不要新增清单没要求的功能，不要改动无关代码
- 清单某项的细节要做完整：加了注释就写清楚，加了类型就写准确，不留空壳占位

【自查】输出前，逐条对照清单检查一遍：清单第 1 条做到了吗？第 2 条呢？
全部确认后再输出代码。`

// executeTasks 把任务清单和代码一起给模型，一次做完所有改动。
//
// 为什么合并执行而不是逐条串行：逐条要 N+1 次请求，
// 4 个任务就是 3~5 秒，而合并执行仍然保持「清单一目了然」的结构优势。
func executeTasks(cfg aiConfig, model string, req *aiRewriteRequest, tasks []string, lang string) (string, *usageInfo, error) {
	var b strings.Builder
	b.WriteString("待改写代码：\n")
	b.WriteString(fenceWrap(req.Selected, lang))
	b.WriteString("\n\n")

	if req.ContextBefore != "" {
		b.WriteString("上文（仅供理解，不要出现在输出里）：\n")
		b.WriteString(req.ContextBefore)
		b.WriteString("\n\n")
	}
	if req.ContextAfter != "" {
		b.WriteString("下文（仅供理解，不要出现在输出里）：\n")
		b.WriteString(req.ContextAfter)
		b.WriteString("\n\n")
	}

	b.WriteString("必须完成的任务清单：\n")
	for i, t := range tasks {
		b.WriteString(fmt.Sprintf("%d. %s\n", i+1, t))
	}
	b.WriteString("\n")

	if req.Instruction != "" {
		b.WriteString("原始要求（供参考，不要复述）：")
		b.WriteString(req.Instruction)
	}

	sys := executeSystemPrompt + "\n\n当前语言：" + lang + "。"

	text, usage, err := completeOnce(cfg, model, sys, b.String(), 0.2, maxOutputTokens, executeTimeout)
	if err != nil {
		return "", nil, err
	}
	return stripCodeFence(text), usage, nil
}

const verifySystemPrompt = `你是改写结果的核对器。给出一份任务清单和改写前后的代码，
逐条判断每个任务是否在改写后代码中真正落实。

判断标准：任务要求的效果在输出代码里实际存在且正确，不是"看起来像做了"。
例如任务要求「参数加类型注解」，输出里必须是真实的类型（number/string 等），
写成 type 注释或空壳都不算完成。

只输出 JSON，格式：
{"missing": [3], "reason": "第 3 条未落实的原因；全部落实时为空"}
其中 missing 是未完成任务的编号数组（从 1 开始），全部完成时为空数组。`

// verifyResult 是自检结果。
type verifyResult struct {
	Missing []int  `json:"missing"`
	Reason  string `json:"reason"`
}

// verifyResult 检查哪些任务没落实。
//
// 失败时返回 nil, err —— 调用方应放行而不是报错。
// 自检只是增强：它自己挂了不该让用户的改写也挂掉。
func verifyTasks(cfg aiConfig, model string, original, rewritten string, tasks []string) (*verifyResult, error) {
	var b strings.Builder
	b.WriteString("任务清单：\n")
	for i, t := range tasks {
		b.WriteString(fmt.Sprintf("%d. %s\n", i+1, t))
	}
	b.WriteString("\n改写前代码：\n")
	b.WriteString(original)
	b.WriteString("\n\n改写后代码：\n")
	b.WriteString(rewritten)

	raw, _, err := completeOnce(cfg, model, verifySystemPrompt, b.String(), 0, 300, verifyTimeout)
	if err != nil {
		return nil, err
	}

	trimmed := extractJSONObject(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("自检结果不是 JSON")
	}

	var vr verifyResult
	if err := json.Unmarshal([]byte(trimmed), &vr); err != nil {
		return nil, err
	}
	return &vr, nil
}

// extractJSONObject 抠出第一个 JSON 对象。
func extractJSONObject(s string) string {
	i := strings.Index(s, "{")
	j := strings.LastIndex(s, "}")
	if i < 0 || j <= i {
		return ""
	}
	return s[i : j+1]
}

// fenceWrap 按语言给代码加分隔符。
//
// 与 ai.go 的 fenceFor 不同：那里用 /* */ 包 JavaScript 会把整段代码变成
// 块注释，模型看到的是注释而不是代码。这里统一用 markdown 围栏，
// 它是模型训练里最常见的代码边界标记，不会被误读成语法结构。
func fenceWrap(code, lang string) string {
	return "```" + lang + "\n" + code + "\n```"
}

// completeOnce 发一次 chat/completions，返回 content。
//
// 与 ai.go 的 callDeepSeek 分开写：那个函数的职责是「单次改写」，
// 带改写专用提示词与截断判断；这个只做通用的「发一次、取文本」。
func completeOnce(cfg aiConfig, model, system, user string, temperature float64, maxTokens int, timeout time.Duration) (string, *usageInfo, error) {
	payload := map[string]any{
		"model": model,
		"messages": []map[string]string{
			{"role": "system", "content": system},
			{"role": "user", "content": user},
		},
		"temperature": temperature,
		"max_tokens":  maxTokens,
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

	client := &http.Client{Timeout: timeout}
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
	usage := &usageInfo{
		PromptTokens:     parsed.Usage.PromptTokens,
		CompletionTokens: parsed.Usage.CompletionTokens,
	}
	if choice.FinishReason == "length" {
		return "", usage, &deepseekError{
			Status:   http.StatusUnprocessableEntity,
			Upstream: resp.StatusCode,
			Message: fmt.Sprintf(
				"模型输出被截断（达到 %d token 上限），结果不完整。请缩小选区或把改写拆成几步再试。",
				maxTokens),
		}
	}
	return choice.Message.Content, usage, nil
}

// pipelineOutcome 是流水线最终交给 handler 的结果。
type pipelineOutcome struct {
	Text          string
	Usage         *usageInfo
	Tasks         []string // 实际拆出的任务清单，回给前端显示
	MissingTasks  []int    // 自检发现没落实的任务编号
	VerifySkipped bool     // 自检失败被跳过了
	Degraded      bool     // split 失败，退回单次调用
	NeedClarify   string   // 指令有歧义，需要用户补充说明
}

// runRewritePipeline 是三段式流水线的主入口。
//
// 降级策略写在每一步的注释里，核心原则：
// 只有在「还能给出正确结果」时才降级，不确定的时候宁可报错。
func runRewritePipeline(cfg aiConfig, model string, req *aiRewriteRequest) (*pipelineOutcome, error) {
	lang := req.Language
	if lang == "" {
		lang = "text"
	}

	out := &pipelineOutcome{}

	// --- 第 1 段：拆分 ---
	split, splitErr := splitInstruction(cfg, model, req)
	if splitErr != nil {
		// 拆分失败不该让用户看到报错 —— 单次调用的基线还在。
		// 这条路径的代价是退回从前的行为，不是功能退化到不可用。
		text, usage, err := callDeepSeek(cfg, req)
		if err != nil {
			return nil, err
		}
		out.Text = text
		out.Usage = usage
		out.Degraded = true
		return out, nil
	}

	// 指令有歧义：不猜，把问题交回给用户。
	//
	// 用 200 + needClarify 字段而不是错误码：追问是一次正常的中间状态，
	// 不是失败。走错误路径的话前端会把它当异常处理，关掉输入、清掉上下文，
	// 用户就没法接着回答了 —— 实测就是这个表现。
	if split.NeedClarify != "" {
		out.NeedClarify = split.NeedClarify
		return out, nil
	}

	out.Tasks = split.Tasks

	// --- 第 2 段：执行 ---
	// 这一步失败必须报错：它是唯一真正改代码的地方，猜不得。
	text, usage, err := executeTasks(cfg, model, req, split.Tasks, lang)
	if err != nil {
		return nil, err
	}
	out.Text = text
	out.Usage = usage

	// 拆分器可能把一件事拆成一条，这时候自检没有意义，省一次请求
	if len(split.Tasks) <= 1 {
		return out, nil
	}

	// --- 第 3 段：自检 ---
	// 自检失败放行：它只是增强，挂了不该让用户重来。
	vr, verr := verifyTasks(cfg, model, req.Selected, text, split.Tasks)
	if verr != nil {
		out.VerifySkipped = true
		return out, nil
	}
	if vr != nil && len(vr.Missing) > 0 {
		out.MissingTasks = vr.Missing
	}
	return out, nil
}
