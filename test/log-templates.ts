// test/log-templates.ts —— 本包算子可见日志的模板片段（由源码扫出，勿手改）。
// 账本用它判「这条日志是不是源码里现存的模板」；新增 console.* 若没有对应片段，
// 跑测时那条日志就会被判未认领（见 test/setup-logs.ts）。这里不读盘：node/no-sync 这类
// lint 规则不该为了测试脚手架开口子，且模板漂移应当是一次显式的改动。
// 「勿手改」的另一半由 test/log-ledger.test.ts 钉住：它双向比对源码字面量与本清单，
// 模板过期或新增日志漏登记都在那里点名。
export const LOG_TEMPLATES: readonly string[] = Object.freeze([
  "[dsh-input-polish] settings 服务不可用：页面策略未登记（宿主会按 Config 自动生成表单页）",
  "[dsh-input-polish] settings.describe() 失败，本轮文案回落中文默认：",
  "[dsh-input-polish] 检测到本插件已在同一作用域内装载：本次装配让路，润色服务由在册的那一份提供。",
  "[dsh-input-polish] polish-usage",
]);
