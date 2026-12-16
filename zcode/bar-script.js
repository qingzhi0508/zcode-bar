// 底栏渲染脚本:由 daemon.mjs 通过调试协议发到 ZCode 界面页面里执行。
// 每次执行都会重新定义 window.__zcodeBar(幂等),页面刷新后下一次执行会自动重建底栏。
// 不依赖任何外部资源:样式用界面自身的主题色变量,图标是内联 SVG。
(() => {
  "use strict";
  const BAR_ID = "zcode-speed-bar";
  const STYLE_ID = "zcode-speed-bar-style";
  const HEIGHT = 24;

  const ICON_TPS =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v2.6h-2.6"/></svg>';
  const ICON_TOKENS =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">' +
    '<ellipse cx="8" cy="4" rx="5.5" ry="2.3"/><path d="M2.5 4v8c0 1.3 2.5 2.3 5.5 2.3s5.5-1 5.5-2.3V4"/><path d="M2.5 8c0 1.3 2.5 2.3 5.5 2.3s5.5-1 5.5-2.3"/></svg>';
  const RING_R = 6;
  const RING_C = 2 * Math.PI * RING_R;

  // 底栏只放在右侧内容区(#content,左侧功能栏是它的兄弟节点 #sidebar)的底部:
  // 显示期间给 #content 的底部内边距加上 24px,里面的会话卡片随之变矮,底栏占用让出来的位置;
  // 隐藏时恢复原来的内边距。底栏背景透明,透出窗口本身的底色;左边界跟随内容区,由脚本设置。
  const CSS = `
#${BAR_ID} {
  position: fixed; left: 0; right: 0; bottom: 0; height: ${HEIGHT}px;
  z-index: 1;
  display: flex; align-items: center; justify-content: center; gap: 20px;
  padding: 0 12px;
  font-family: inherit; font-size: 12px; line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--color-foreground-subtle, #8a8a8a);
  background: transparent;
  user-select: none;
}
#${BAR_ID}[hidden] { display: none; }
#${BAR_ID} .zsb-item { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
#${BAR_ID} .zsb-item svg { width: 13px; height: 13px; flex: none; }
#${BAR_ID} .zsb-item.zsb-ctx svg { width: 15px; height: 15px; }
#${BAR_ID} .zsb-ring-bg { stroke: var(--color-border, rgba(128, 128, 128, 0.35)); fill: none; stroke-width: 1.6; }
#${BAR_ID} .zsb-ring-fg { stroke: currentColor; fill: none; stroke-width: 1.6; stroke-linecap: round; transform: rotate(-90deg); transform-origin: 8px 8px; }
#${BAR_ID} .zsb-sep { width: 1px; height: 12px; background: var(--color-border, rgba(128, 128, 128, 0.3)); }
#${BAR_ID}.zsb-running .zsb-tps svg { animation: zsb-spin 1s linear infinite; }
#${BAR_ID}.zsb-running .zsb-tps { color: var(--color-foreground, inherit); }
@keyframes zsb-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { #${BAR_ID}.zsb-running .zsb-tps svg { animation: none; } }
`;

  // 样式表:优先用脚本构造的样式表(不依赖页面是否允许内联样式),不支持时退回 <style> 元素。
  // 重新注入时页面里可能还留着上一版脚本的样式表,先把它停用。
  if (window.__zcodeBarSheet) window.__zcodeBarSheet.disabled = true;
  let sheet = null;
  function ensureStyle() {
    if (sheet && !sheet.disabled) return sheet;
    if (!sheet) {
      if (typeof CSSStyleSheet === "function" && typeof CSSStyleSheet.prototype.replaceSync === "function") {
        sheet = new CSSStyleSheet();
        sheet.replaceSync(CSS);
      } else {
        sheet = document.createElement("style");
        sheet.id = STYLE_ID;
        sheet.textContent = CSS;
        (document.head || document.documentElement).appendChild(sheet);
      }
    }
    if (typeof sheet.replaceSync === "function" && !document.adoptedStyleSheets.includes(sheet)) {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }
    sheet.disabled = false;
    window.__zcodeBarSheet = sheet;
    return sheet;
  }

  function item(className, iconHtml) {
    const el = document.createElement("span");
    el.className = "zsb-item " + className;
    if (iconHtml) {
      const icon = document.createElement("span");
      icon.innerHTML = iconHtml;
      el.appendChild(icon.firstChild);
    }
    const text = document.createElement("span");
    el.appendChild(text);
    return { el, text };
  }

  function ensureBar() {
    let bar = document.getElementById(BAR_ID);
    if (bar && bar.__zsb) return bar;
    if (bar) bar.remove();
    bar = document.createElement("div");
    bar.id = BAR_ID;
    bar.__zsb = true;
    const tps = item("zsb-tps", ICON_TPS);
    const sep1 = document.createElement("span");
    sep1.className = "zsb-sep";
    const tokens = item("zsb-tokens", ICON_TOKENS);
    const sep2 = document.createElement("span");
    sep2.className = "zsb-sep";
    const ctx = document.createElement("span");
    ctx.className = "zsb-item zsb-ctx";
    const ringSize = 16;
    ctx.innerHTML =
      `<svg viewBox="0 0 ${ringSize} ${ringSize}"><circle class="zsb-ring-bg" cx="8" cy="8" r="${RING_R}"/>` +
      `<circle class="zsb-ring-fg" cx="8" cy="8" r="${RING_R}" stroke-dasharray="0 ${RING_C.toFixed(2)}"/></svg>`;
    const ctxText = document.createElement("span");
    ctx.appendChild(ctxText);
    bar.append(tps.el, sep1, tokens.el, sep2, ctx);
    bar.__parts = { tps, tokens, ctx, ctxText, ring: ctx.querySelector(".zsb-ring-fg") };
    (document.body || document.documentElement).appendChild(bar);
    return bar;
  }

  function fmtTokens(n) {
    if (n == null) return "-";
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
    if (n >= 1_000) return (n / 1_000).toFixed(n >= 100_000 ? 0 : 1) + "k";
    return String(n);
  }

  function fmtRate(x) {
    if (x == null) return "-";
    return String(Math.round(x * 10) / 10);
  }

  function secs(ms) {
    return (ms / 1000).toFixed(1) + "s";
  }

  // 当前页面显示的会话:ZCode 的会话面板根元素上带有 data-session-id。
  // 新建但还没发出消息的会话标为 "draft",库里没有它的数据,按"无会话"处理(底栏隐藏)。
  function getState() {
    let sessionId = null;
    let lifecycle = null;
    let panes = 0;
    for (const r of document.querySelectorAll("[data-session-pane-root]")) {
      panes++;
      const id = r.getAttribute("data-session-id");
      if (id && id !== "draft") {
        sessionId = id;
        lifecycle = r.getAttribute("data-session-lifecycle");
        break;
      }
    }
    // isShell: 这是 ZCode 主界面页面(有应用入口 #root),而不是同样以 index.html 结尾的插件沙箱页面
    return { sessionId, lifecycle, panes, isShell: !!document.getElementById("root") };
  }

  // ---- 为底栏腾位置:只调整右侧内容区 #content,左侧功能栏 #sidebar 不动 ----
  let observed = null;
  let resizeObserver = null;

  function contentArea() {
    return document.getElementById("content");
  }

  function syncBarLeft() {
    const bar = document.getElementById(BAR_ID);
    const content = contentArea();
    if (!bar || !content) return;
    bar.style.left = Math.max(0, Math.round(content.getBoundingClientRect().left)) + "px";
  }

  function reserveSpace() {
    const content = contentArea();
    if (!content) return;
    // 记下应用原本的底部内边距,只在原有基础上增加
    if (content.dataset.zsbPaddingBottom === undefined) {
      content.dataset.zsbPaddingBottom = getComputedStyle(content).paddingBottom || "0px";
    }
    const original = parseFloat(content.dataset.zsbPaddingBottom) || 0;
    content.style.setProperty("padding-bottom", original + HEIGHT + "px", "important");
    // 左侧功能栏折叠或拖动宽度时,内容区左边界会变,底栏要跟着移动
    if (observed !== content) {
      if (resizeObserver) resizeObserver.disconnect();
      if (typeof ResizeObserver === "function") {
        resizeObserver = resizeObserver || new ResizeObserver(syncBarLeft);
        resizeObserver.observe(content);
      }
      observed = content;
    }
    syncBarLeft();
  }

  function releaseSpace() {
    const content = contentArea();
    if (content) {
      content.style.removeProperty("padding-bottom");
      delete content.dataset.zsbPaddingBottom;
    }
  }

  // d: stats.mjs 的 computeStats() 结果
  function render(d) {
    if (!d || !d.sessionId) {
      hide();
      return;
    }
    ensureStyle();
    const bar = ensureBar();
    const p = bar.__parts;
    bar.hidden = false;
    reserveSpace();

    const turnNo = d.turnIndex || 0;
    p.tps.text.textContent = (turnNo ? `第 ${turnNo} 轮 · ` : "") + `${d.steps || 0} 步 · ${fmtRate(d.tokPerSec)} tok/s`;
    p.tps.el.title = [
      `最近一次请求的输出速率: ${fmtRate(d.tokPerSec)} tok/s`,
      d.turnAvgTps != null ? `本轮平均: ${fmtRate(d.turnAvgTps)} tok/s` : "",
      d.sessionAvgTps != null ? `会话平均: ${fmtRate(d.sessionAvgTps)} tok/s` : "",
      d.ttftMs != null ? `首字延迟: ${secs(d.ttftMs)}` : "",
      d.modelId ? `模型: ${d.modelId}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    p.tokens.text.textContent = `${fmtTokens(d.total)} tok · 缓存命中 ${d.cacheHit == null ? "-" : d.cacheHit + "%"}`;
    p.tokens.el.title = `会话累计用量(含进行中的轮): ${d.total ?? 0} tok\n缓存命中率: ${d.cacheHit == null ? "-" : d.cacheHit + "%"}`;

    const pct = d.ctxTokens != null && d.contextWindow ? Math.min(100, Math.max(0, (d.ctxTokens / d.contextWindow) * 100)) : null;
    const pctText = pct == null ? "-" : Math.round(pct) + "%";
    p.ctxText.textContent = pctText;
    if (pct != null) {
      const len = (RING_C * pct) / 100;
      p.ring.setAttribute("stroke-dasharray", `${len.toFixed(2)} ${RING_C.toFixed(2)}`);
    }
    p.ctx.title = pct == null ? "上下文占用" : `上下文占用: ${fmtTokens(d.ctxTokens)} / ${fmtTokens(d.contextWindow)} tok (${pctText})`;

    bar.classList.toggle("zsb-running", !!d.running);
    bar.dataset.updatedAt = String(Date.now());
  }

  function hide() {
    const bar = document.getElementById(BAR_ID);
    if (bar) bar.hidden = true;
    if (sheet) sheet.disabled = true;
    releaseSpace();
  }

  window.__zcodeBar = { version: 4, getState, render, hide };
})();
