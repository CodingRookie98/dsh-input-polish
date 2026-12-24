# Third-party notices

本包是 [`@jayyuen66/dsh-dir-prep-organize`](https://github.com/JayYuen666/dsh-dir-prep-organize) v0.1.20 的精简 fork。上游以 MIT 发布（版权人 JayYuen (JayYuen666)），上游 MIT 许可原文保留在 [`LICENSE`](./LICENSE)。本包自身的改动同样以 MIT 发布。

## 上游项目归属

- 上游包：`@jayyuen66/dsh-dir-prep-organize@0.1.20`
- 上游源码：https://github.com/JayYuen666/dsh-dir-prep-organize
- 上游许可：MIT（Copyright (c) 2026 JayYuen (JayYuen666)，全文见 [`LICENSE`](./LICENSE)）
- 本 fork 改动：只保留输入框「一键润色」主链路与模型设置卡（按钮、占位提示、`context` / `model` / `organize` 三个 Remote、三项基础宿主配置、三项可选模型覆盖配置、自定义模型卡与整稿写回保护）；其余上游功能与随包资源已移除。感谢上游作者 JayYuen 与贡献者维护原项目。

## 运行期依赖

运行期依赖的许可由各自包随包分发，本包不再重复其文本：`@deepseek-ai/cosmokit`、`@deepseek-ai/dsh-brand`、`@deepseek-ai/dsh-typert-protocol`、`@deepseek-ai/schemastery`、`@deepseek-ai/dsh-output-retention`（shared 的文本模块在运行期按值导入它）、`@jayyuen66/dsh-plugin-shared`、`zod`。
`zod` 由 `src/remote.ts` 以值引入（strict codec 的请求形状校验），client 产物按宿主 `PLATFORM_MODULES` 保持 `require("zod")` 外部化。
其中 `@deepseek-ai/cosmokit` 只作为类型解析出现——schemastery 的 `Schema` 类型把 `Dict` 取自 cosmokit；本包不按值导入它，但 typecheck 解析这条类型时需要它，故留在 peer/dev 的类型供应里。

- `@jayyuen66/dsh-plugin-shared@0.3.6`：由上游作者 JayYuen（GitHub：[JayYuen666](https://github.com/JayYuen666)）维护的第三方 MIT 共享库（[仓库](https://github.com/JayYuen666/dsh-plugin-shared)），不是 DeepSeek 官方包；当前既用于运行期也用于开发/构建期，已通过工作区 catalog 精确钉版 `0.3.6`。去运行时依赖（仅保留开发/构建期依赖）的预案见 [`docs/DETAIL.zh.md`](./docs/DETAIL.zh.md#共享依赖边界与去运行时依赖预案)。
