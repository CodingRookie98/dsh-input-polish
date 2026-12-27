// src/client-styles.ts —— 插件按钮样式表的唯一来源。
//
// 为什么单独成文件：这是一份纯数据，与逻辑零耦合，且它是本包里体量最大的单块
// 非逻辑内容。混在 client-entry.ts 里既让那份文件长期顶在 eslint/max-lines
// 的红线上（该规则 max=2000 且 skipComments/skipBlankLines 都为 false ⇒ 纯数据行照样计数），
// 也让「改样式要翻逻辑」变得容易。build-client.mjs 通过 ModuleLoader 的 meta.stylesheets
// 把文本交给宿主 renderer 管理。
//
// 约束：颜色一律走宿主的设计别名（--dsw-*），自动跟随明暗主题；字号没有对应的设计别名，
// 按按钮字号的固定像素值书写，改主题不会跟着变。
// 每个 var() 都带默认值：自定义属性替换失败会让整条声明在计算值阶段失效（等价
// unset），宿主旧版本缺某个别名时表现为背景透明、边框消失；默认值让缺失退成
// 「继承色 / 透明」而不是丢掉整条声明。
// 规则只覆盖输入框右侧的「润色」按钮与其包裹层，顺序即层叠顺序。
export const CARD_STYLES = [
  ".dpi-btn{appearance:none;border:1px solid var(--dsu-line,currentColor);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:1;height:32px;border-radius:6px;padding:0 10px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;transition:background .16s,border-color .16s,color .16s}",
  ".dpi-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,currentColor);background:var(--dsu-hover,transparent)}",
  ".dpi-btn:disabled{opacity:.55;cursor:not-allowed}",
  '.dpi-btn:disabled[data-state="loading"]{cursor:progress}',
  ".dpi-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,currentColor);outline-offset:1px}",
  ".dpi-btn svg{width:14px;height:14px;flex:none}",
  ".dpi-btn-err{border-color:var(--dsw-alias-state-error-primary,currentColor);color:var(--dsw-alias-state-error-secondary,currentColor)}",
  ".dpi-btn-err:hover:not(:disabled){border-color:var(--dsw-alias-state-error-primary,currentColor)}",
  ".dpi-spin{animation:dpi-rotate .8s linear infinite}",
  "@keyframes dpi-rotate{to{transform:rotate(360deg)}}",
  "@media (prefers-reduced-motion:reduce){.dpi-spin{animation:none}.dpi-btn{transition:none}}",
  ".dpi-wrap{position:relative;display:inline-flex;align-items:center;gap:6px;isolation:isolate}",
  ".dpi-usage{position:relative;display:inline-flex;align-items:center}",
  ".dpi-usage-trigger{appearance:none;list-style:none;border:0;width:24px;height:28px;padding:0;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;background:transparent;color:var(--dsw-alias-label-secondary,currentColor);cursor:pointer}",
  ".dpi-usage-trigger::-webkit-details-marker{display:none}",
  ".dpi-usage-trigger:hover,.dpi-usage[open] .dpi-usage-trigger{background:var(--dsu-hover,transparent);color:var(--dsw-alias-label-primary,inherit)}",
  ".dpi-usage-trigger:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,currentColor);outline-offset:1px}",
  ".dpi-usage-trigger svg{width:16px;height:16px;flex:none}",
  ".dpi-usage-panel{display:none}",
  ".dpi-usage[open] .dpi-usage-panel{display:flex;flex-direction:column;gap:4px;position:absolute;z-index:30;right:0;bottom:calc(100% + 8px);box-sizing:border-box;width:max-content;max-width:min(340px,calc(100vw - 24px));padding:10px 12px;border:1px solid var(--dsu-line,currentColor);border-radius:8px;background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);box-shadow:var(--dsw-elevation-panel);font-size:12px;line-height:1.5;text-align:left;white-space:normal}",
  ".dpi-usage-heading{font-size:12px;font-weight:600}",
  ".dpi-usage-line{font-variant-numeric:tabular-nums}",
  ".dpi-usage-note{font-size:11px;color:var(--dsw-alias-label-secondary,currentColor)}",
  ".dpi-settings-feedback{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:4px 0 0}",
  ".dpi-settings-error{margin:0;color:var(--dsw-alias-state-error-secondary,inherit);font-size:13px;line-height:1.5}",
  ".dpi-settings-retry{appearance:none;border:1px solid var(--dsu-line,currentColor);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:1;height:28px;border-radius:6px;padding:0 10px;cursor:pointer}",
  ".dpi-settings-retry:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,currentColor);background:var(--dsu-hover,transparent)}",
  ".dpi-settings-retry:disabled{opacity:.55;cursor:not-allowed}",
].join("\n");
