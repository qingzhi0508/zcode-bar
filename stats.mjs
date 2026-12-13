// 统计模块:从 ZCode 自身的 usage 数据库(model_usage / turn_usage / message 表)计算底栏指标。
// 只读打开,不影响运行中的客户端。
// 用法:
//   node stats.mjs [sessionId] [--json]   直接查看某会话(缺省取最近一次请求所属会话)的指标

// 抑制 node:sqlite 的 ExperimentalWarning 噪音:必须在动态 import 之前接管 warning 通道
process.removeAllListeners("warning");
process.on("warning", () => {});
const { DatabaseSync } = await import("node:sqlite");
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DB_PATH = process.env.ZCODE_USAGE_DB || path.join(os.homedir(), ".zcode", "cli", "db", "db.sqlite");
const PROVIDER_CONFIG = path.join(os.homedir(), ".zcode", "v2", "provider_config.json");
const MIN_GEN_MS = 200; // 有效速率样本的最短生成耗时
const MAX_GEN_MS = 3_600_000;

export function openDb() {
  return new DatabaseSync(DB_PATH, { readOnly: true });
}

// 模型上下文窗口:取 provider_config.json 里的模型规则(modelId / providerId → contextWindow)
export function loadContextWindows() {
  const map = new Map();
  try {
    const j = JSON.parse(fs.readFileSync(PROVIDER_CONFIG, "utf8"));
    for (const r of j?.config?.modelConfigRules?.providerModelRules ?? []) {
      const w = r?.config?.properties?.contextWindow;
      if (r?.modelId && Number.isFinite(w)) map.set(`${r.providerId ?? ""}/${r.modelId}`, w);
    }
  } catch {
    // 配置缺失时全部走默认值
  }
  return map;
}

// 先按"供应商 + 模型"精确匹配,匹配不到再只按模型名匹配(不区分大小写),都没有则用默认值
export function contextWindowFor(ctxWindows, modelId, providerId, fallback) {
  if (!modelId) return fallback;
  const lower = String(modelId).toLowerCase();
  let byModel = fallback;
  for (const [key, w] of ctxWindows) {
    const [p, m] = key.split("/");
    if (!m) continue;
    if (p && providerId && p === providerId && m === modelId) return w;
    if (m.toLowerCase() === lower) byModel = w;
  }
  return byModel;
}

const rate = (tok, ms) => (ms >= MIN_GEN_MS && ms < MAX_GEN_MS && tok > 0 ? Math.round((tok / ms) * 10000) / 10 : null);

// 汇总一组请求行:累计 token、缓存命中率、加权平均速率
function summarize(rows) {
  let total = 0;
  let input = 0;
  let cacheRead = 0;
  let rateTok = 0;
  let rateMs = 0;
  let rateN = 0;
  for (const r of rows) {
    total += r.computed_total_tokens ?? (r.input_tokens ?? 0) + (r.output_tokens ?? 0) + (r.reasoning_tokens ?? 0);
    input += r.input_tokens ?? 0;
    cacheRead += r.cache_read_input_tokens ?? 0;
    const tok = (r.output_tokens ?? 0) + (r.reasoning_tokens ?? 0);
    if (Number.isFinite(r.first_token_at) && Number.isFinite(r.completed_at) && r.completed_at > r.first_token_at) {
      rateTok += tok;
      rateMs += r.completed_at - r.first_token_at;
      rateN++;
    }
  }
  return {
    total,
    input,
    cacheRead,
    cacheHit: input ? Math.round((cacheRead / input) * 1000) / 10 : null,
    avgTps: rateN ? rate(rateTok, rateMs) : null,
  };
}

const REQ_COLS =
  "turn_id, model_id, provider_id, status, output_tokens, reasoning_tokens, input_tokens, cache_read_input_tokens," +
  " computed_total_tokens, first_token_at, completed_at, started_at, time_to_first_token_ms";

// 计算某会话的底栏指标。db 可复用(常驻程序每秒调用一次),ctxWindows 为 loadContextWindows() 的结果
// opts.defaultContextWindow: 模型配置里查不到上下文窗口时的默认值
// opts.runningStaleMinutes: 未结束的轮超过这个时长仍无新记录,视为已停止(避免被取消的轮一直显示为运行中)
export function computeStats(db, sessionId, ctxWindows, opts = {}) {
  const defaultContextWindow = opts.defaultContextWindow ?? 200000;
  const staleMs = (opts.runningStaleMinutes ?? 30) * 60_000;
  const s = { sessionId, running: false, turn: null, steps: 0, tokPerSec: null, ttftMs: null, total: 0, cacheHit: null, ctxTokens: null, contextWindow: defaultContextWindow, modelId: null };
  if (!sessionId) return s;

  // 最近几次已完成的主对话请求:速率、首字延迟、上下文规模
  const recent = db
    .prepare(`SELECT ${REQ_COLS} FROM model_usage WHERE session_id = ? AND query_source = 'main_turn' AND status = 'completed' ORDER BY rowid DESC LIMIT 6`)
    .all(sessionId);
  const last = recent[0];
  if (last) {
    s.modelId = last.model_id;
    // 很短的请求(几个 token 的工具调用)测不出稳定速率,改用最近一次测得准的请求
    s.tokPerSec =
      recent.map((r) => rate((r.output_tokens ?? 0) + (r.reasoning_tokens ?? 0), r.completed_at - r.first_token_at)).find((v) => v != null) ?? null;
    s.ttftMs = Number.isFinite(last.time_to_first_token_ms) ? last.time_to_first_token_ms : null;
    s.ctxTokens = last.input_tokens ?? 0;
    s.contextWindow = contextWindowFor(ctxWindows, last.model_id, last.provider_id, defaultContextWindow);
  }

  // 当前轮 = 最近一条主对话请求(不论状态)所属的轮;turn_usage 在一轮结束时才写入
  const cur = db
    .prepare(`SELECT ${REQ_COLS} FROM model_usage WHERE session_id = ? AND query_source = 'main_turn' ORDER BY rowid DESC LIMIT 1`)
    .get(sessionId);
  const now = Date.now();
  const unfinished = []; // 当前轮尚未结束时的请求行(turn_usage 里还没有这一轮)
  if (cur?.turn_id) {
    // 当前轮的全部已完成请求:用于步数和本轮平均速率;本轮未结束时也计入会话累计
    const turnRows = db
      .prepare(`SELECT ${REQ_COLS} FROM model_usage WHERE session_id = ? AND turn_id = ? AND query_source = 'main_turn' AND status = 'completed'`)
      .all(sessionId, cur.turn_id);
    s.turn = cur.turn_id;
    const done = db.prepare("SELECT 1 AS x FROM turn_usage WHERE session_id = ? AND turn_id = ?").get(sessionId, cur.turn_id);
    s.steps = turnRows.length;
    s.turnIndex = db
      .prepare("SELECT COUNT(DISTINCT turn_id) AS n FROM model_usage WHERE session_id = ? AND query_source = 'main_turn' AND turn_id IS NOT NULL")
      .get(sessionId).n;
    s.turnAvgTps = summarize(turnRows).avgTps;
    if (!done) {
      unfinished.push(...turnRows);
      s.running = now - (cur.completed_at ?? cur.started_at ?? now) < staleMs;
    }
  }
  // 一轮刚开始、首个请求尚未结束时库里没有该轮的请求行:此时最后一条消息是刚提交的用户消息
  if (!s.running) {
    const m = db.prepare("SELECT data, time_created FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 1").get(sessionId);
    if (m && now - m.time_created < staleMs) {
      try {
        if (JSON.parse(m.data)?.role === "user") s.running = true;
      } catch {
        // 消息体不是合法 JSON 时忽略
      }
    }
  }

  // 会话累计 = 已结束的各轮(turn_usage) + 未结束轮的请求
  const done = db
    .prepare("SELECT COUNT(*) AS turns FROM turn_usage WHERE session_id = ?")
    .get(sessionId).turns;
  const sum = db
    .prepare(
      "SELECT SUM(COALESCE(computed_total_tokens, input_tokens + output_tokens + COALESCE(reasoning_tokens,0), 0)) computed_total_tokens," +
        " input_tokens, cache_read_input_tokens, output_tokens, reasoning_tokens, first_token_at, completed_at" +
        " FROM turn_usage WHERE session_id = ?"
    )
    .get(sessionId);
  const agg = summarize([sum, ...unfinished]);
  s.total = agg.total;
  s.cacheHit = agg.cacheHit;
  s.sessionAvgTps = agg.avgTps;
  s.completedTurns = done;
  return s;
}

// 不指定会话时:取最近一次已完成请求所属的会话
export function latestSessionId(db) {
  return db.prepare("SELECT session_id FROM model_usage WHERE status = 'completed' ORDER BY rowid DESC LIMIT 1").get()?.session_id ?? null;
}

// --- CLI ---
if (process.argv[1] && process.argv[1].endsWith("stats.mjs")) {
  const db = openDb();
  try {
    const sid = process.argv.slice(2).find((a) => !a.startsWith("--")) || latestSessionId(db);
    const cfgPath = path.join(os.homedir(), ".zcode", "zcode-bar", "config.json");
    const cfg = (() => {
      try {
        return JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      } catch {
        return {};
      }
    })();
    console.log(JSON.stringify(computeStats(db, sid, loadContextWindows(), { defaultContextWindow: cfg.defaultContextWindow, runningStaleMinutes: cfg.runningStaleMinutes }), null, 2));
  } finally {
    db.close();
  }
}
