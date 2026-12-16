#!/usr/bin/env node
// Claude 桌面版悬浮条的数据程序。
// Claude Code 把每次对话记录写成 ~/.claude/projects/<项目>/<会话>.jsonl,每行一个 JSON 条目。
// 本程序找出最近有写入的桌面版会话,增量读取新内容,算出指标后写入 stats.json,
// 供 overlay.ps1(悬浮条窗口)显示。只读对话记录,不修改 Claude 的任何文件。
//
// 指标的算法:
// - 轮:一条真正的用户提问(不含工具执行结果)开始一轮;步:这一轮里模型回复的次数(同一次回复的若干条记录共用一个消息编号)。
// - token:每次模型回复的 usage 是该次回复的累计值,按消息编号去重后相加。
// - 缓存命中率:缓存读取的 token ÷ 全部输入 token(含缓存读取和缓存写入)。
// - 上下文占用:最近一次回复的输入 token ÷ 上下文窗口(默认 20 万,与 Claude 界面显示的口径一致)。
// - 输出速率:估算值。对话记录只保存每个内容块写完的时间,这里用"回复最后一个内容块的完成时间 −
//   第一个内容块的开始时间(该块完成时间减去它自身的耗时)"作为生成时长;没有可用耗时时退回到
//   "回复开始前的最后一条记录到最后一个内容块完成",这个口径包含等待首字的时间,会偏小。
//
// 用法: node stats.mjs [--once]   --once 只计算一次并打印结果,不常驻

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(DIR, "stats.json");
const LOG = path.join(DIR, "stats.log");
const PID_FILE = path.join(DIR, "stats.pid");

function loadConfig() {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8"));
  } catch {
    // 配置缺失时全部使用默认值
  }
  const num = (env, fallback) => (process.env[env] != null && process.env[env] !== "" ? Number(process.env[env]) : fallback);
  return {
    projectsDir: process.env.CLAUDE_BAR_PROJECTS || cfg.projectsDir || path.join(os.homedir(), ".claude", "projects"),
    entrypoint: String(cfg.entrypoint ?? "claude-desktop"),
    lockPort: num("CLAUDE_BAR_LOCK_PORT", cfg.lockPort ?? 9336),
    tickMs: num("CLAUDE_BAR_TICK_MS", cfg.tickMs ?? 500),
    contextWindow: cfg.contextWindow ?? 200000,
    idleExitMinutes: num("CLAUDE_BAR_IDLE_EXIT_MIN", cfg.idleExitMinutes ?? 5),
  };
}
const cfg = loadConfig();

function log(...args) {
  const line = `${new Date().toISOString()} ${args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`;
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 512 * 1024) fs.renameSync(LOG, LOG + ".1");
    fs.appendFileSync(LOG, line + "\n");
  } catch {
    // 日志写不进去不影响主流程
  }
}

// ---- 找当前会话:最近有写入、且由桌面版产生的记录文件 ----
const ENTRY_MARKER = `"entrypoint":"${cfg.entrypoint}`;
const markerCache = new Map(); // 文件路径 → { mtime, ok }

function isDesktopSession(file, mtimeMs) {
  const cached = markerCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) return cached.ok;
  let ok = false;
  try {
    const size = fs.statSync(file).size;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r");
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    ok = buf.includes(ENTRY_MARKER);
  } catch {
    // 文件读不了时按"不是"处理
  }
  markerCache.set(file, { mtimeMs, ok });
  if (markerCache.size > 500) markerCache.clear();
  return ok;
}

function findActiveFile() {
  // 测试时可用 CLAUDE_BAR_FILE 指定一个记录文件
  if (process.env.CLAUDE_BAR_FILE) {
    const file = process.env.CLAUDE_BAR_FILE;
    const s = fs.statSync(file);
    return { file, project: path.basename(path.dirname(file)), mtimeMs: s.mtimeMs, size: s.size };
  }
  const candidates = [];  let root;
  try {
    root = fs.readdirSync(cfg.projectsDir);
  } catch {
    return null;
  }
  for (const d of root) {
    const dp = path.join(cfg.projectsDir, d);
    let st;
    try {
      st = fs.statSync(dp);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    for (const f of fs.readdirSync(dp)) {
      if (!f.endsWith(".jsonl")) continue;
      const file = path.join(dp, f);
      try {
        const s = fs.statSync(file);
        candidates.push({ file, project: d, mtimeMs: s.mtimeMs, size: s.size });
      } catch {
        // 文件刚被移走时忽略
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const c of candidates.slice(0, 12)) {
    if (isDesktopSession(c.file, c.mtimeMs)) return c;
  }
  return null;
}

// ---- 增量解析一个会话文件 ----
class SessionState {
  constructor(meta) {
    this.meta = meta;
    this.reset();
  }

  reset() {
    this.offset = 0;
    this.restBuf = Buffer.alloc(0);
    this.turn = 0;
    this.steps = 0;
    this.running = false;
    this.awaitingFirstResponse = false;
    this.totalInput = 0;
    this.totalCacheRead = 0;
    this.totalOutput = 0;
    this.requestId = null;
    this.req = null;
    this.requestCommitted = false;
    this.prevTs = null;
    this.lastTs = null;
    this.lastPromptTs = null;
    this.lastUsage = null; // 最近一次带输入 token 的回复的用量,用于上下文占用
  }

  // 读取文件里新增的内容
  readNew() {
    const size = fs.statSync(this.meta.file).size;
    if (size < this.offset) this.reset();
    if (size === this.offset) return;
    const len = Math.min(size - this.offset, 8 * 1024 * 1024);
    const buf = Buffer.alloc(this.restBuf.length + len);
    this.restBuf.copy(buf, 0);
    const fd = fs.openSync(this.meta.file, "r");
    fs.readSync(fd, buf, this.restBuf.length, len, this.offset);
    fs.closeSync(fd);
    this.offset += len;
    const lastNewline = buf.lastIndexOf(10);
    if (lastNewline < 0) {
      this.restBuf = buf;
      return;
    }
    this.restBuf = buf.subarray(lastNewline + 1);
    const lines = buf.subarray(0, lastNewline).toString("utf8").split("\n");
    for (const line of lines) {
      if (!line) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      try {
        this.handle(e);
      } catch {
        // 单条记录处理出错不影响后面的记录
      }
    }
  }

  // 把当前这次回复的用量计入会话累计(每次回复只计一次)
  commitRequest() {
    const r = this.req;
    if (!r || this.requestCommitted) return;
    if (r.usage) this.addUsage(r.usage);
    this.requestCommitted = true;
  }

  addUsage(u) {
    this.totalInput += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    this.totalCacheRead += u.cache_read_input_tokens ?? 0;
    this.totalOutput += u.output_tokens ?? 0;
  }

  handle(e) {
    const ts = e.timestamp ? Date.parse(e.timestamp) : NaN;
    const hasTs = Number.isFinite(ts);

    if (e.type === "assistant") {
      const m = e.message ?? {};
      const u = m.usage;
      // <synthetic> 是 Claude Code 自己生成的提示消息(例如请求失败的说明),不是模型的回复
      if (!u || e.isSidechain || m.model === "<synthetic>") return;
      const id = m.id ?? "";
      if (id !== this.requestId) {
        this.commitRequest();
        this.requestId = id;
        this.requestCommitted = false;
        this.steps++;
        this.req = { firstTs: ts, lastTs: ts, startTs: this.prevTs, firstBlockMs: null, usage: u, model: m.model ?? null };
        this.awaitingFirstResponse = false;
      }
      const r = this.req;
      r.lastTs = ts;
      if (r.firstBlockMs == null) {
        if (Number.isFinite(e.thinkingDurationMs)) r.firstBlockMs = e.thinkingDurationMs;
        else if (Number.isFinite(e.toolInputStreamMs)) r.firstBlockMs = e.toolInputStreamMs;
        else r.firstBlockMs = 0;
      }
      r.usage = u;
      if (m.model) r.model = m.model;
      if ((u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) > 0) this.lastUsage = u;
      this.running = m.stop_reason === "tool_use";
      this.lastTs = ts;
      return;
    }

    if (e.type === "user") {
      const c = e.message?.content;
      if (Array.isArray(c) && c.some((b) => b && b.type === "tool_result")) {
        if (hasTs) this.prevTs = ts;
        return;
      }
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (b && b.type === "text" ? b.text ?? "" : "")).join("") : "";
      if (/^\s*\[Request interrupted by user\b/.test(text)) {
        // 用户中断:不算新的一轮,当前这轮到此结束
        this.commitRequest();
        this.running = false;
        this.awaitingFirstResponse = false;
        if (hasTs) this.prevTs = ts;
        return;
      }
      // 系统或斜杠命令产生的消息不算新的提问
      if (e.isMeta === true) {
        if (hasTs) this.prevTs = ts;
        return;
      }
      // 同一次提问被拆成了几条记录(时间相同),不重复计轮
      if (this.awaitingFirstResponse && hasTs && this.lastPromptTs != null && ts - this.lastPromptTs <= 1000) {
        if (hasTs) this.prevTs = ts;
        return;
      }
      this.commitRequest();
      this.turn++;
      this.steps = 0;
      this.running = true;
      this.awaitingFirstResponse = true;
      this.lastPromptTs = hasTs ? ts : null;
      if (hasTs) this.prevTs = ts;
      return;
    }

    // 其他带时间的记录(附件、请求信息等):只用来标记"下一次回复是从什么时候开始的"
    if (hasTs) this.prevTs = ts;
  }

  speedOf(r) {
    if (!r || !r.usage || !(r.usage.output_tokens > 0)) return null;
    const out = r.usage.output_tokens;
    const first = r.firstTs;
    const start = first - (r.firstBlockMs ?? 0);
    let duration = r.lastTs - start;
    if (!(duration >= 300)) duration = r.lastTs - (r.startTs ?? start);
    return duration > 0 ? Math.round((out / duration) * 10000) / 10 : null;
  }

  // 当前这次回复尚未计入累计的用量
  pendingUsage() {
    const r = this.req;
    return r && r.usage && !this.requestCommitted ? r.usage : null;
  }

  snapshot() {
    const pending = this.pendingUsage();
    const input = this.totalInput + (pending ? (pending.input_tokens ?? 0) + (pending.cache_read_input_tokens ?? 0) + (pending.cache_creation_input_tokens ?? 0) : 0);
    const cacheRead = this.totalCacheRead + (pending ? pending.cache_read_input_tokens ?? 0 : 0);
    const output = this.totalOutput + (pending ? pending.output_tokens ?? 0 : 0);
    return {
      session: path.basename(this.meta.file, ".jsonl"),
      project: this.meta.project,
      turn: this.turn,
      steps: this.steps,
      // 请求出错时不会有回复记录,"运行中"的状态会一直留着;记录超过 10 分钟没有新内容就视为已停止
      running: this.running && Date.now() - this.meta.mtimeMs < 10 * 60_000,
      tokPerSec: this.speedOf(this.req),
      total: input + output,
      cacheHit: input ? Math.round((cacheRead / input) * 1000) / 10 : null,
      ctxTokens: this.lastUsage
        ? (this.lastUsage.input_tokens ?? 0) + (this.lastUsage.cache_read_input_tokens ?? 0) + (this.lastUsage.cache_creation_input_tokens ?? 0)
        : null,
      contextWindow: cfg.contextWindow,
      model: this.req?.model ?? null,
      // 记录还没读到文件末尾(大文件首次加载中)时为 true,此时累计值不完整
      loading: this.offset < this.meta.size,
      updatedAt: Date.now(),
    };
  }
}

// ---- 主循环 ----
const states = new Map(); // 文件路径 → SessionState(只保留最近用过的几个)
function stateFor(meta) {
  let s = states.get(meta.file);
  if (!s) {
    s = new SessionState(meta);
    states.set(meta.file, s);
    if (states.size > 6) states.delete(states.keys().next().value);
  }
  s.meta = meta;
  return s;
}

function writeStats(snapshot) {
  const text = JSON.stringify(snapshot);
  if (writeStats.last === text) return;
  writeStats.last = text;
  try {
    fs.writeFileSync(OUT + ".tmp", text);
    fs.renameSync(OUT + ".tmp", OUT);
  } catch (e) {
    log("写入失败", e);
  }
}

function claudeRunning() {
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", "IMAGENAME eq claude.exe", "/NH"], { windowsHide: true }, (err, stdout) => resolve(!err && /claude\.exe/i.test(String(stdout))));
  });
}

async function tick() {
  const active = findActiveFile();
  if (!active) return writeStats({ updatedAt: Date.now() });
  const s = stateFor(active);
  try {
    s.readNew();
  } catch (e) {
    log("读取失败", active.file, e.message);
    return;
  }
  writeStats(s.snapshot());
}

// 单实例:占用一个本机端口作为锁,重复启动的直接退出
const lock = net.createServer();
lock.on("error", (e) => {
  if (e.code === "EADDRINUSE") process.exit(0);
  process.exit(1);
});
lock.listen(cfg.lockPort, "127.0.0.1", () => {
  fs.writeFileSync(PID_FILE, String(process.pid));
  log("启动:记录目录", cfg.projectsDir, "会话标记", JSON.stringify(cfg.entrypoint), "pid", process.pid);
  let goneSince = null;
  const loop = async () => {
    const started = Date.now();
    try {
      await tick();
    } catch (e) {
      log("tick 异常", e);
    }
    if (cfg.idleExitMinutes > 0 && started % 20000 < cfg.tickMs) {
      if (await claudeRunning()) goneSince = null;
      else {
        goneSince ??= Date.now();
        if (Date.now() - goneSince > cfg.idleExitMinutes * 60_000) {
          log("Claude 桌面版已长时间不在运行,退出");
          process.exit(0);
        }
      }
    }
    setTimeout(loop, Math.max(100, cfg.tickMs - (Date.now() - started)));
  };
  loop();
});

// --- 只计算一次(测试用) ---
if (process.argv.includes("--once")) {
  lock.close();
  const active = findActiveFile();
  if (!active) {
    console.log("没有找到桌面版的会话记录");
    process.exit(1);
  }
  const s = new SessionState(active);
  s.meta.size = active.size;
  while (s.offset < active.size) s.readNew();
  console.log(JSON.stringify(s.snapshot(), null, 2));
  process.exit(0);
}
