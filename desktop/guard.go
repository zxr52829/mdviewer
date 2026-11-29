package main

// 本地 HTTP 接口的来源校验。
//
// 背景：这套服务的所有 /api/* 都跑在 127.0.0.1 上，看起来"只有本机能访问"，
// 但浏览器里的**任意网页**同样在本机，一样能向 127.0.0.1 发请求。所以
// "监听回环地址"根本构不成访问控制，真正需要防的是「别的站点借浏览器的手
// 调我们的写接口」。
//
// 具体威胁有三层：
//  1. 跨站简单请求：text/plain 的 POST 不需要预检，直接打到 /api/save 就能
//     把内容写进工作区任意白名单文件（decodeBodyUTF8 只要求 JSON 能解析，
//     Content-Type 是 text/plain 也照样解析成功）。
//  2. /api/root 是 POST JSON，同样跨站可达，一次就能把工作区根切到任意路径，
//     文件访问面从"某个目录"扩到"整盘白名单文件"。
//  3. /api/ai/key 会写 %APPDATA%\mdviewer\ai.json，/api/ai/rewrite 会把用户
//     选区内容发往 deepseek —— 前者可被覆盖成攻击者的 key，后者等于数据外泄
//     通道（配合 1 的写入能力可以做到"改配置再触发上传"）。
//
// 三道防线，按从弱到强的顺序：
//   - Origin 校验：能拦住绝大多数跨站 fetch（浏览器一定会带 Origin）。
//   - Content-Type 校验：强制 application/json 让跨站 form/text-plain 简单
//     请求失效（这类请求无法携带该类型，除非预检通过）。
//   - 会话令牌：启动时随机生成，只注入给本页面的 HTML。即使前两道被绕过
//     （比如某个 Origin 缺失的旧浏览器），攻击者仍拿不到令牌。
//
// 令牌不是"加密"也不是"多用户隔离"：同机同用户的其他进程能读内存/读页面，
// 这里防的是**浏览器里的跨站请求**，这是本项目实际暴露的边界。

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"strings"
)

// apiTokenHeader 是前端必须携带的令牌头名。
const apiTokenHeader = "X-Mdv-Token"

// newAPIToken 生成启动期一次性令牌。
//
// 每次启动都换：进程重启后旧令牌自动失效，不需要持久化，也不该持久化
// ——落盘的令牌会变成第二个可被读取的凭据。
func newAPIToken() string {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		// 取不到随机源时不能让服务"降级为无令牌"，那是静默削弱安全边界。
		// 直接 panic：启动失败比以为安全着要好。
		panic("无法生成 API 会话令牌: " + err.Error())
	}
	return hex.EncodeToString(buf)
}

// tokenEqual 做常数时间比较，避免通过响应时间逐字节猜令牌。
func tokenEqual(got, want string) bool {
	if got == "" || want == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

// sameOrigin 判断请求是否来自本服务自己的页面。
//
// 判定规则：
//   - 有 Origin 头：必须与 Host 完全一致（协议 + 主机 + 端口）。
//     浏览器对跨站请求一定会带 Origin，这是最可靠的一道。
//   - 无 Origin 头：非浏览器客户端（curl、脚本、前端预检前的导航）。
//     这类请求靠令牌把关，不在这里放行也不在这里拒绝。
//
// 注意不比较 scheme：服务只跑 http，比较 https 会误杀。
func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true // 交给令牌判定
	}
	if origin == "null" {
		// file:// / sandbox iframe / 跨站重定向会产生 "null"。
		// 这恰恰是需要拦截的情形：本地文件页面不该有写文件的权力。
		return false
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if u.Host != r.Host {
		return false
	}
	// 允许的 scheme 仅限 http（本服务自身）
	return u.Scheme == "http"
}

// apiGuard 包一层 http.Handler，对所有 /api/* 施加三道校验。
// /api/info 免令牌：前端启动时用它探测"是不是 exe 模式"，那一刻还没拿到
// 页面注入的令牌（探测发生在 detectBackend 里，令牌由 index.html 注入，
// 二者顺序无法保证）。该接口只回 {app, root, version}，其中 root 是本地
// 路径 —— 对"已经能访问 127.0.0.1 的攻击页面"来说这点信息增量可以接受，
// 换来的是启动路径的健壮性。其余接口一律要令牌。
func apiGuard(next http.Handler, token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 只守 /api/*，静态资源（含 index.html 自身）不需要令牌，
		// 否则页面根本无法加载，令牌也就没有发放的入口。
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			next.ServeHTTP(w, r)
			return
		}

		if !sameOrigin(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{
				"error": "跨站请求已拒绝（Origin 与 Host 不一致）",
			})
			return
		}

		// 写操作强制 JSON：让 text/plain / form-data 的跨站简单请求失效。
		// 简单请求不触发预检，是 CSRF 的主要载体。
		if r.Method == http.MethodPost {
			ct := r.Header.Get("Content-Type")
			if !strings.HasPrefix(strings.ToLower(ct), "application/json") {
				writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{
					"error": "写操作必须使用 application/json",
				})
				return
			}
		}

		if r.URL.Path != "/api/info" {
			if !tokenEqual(r.Header.Get(apiTokenHeader), token) {
				writeJSON(w, http.StatusForbidden, map[string]string{
					"error": "缺少或无效的会话令牌（请刷新页面）",
				})
				return
			}
		}

		next.ServeHTTP(w, r)
	})
}

// serveIndexWithToken 读出 index.html，把会话令牌注入 <meta>。
//
// 为什么不走 cookie：cookie 会被同机其他端口的服务读到，也会被浏览器自动
// 随请求发送（等于又回到"跨站自动携带"的老问题）。meta 注入 + 前端显式
// 加请求头，语义是"这个页面知道自己被谁加载的"，且不参与任何自动发送。
func (s *server) serveIndexWithToken(w http.ResponseWriter, r *http.Request, sub fs.FS) {
	raw, err := fs.ReadFile(sub, "index.html")
	if err != nil {
		http.Error(w, "index.html 不可读", http.StatusInternalServerError)
		return
	}
	html := string(raw)
	// 令牌是十六进制串，不含 HTML 特殊字符，直接拼进属性是安全的；
	// 仍然做一次最小转义，避免将来令牌编码方式变化时留下注入面。
	meta := `<meta name="mdv-token" content="` + htmlEscapeAttr(s.token) + `">`
	if idx := strings.Index(html, "</head>"); idx >= 0 {
		html = html[:idx] + "  " + meta + "\n" + html[idx:]
	} else {
		// 没有 head 的极端情况：塞到最前面，浏览器仍能解析
		html = meta + html
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.WriteString(w, html)
}

// htmlEscapeAttr 转义会被 HTML 属性解析破坏的字符。
func htmlEscapeAttr(s string) string {
	r := strings.NewReplacer("&", "&amp;", `"`, "&quot;", "<", "&lt;", ">", "&gt;")
	return r.Replace(s)
}
