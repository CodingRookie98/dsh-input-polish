# Security Policy / 安全策略

## Supported versions / 受支持的版本

Only the latest version of this package (`dsh-input-polish`) receives security fixes; the host support window declared by `engines.dsh` rolls with it. / 只有本包 `dsh-input-polish` 的最新版本会收到安全修复；`engines.dsh` 声明的宿主支持窗口随它滚动。

## Reporting a vulnerability / 报告漏洞

Please report security issues privately to the maintainers of this repository; do **not** open a public issue with exploit details. / 安全问题请私下联系本仓库维护者上报；**不要**带利用细节开公开 issue。

Include: the dsh host version, the `dsh-input-polish` package version, the workspace directory involved, and a minimal reproduction. / 请附上：dsh 宿主版本、本包版本、涉及的工作区目录，以及最小复现。

## Scope / 范围

- File-system reads: directory context collection or key-file snippet reads outside the session's active working directory, or reads that bypass the credential-name, key-extension or symlink-escape checks. / 文件系统读取：越出会话活动工作目录的目录上下文收集或关键文件摘要读取，以及绕过凭据文件名、关键扩展名或符号链接越根检查的读取。
- Prompt content that reaches the model from directory listings, key-file snippets or recent conversation turns — including prompt injection through file or directory names — and anything that escapes the `<data>` fence or the system/user trust split. / 从目录列表、关键文件摘要或最近对话进入模型的提示词内容——包括经文件名或目录名实施的提示注入——以及任何逃出 `<data>` 围栏或 system/user 信任分层的问题。
- The draft write-back guard: any path that replaces the draft after the session, `draftRev`, input action object or input phase changed, or on a failed or stale response. / 草稿写回保护：在会话、`draftRev`、输入动作对象或输入阶段变化后仍替换草稿，或在失败、过期回执上写回的路径。
- The Typert Remote surface `inputPolish` (`context`, `model`, `organize`): request-shape validation, response parsing, or handler behavior that bypasses this plugin's checks. Gateway authentication, origin checks, cookies and body limits belong to the host. / Typert Remote 接口 `inputPolish`（`context`、`model`、`organize`）：绕过本插件校验的请求形状校验、回执解析或处理行为。网关的认证、Origin 检查、cookie 与 body 上限属于宿主职责。
- The shared component supply row (`@jayyuen66/dsh-plugin-shared`) as consumed by this package's runtime imports. / 本包运行期导入所消费的 shared 组件供应行（`@jayyuen66/dsh-plugin-shared`）。

## What is out of scope / 不在范围内

- The dsh host, its `/api` gateway and sandbox, and LLM providers or model output behavior; report those to their own maintainers. / dsh 宿主、其 `/api` 网关与沙箱，以及 LLM 提供方或模型输出行为；请向各自的维护方报告。
- Third-party runtime packages such as `@jayyuen66/dsh-plugin-shared`, `zod` and `@deepseek-ai/*`; report those upstream. / `@jayyuen66/dsh-plugin-shared`、`zod`、`@deepseek-ai/*` 等运行期第三方包；请向上游报告。
- Anything outside the polish-only scope of this fork, including features and resources not shipped here. / 超出本 fork「仅一键润色」范围的任何内容，包括不再随包分发的功能与资源。

## Hardening notes / 加固说明

This plugin reads the session's active working directory during context collection and never writes to workspace files; its only input-box write is the whole-draft replacement through `setDraft`. Credential-like file names are excluded from snippets, key-file targets are re-checked with `fs.contains(cwd, target)` so symlinks escaping the working directory are skipped, and snippet reads are byte-capped (`maxSnippetBytes` plus a 2 MiB total budget). Directory listings, conversation turns and the rewrite are deliberately not truncated; recent turns include only real `user`/`model` sourced text turns. A reproduction that reads outside the working directory, leaks a credential-like file into the model prompt, or overwrites a newer draft with default settings is a high-priority report. / 本插件只在收集目录上下文时读取会话活动工作目录，不写工作区文件；对输入框的唯一写操作是经 `setDraft` 整稿替换草稿。凭据类文件名不取摘要，关键文件目标会用 `fs.contains(cwd, target)` 复判以跳过越出工作目录的符号链接，摘要读取有字节上限（`maxSnippetBytes` 与 2 MiB 总量预算）。目录列表、对话轮次与重写结果刻意不截断；最近对话只含真实 `user`/`model` 来源的文本轮次。默认设置下能越出工作目录读取、把凭据类文件带进模型提示词，或覆盖更新后的草稿，都属于高优先级报告。
