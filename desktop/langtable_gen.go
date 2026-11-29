package main

// 自动生成，勿手改。源文件：shared/languages.json
// 重新生成：node tools/gen-langtable.mjs
//
// openTargets 是「打开文件」接口与目录列表允许的扩展名白名单。
// 语言判定在前端（registry.js），这里只决定"这个文件能不能出现"。
//
// 为什么必须与前端同源：白名单收录了但前端没有词法器的扩展名，会表现为
// 「能打开、能保存、永远无高亮无诊断」，用户只会觉得支持很差，没有任何
// 地方报错。单一事实源 + 一致性测试是唯一能长期维持同步的做法。

// generatedOpenTargets 是扩展名（含前导点）到 languageId 的映射。
var generatedOpenTargets = map[string]string{
	".bash": "shell", // shell
	".c": "c", // c
	".cjs": "javascript", // javascript
	".conf": "ini", // ini
	".cpp": "cpp", // cpp
	".cs": "csharp", // csharp
	".css": "css", // css
	".csv": "plaintext", // plaintext
	".go": "go", // go
	".h": "c", // c
	".hpp": "cpp", // cpp
	".htm": "html", // html
	".html": "html", // html
	".ini": "ini", // ini
	".java": "java", // java
	".js": "javascript", // javascript
	".json": "json", // json
	".json5": "json5", // json5
	".jsonc": "jsonc", // jsonc
	".jsonl": "jsonl", // jsonl
	".jsx": "javascript", // javascript
	".less": "less", // less
	".log": "plaintext", // plaintext
	".markdown": "markdown", // markdown
	".md": "markdown", // markdown
	".mdown": "markdown", // markdown
	".mjs": "javascript", // javascript
	".mkd": "markdown", // markdown
	".php": "php", // php
	".ps1": "powershell", // powershell
	".py": "python", // python
	".rb": "ruby", // ruby
	".rs": "rust", // rust
	".scss": "scss", // scss
	".sh": "shell", // shell
	".sql": "sql", // sql
	".svg": "xml", // xml
	".toml": "toml", // toml
	".ts": "typescript", // typescript
	".tsx": "typescript", // typescript
	".txt": "plaintext", // plaintext
	".xml": "xml", // xml
	".yaml": "yaml", // yaml
	".yml": "yaml", // yaml
}
