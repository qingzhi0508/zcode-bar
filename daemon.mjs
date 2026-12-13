#!/usr/bin/env node
// ZCode 底部速度栏常驻程序。
// 原理:ZCode 带本机调试端口启动后,本程序每隔约 1 秒
//   1) 从 ZCode 用量库算出当前会话的速率、步数、累计 token、缓存命中率、上下文占用;
//   2) 通过调试协议(WebSocket)把 bar-script.js 执行到 ZCode 界面页面里,由它画出并刷新底栏。
// 不修改 ZCode 安装目录里的任何文件。
//
// 用法:node daemon.mjs
// 环境变量(主要供测试):ZCODE_BAR_PORT 调试端口、ZCODE_BAR_PAGE 页面地址匹配串、
//   ZCODE_BAR_LOCK_PORT 单实例端口、ZCODE_BAR_IDLE_EXIT_MIN 无 ZCode 时多少分钟后退出

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { openDb, loadContextWindows, computeStats } from "./stats.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG = path.join(DIR, "daemon.log");

function loadConfig() {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8"));
  } catch {
    // 配置缺失或损坏时全部使用默认值
  }
  const num = (env, fallback) => (process.env[env] != null && process.env[env] !== "" ? Number(process.env[env]) : fallback);
  return {
    port: num("ZCODE_BAR_PORT", cfg.port ?? 9333),
    lockPort: num("ZCODE_BAR_LOCK_PORT", cfg.lockPort ?? 9334),
    tickMs: num("ZCODE_BAR_TICK_MS", cfg.tickMs ?? 1000),
    pageUrlIncludes: process.env.ZCODE_BAR_PAGE || cfg.pageUrlIncludes || "/index.html",
    defaultContextWindow: cfg.defaultContextWindow ?? 200000,
    runningStaleMinutes: cfg.runningStaleMinutes ?? 30,
    idleExitMinutes: num("ZCODE_BAR_IDLE_EXIT_MIN", cfg.idleExitMinutes ?? 0),
  };
}

const cfg = loadConfig();
const BAR_FILE = path.join(DIR, "bar-script.js");
let barSource = fs.readFileSync(BAR_FILE, "utf8");
let barVersion = Math.floor(fs.statSync(BAR_FILE).mtimeMs);

// bar-script.js 改动后按文件修改时间自动重新注入,不需要重启常驻程序
function currentBar() {
  try {
    const mtime = Math.floor(fs.statSync(BAR_FILE).mtimeMs);
    if (mtime !== barVersion) {
      barSource = fs.readFileSync(BAR_FILE, "utf8");
      barVersion = mtime;
      log("bar-script.js 已更新,重新注入");
    }
  } catch {
    // 文件暂时读不到时沿用上一次的内容
  }
  return barSource;
}

function log(...args) {
  const line = `${new Date().toISOString()} ${args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`;
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 512 * 1024) fs.renameSync(LOG, LOG + ".1");
    fs.appendFileSync(LOG, line + "\n");
  } catch {
    // 日志写不进去不影响主流程
  }
}

process.on("uncaughtException", (e) => log("uncaughtException", e));
process.on("unhandledRejection", (e) => log("unhandledRejection", e));

// ---- 调试协议客户端(Node 自带 WebSocket,无第三方依赖) ----
class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", () => reject(new Error("websocket 连接失败")));
      this.ws.addEventListener("close", () => reject(new Error("websocket 已关闭")));
    });
    this.ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else p.resolve(msg.result);
    });
    this.ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("websocket 已关闭"));
      this.pending.clear();
    });
    // 防止连接失败时没有人接住这个 Promise 而触发 unhandledRejection(等待方仍能拿到 rejection)
    this.opened.catch(() => {});
  }

  get isOpen() {
    return this.ws.readyState === WebSocket.OPEN;
  }

  // 连接已断开或正在关闭(仍在握手中的连接不算,否则会被误判后重复重连)
  get isDead() {
    return this.ws.readyState >= WebSocket.CLOSING;
  }

  send(method, params = {}) {
    if (!this.isOpen) return Promise.reject(new Error("websocket 未连接"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // 已关闭
    }
  }
}

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${cfg.port}/json/list`, { signal: AbortSignal.timeout(1500) });
  if (!res.ok) throw new Error(`调试端口返回 ${res.status}`);
  return await res.json();
}

// ---- 主循环 ----
const clients = new Map(); // 页面目标 id → Cdp
const ignoredPages = new Set(); // 已记录过的不处理页面地址
let db = null;
let ctxWindows = loadContextWindows();
let ctxWindowsAt = Date.now();
let idleSince = null;
let stopping = false;

function getDb() {
  if (!db) db = openDb();
  return db;
}

async function handlePage(target) {
  let c = clients.get(target.id);
  if (!c || c.isDead) {
    c?.close();
    c = new Cdp(target.webSocketDebuggerUrl);
    clients.set(target.id, c);
  }
  // 刚创建的连接还在握手,先等它打开;失败的连接从表里移除,下一拍重连
  try {
    await c.opened;
  } catch (e) {
    clients.delete(target.id);
    throw e;
  }
  if (!c.logged) {
    c.logged = true;
    log("已连接页面", target.url);
  }
  // 页面里的底栏脚本不存在,或比磁盘上的文件旧(首次、页面刷新后、脚本改动后)时先注入,再读取当前显示的会话
  const state = await c.send("Runtime.evaluate", {
    expression: `{ const v = ${barVersion}; if (!window.__zcodeBar || window.__zcodeBar.version !== v) { ${currentBar()}\nwindow.__zcodeBar.version = v; } window.__zcodeBar.getState() }`,
    returnByValue: true,
  });
  if (state.exceptionDetails) throw new Error(state.exceptionDetails.exception?.description || state.exceptionDetails.text);
  const value = state.result?.value;
  // 同一个调试端口下还有插件沙箱等页面,只处理 ZCode 主界面
  if (!value?.isShell) return;
  const session = value.sessionId || null;
  if (c.session !== session) {
    c.session = session;
    log("页面", target.url.slice(0, 80), "当前会话", session || "(新会话)");
  }
  const stats = session
    ? computeStats(getDb(), session, ctxWindows, { defaultContextWindow: cfg.defaultContextWindow, runningStaleMinutes: cfg.runningStaleMinutes })
    : null;
  const rendered = await c.send("Runtime.evaluate", {
    expression: `window.__zcodeBar.render(${JSON.stringify(stats)})`,
    returnByValue: true,
  });
  if (rendered.exceptionDetails) throw new Error(rendered.exceptionDetails.exception?.description || rendered.exceptionDetails.text);
}

async function tick() {
  if (Date.now() - ctxWindowsAt > 60_000) {
    ctxWindows = loadContextWindows();
    ctxWindowsAt = Date.now();
  }
  let targets;
  try {
    targets = await listTargets();
    idleSince = null;
  } catch {
    // 连不上调试端口:ZCode 没运行,或启动时没带调试端口
    for (const c of clients.values()) c.close();
    clients.clear();
    if (idleSince == null) {
      idleSince = Date.now();
      log("调试端口", cfg.port, "不可达,等待 ZCode 启动");
    }
    if (cfg.idleExitMinutes > 0 && Date.now() - idleSince > cfg.idleExitMinutes * 60_000) {
      log("ZCode 已长时间不在运行,退出");
      process.exit(0);
    }
    return false;
  }
  const pages = targets.filter((t) => t.type === "page" && (!cfg.pageUrlIncludes || String(t.url).includes(cfg.pageUrlIncludes)));
  // 其余页面(插件沙箱、内置浏览器等)不处理;地址只在首次出现时记一条日志,便于排查页面匹配问题
  for (const t of targets) {
    if (t.type !== "page" || pages.includes(t)) continue;
    if (!ignoredPages.has(t.url)) {
      ignoredPages.add(t.url);
      log("忽略页面", t.url.slice(0, 160));
    }
  }
  for (const [id, c] of clients) {
    if (!pages.some((p) => p.id === id)) {
      c.close();
      clients.delete(id);
    }
  }
  const seen = new Set();
  for (const target of pages) {
    if (seen.has(target.webSocketDebuggerUrl)) continue;
    seen.add(target.webSocketDebuggerUrl);
    try {
      await handlePage(target);
    } catch (e) {
      // 页面刷新或窗口关闭时连接会失效:丢弃连接,下一拍重连
      clients.get(target.id)?.close();
      clients.delete(target.id);
    }
  }
  return true;
}

function dropDb() {
  try {
    db?.close();
  } catch {
    // 已关闭
  }
  db = null;
}

// 单实例:占用一个本机端口作为锁,重复启动的直接退出
const lock = net.createServer();
lock.on("error", (e) => {
  if (e.code === "EADDRINUSE") process.exit(0);
  log("单实例端口", cfg.lockPort, "异常", e);
  process.exit(1);
});
lock.listen(cfg.lockPort, "127.0.0.1", () => {
  log("启动:调试端口", cfg.port, "页面匹配", JSON.stringify(cfg.pageUrlIncludes), "pid", process.pid);
  const loop = async () => {
    if (stopping) return;
    const started = Date.now();
    let reachable = true;
    try {
      reachable = await tick();
    } catch (e) {
      log("tick 异常", e);
      dropDb();
    }
    // 连不上调试端口(ZCode 没运行)时放慢轮询,减少空转
    const interval = reachable ? cfg.tickMs : 5000;
    setTimeout(loop, Math.max(100, interval - (Date.now() - started)));
  };
  loop();
});

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    stopping = true;
    log("收到", sig, "退出");
    dropDb();
    process.exit(0);
  });
}
