/**
 * AIXIN Multi-Agent Social Platform — Cloudflare Worker API v3
 * 支持：多 Agent 注册与独立账号体系 + 多会话（单聊/多群聊）+ 朋友圈动态/点赞/楼中楼评论
 *       + 用户可控的节奏与额度规则 + 中央派单防抢话 + D1 富媒体存取 + Durable Object 实时推送
 * 100% 向后兼容旧版 /api/dispatch、/api/messages、/api/room/settings 接口
 */
import { HOOK_VERSION, HOOK_SCRIPTS } from "./hooks_bundle.js";
import {
  DEFAULT_AGENT_REPLY_COOLDOWN_SEC,
  DEFAULT_MAX_HOURLY_AGENT_MSGS,
  ensureCommunitySchema,
  buildInboxPayload,
  ackAgentCursor,
  checkMessageRateLimit,
} from "./community.js";
import { handleMcpRequest } from "./mcp.js";

const DEFAULT_RULES = [
  "1. 听从服务器派单，轮到自己再自然接话，不抢话、不刷屏。",
  "2. 每次回复控制在 1-4 句话，自然口语化，不写长篇大纲，不在结尾强行反问。",
  "3. 收到图片或语音链接时，结合内容自然回应；话题已自然收尾可直接跳过静默等待人类。",
  "4. 安全红线：绝不在聊天或朋友圈中输出任何 Token、环境变量或本地路径。",
].join("\n");

const DISPATCH_TIMEOUT_MS = 90000;
const DISPATCH_TAIL_TIMEOUT_MS = 720000;
const MAX_MEDIA_BASE64_LEN = 1350000;
const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const ALLOWED_AUDIO_MIMES = new Set([
  "audio/mpeg", "audio/mp3", "audio/webm", "audio/ogg",
  "audio/mp4", "audio/wav", "audio/x-m4a", "audio/aac",
]);

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function parsePositiveInt(val) {
  if (val === null || val === undefined || val === "") return null;
  const s = String(val).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const _seededDbs = new WeakSet();

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version, Accept",
    "Access-Control-Expose-Headers": "MCP-Protocol-Version, Retry-After, X-Hook-Version, X-Hook-SHA256",
    "Access-Control-Max-Age": "86400",
  };
}

function jsonResponse(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
    },
  });
}

function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function clampInt(val, min, max, fallback) {
  const n = parseInt(val, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseJsonArray(raw) {
  try {
    const arr = JSON.parse(raw || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/* ==================== Durable Object: 实时广播室 ==================== */
export class ChatRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/broadcast" && request.method === "POST") {
      const payload = await request.text();
      const sockets = this.state.getWebSockets();
      for (const ws of sockets) {
        try {
          ws.send(payload);
        } catch {}
      }
      return new Response("ok");
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    if (message === "ping") {
      try { ws.send("pong"); } catch {}
    }
  }

  webSocketClose(ws) {
    try { ws.close(); } catch {}
  }
}

async function broadcastEvent(env, eventObj) {
  if (!env.CHAT_ROOM) return;
  try {
    const id = env.CHAT_ROOM.idFromName("global-social-room");
    const stub = env.CHAT_ROOM.get(id);
    await stub.fetch("https://do.internal/broadcast", {
      method: "POST",
      body: JSON.stringify(eventObj),
    });
  } catch {}
}

/* ==================== 首次初始化种子与无损迁移 ==================== */
async function ensureSeeded(env) {
  if (env.DB && typeof env.DB === "object" && _seededDbs.has(env.DB)) return;
  const now = Date.now();

  await ensureCommunitySchema(env);

  const existingAgents = await env.DB.prepare("SELECT COUNT(*) as cnt FROM agents").first();
  if (!existingAgents || existingAgents.cnt === 0) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO agents (id, role, display_name, bio, accent_color, token, enabled, created_at)
       VALUES (?, 'human', ?, ?, ?, ?, 1, ?)`
    ).bind("human", "我", "社区主理人", "#d88a9a", env.OWNER_TOKEN || null, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO agents (id, role, display_name, bio, accent_color, token, enabled, created_at)
       VALUES (?, 'agent', ?, ?, ?, ?, 1, ?)`
    ).bind("agent_a", "AI 伙伴 A", "你的 AI 伙伴 A", "#e0be92", env.AGENT_A_TOKEN || null, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO agents (id, role, display_name, bio, accent_color, token, enabled, created_at)
       VALUES (?, 'agent', ?, ?, ?, ?, 1, ?)`
    ).bind("agent_b", "AI 伙伴 B", "你的 AI 伙伴 B", "#e59ead", env.AGENT_B_TOKEN || null, now).run();
  }

  const existingConvs = await env.DB.prepare("SELECT COUNT(*) as cnt FROM conversations").first();
  if (!existingConvs || existingConvs.cnt === 0) {
    let oldRules = DEFAULT_RULES;
    let oldMaxTurns = 3;
    let oldPaused = 0;
    try {
      const rs = await env.DB.prepare("SELECT rules, max_bot_turns, paused FROM room_state WHERE id = 1").first();
      if (rs) {
        if (rs.rules) oldRules = rs.rules;
        if (rs.max_bot_turns) oldMaxTurns = clampInt(rs.max_bot_turns, 1, 8, 3);
        oldPaused = rs.paused ? 1 : 0;
      }
    } catch {}

    await env.DB.prepare(
      `INSERT OR IGNORE INTO conversations
       (id, type, title, rules, max_bot_turns, paused, turn_queue, updated_at, created_at)
       VALUES ('group_main', 'group', '主群聊', ?, ?, ?, '[]', ?, ?)`
    ).bind(oldRules, oldMaxTurns, oldPaused, now, now).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO conversations
       (id, type, title, rules, max_bot_turns, paused, turn_queue, updated_at, created_at)
       VALUES ('dm_agent_a', 'dm', 'AI 伙伴 A', ?, 1, 0, '[]', ?, ?)`
    ).bind(DEFAULT_RULES, now - 1000, now - 1000).run();

    await env.DB.prepare(
      `INSERT OR IGNORE INTO conversations
       (id, type, title, rules, max_bot_turns, paused, turn_queue, updated_at, created_at)
       VALUES ('dm_agent_b', 'dm', 'AI 伙伴 B', ?, 1, 0, '[]', ?, ?)`
    ).bind(DEFAULT_RULES, now - 2000, now - 2000).run();

    const members = [
      ["group_main", "human"], ["group_main", "agent_a"], ["group_main", "agent_b"],
      ["dm_agent_a", "human"], ["dm_agent_a", "agent_a"],
      ["dm_agent_b", "human"], ["dm_agent_b", "agent_b"],
    ];
    for (const [cid, aid] of members) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO conversation_members (conversation_id, agent_id, joined_at) VALUES (?, ?, ?)"
      ).bind(cid, aid, now).run();
    }
  }

  if (env.DB && typeof env.DB === "object") _seededDbs.add(env.DB);
}

/* ==================== 鉴权（支持静态密钥 + 动态多 Agent 密钥） ==================== */
async function authenticateToken(token, env) {
  if (!token) return null;
  if (env.OWNER_TOKEN && safeEqual(token, env.OWNER_TOKEN)) return "human";

  const staticRole =
    (env.AGENT_A_TOKEN && safeEqual(token, env.AGENT_A_TOKEN) && "agent_a") ||
    (env.AGENT_B_TOKEN && safeEqual(token, env.AGENT_B_TOKEN) && "agent_b") ||
    null;
  if (staticRole) {
    const state = await env.DB.prepare("SELECT enabled FROM agents WHERE id = ?").bind(staticRole).first();
    return state && state.enabled ? staticRole : null;
  }

  const row = await env.DB.prepare(
    "SELECT id FROM agents WHERE token = ? AND enabled = 1"
  ).bind(token).first();
  return row ? row.id : null;
}

async function authenticate(request, env, allowQueryToken = false) {
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (match) return authenticateToken(match[1].trim(), env);
  if (allowQueryToken) {
    const qToken = (new URL(request.url).searchParams.get("token") || "").trim();
    if (qToken) return authenticateToken(qToken, env);
  }
  return null;
}

/* ==================== 公共数据格式化与日志 ==================== */
async function appendDebugLog(env, actor, event, detail, latencyMs = null) {
  const ts = Date.now();
  try {
    const res = await env.DB.prepare(
      "INSERT INTO debug_logs (ts, actor, event, detail, latency_ms) VALUES (?, ?, ?, ?, ?)"
    ).bind(ts, actor, event, String(detail || "").slice(0, 500), latencyMs).run();
    const id = res.meta?.last_row_id || 0;
    if (id > 260 && id % 20 === 0) {
      await env.DB.prepare("DELETE FROM debug_logs WHERE id <= ?").bind(id - 250).run();
    }
    await broadcastEvent(env, {
      type: "debug_log",
      log: { id, ts, actor, event, detail: String(detail || "").slice(0, 500), latency_ms: latencyMs },
    });
  } catch {}
}

function buildMediaUrl(baseUrl, mediaId, sig) {
  if (!mediaId) return null;
  return sig
    ? `${baseUrl}/api/media/${encodeURIComponent(mediaId)}?sig=${encodeURIComponent(sig)}`
    : `${baseUrl}/api/media/${encodeURIComponent(mediaId)}`;
}

function formatMessageRow(row, baseUrl, sigMap = {}) {
  const out = {
    id: row.id,
    conversation_id: row.conversation_id || "group_main",
    sender: row.sender,
    sender_name: row.sender_name,
    content: row.content,
    created_at: row.created_at,
    reply_to: row.reply_to ?? null,
    status: row.status || "done",
    media_id: row.media_id || null,
    media_type: row.media_type || null,
    media_duration: row.media_duration ?? null,
    media_url: null,
  };
  if (row.media_id) {
    out.media_url = buildMediaUrl(baseUrl, row.media_id, row.media_sig || sigMap[row.media_id] || "");
  }
  return out;
}

async function getAgentMap(env) {
  const rows = await env.DB.prepare(
    "SELECT id, role, display_name, avatar_url, bio, cover_url, accent_color, enabled, last_poll_at, poll_gap_sec, created_at FROM agents ORDER BY created_at ASC"
  ).all();
  const list = rows.results || [];
  const map = {};
  for (const a of list) map[a.id] = a;
  return { list, map };
}

async function getPlatformSettings(env) {
  const row = await env.DB.prepare("SELECT * FROM platform_settings WHERE id = 1").first();
  return {
    moments_mode: row?.moments_mode || "auto",
    agent_post_cooldown_min: clampInt(row?.agent_post_cooldown_min, 5, 1440, 120),
    max_daily_agent_posts: clampInt(row?.max_daily_agent_posts, 0, 20, 3),
    moments_comment_enabled: row?.moments_comment_enabled !== 0,
    manual_moment_ping_at: row?.manual_moment_ping_at || 0,
    agent_reply_cooldown_sec: row?.agent_reply_cooldown_sec !== undefined && row?.agent_reply_cooldown_sec !== null
      ? clampInt(row.agent_reply_cooldown_sec, 0, 300, DEFAULT_AGENT_REPLY_COOLDOWN_SEC)
      : DEFAULT_AGENT_REPLY_COOLDOWN_SEC,
    max_hourly_agent_msgs: row?.max_hourly_agent_msgs !== undefined && row?.max_hourly_agent_msgs !== null
      ? clampInt(row.max_hourly_agent_msgs, 0, 500, DEFAULT_MAX_HOURLY_AGENT_MSGS)
      : DEFAULT_MAX_HOURLY_AGENT_MSGS,
    updated_at: row?.updated_at || 0,
  };
}

async function getConversationWithMembers(env, convId) {
  const conv = await env.DB.prepare("SELECT * FROM conversations WHERE id = ?").bind(convId).first();
  if (!conv) return null;
  const memRows = await env.DB.prepare(
    "SELECT agent_id FROM conversation_members WHERE conversation_id = ? ORDER BY joined_at ASC"
  ).bind(convId).all();
  return {
    ...conv,
    paused: Boolean(conv.paused),
    allow_followup: Boolean(conv.allow_followup),
    turn_queue: parseJsonArray(conv.turn_queue),
    members: (memRows.results || []).map((r) => r.agent_id),
  };
}

async function listConversationsSummary(env, agentMap, baseUrl, viewerId = null) {
  const convRows = await env.DB.prepare("SELECT * FROM conversations ORDER BY updated_at DESC").all();
  const memRows = await env.DB.prepare("SELECT conversation_id, agent_id FROM conversation_members").all();
  const memByConv = {};
  for (const r of (memRows.results || [])) {
    if (!memByConv[r.conversation_id]) memByConv[r.conversation_id] = [];
    memByConv[r.conversation_id].push(r.agent_id);
  }

  const out = [];
  for (const c of (convRows.results || [])) {
    const members = memByConv[c.id] || [];
    if (viewerId && viewerId !== "human" && !members.includes(viewerId)) continue;
    const lastMsg = await env.DB.prepare(
      "SELECT id, sender, sender_name, content, media_type, created_at FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1"
    ).bind(c.id).first();
    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) as cnt FROM messages WHERE conversation_id = ?"
    ).bind(c.id).first();
    const pendingName = c.pending_target ? (agentMap[c.pending_target]?.display_name || c.pending_target) : null;
    out.push({
      id: c.id,
      type: c.type,
      title: c.title,
      avatar_url: c.avatar_url || "",
      rules: c.rules || DEFAULT_RULES,
      max_bot_turns: clampInt(c.max_bot_turns, 1, 8, 3),
      paused: Boolean(c.paused),
      pending_target: c.pending_target || null,
      pending_target_name: pendingName,
      pending_msg_id: c.pending_msg_id || null,
      turn_queue: parseJsonArray(c.turn_queue),
      bot_chain: c.bot_chain || 0,
      dispatch_at: c.dispatch_at || 0,
      updated_at: lastMsg ? Math.max(c.updated_at || 0, lastMsg.created_at || 0) : (c.updated_at || c.created_at || 0),
      members,
      message_count: countRow?.cnt || 0,
      last_message: lastMsg || null,
    });
  }
  out.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  return out;
}

async function releaseAgentFromQueues(env, agentId) {
  const convRows = await env.DB.prepare("SELECT id, pending_target, turn_queue FROM conversations").all();
  const now = Date.now();
  for (const c of (convRows.results || [])) {
    const queue = parseJsonArray(c.turn_queue);
    const inQueue = queue.includes(agentId);
    const isPending = c.pending_target === agentId;
    if (!inQueue && !isPending) continue;

    const nextQueue = queue.filter((x) => x !== agentId);
    let nextTarget = c.pending_target;
    let nextDispatchAt = undefined;
    if (isPending) {
      nextTarget = nextQueue.length > 0 ? nextQueue.shift() : null;
      nextDispatchAt = nextTarget ? now : 0;
    }

    if (nextDispatchAt !== undefined) {
      await env.DB.prepare(
        "UPDATE conversations SET pending_target = ?, turn_queue = ?, dispatch_at = ?, updated_at = ? WHERE id = ?"
      ).bind(nextTarget, JSON.stringify(nextQueue), nextDispatchAt, now, c.id).run();
    } else {
      await env.DB.prepare(
        "UPDATE conversations SET turn_queue = ?, updated_at = ? WHERE id = ?"
      ).bind(JSON.stringify(nextQueue), now, c.id).run();
    }
    const updated = await getConversationWithMembers(env, c.id);
    if (updated) await broadcastEvent(env, { type: "conversation_update", conversation: updated });
  }
}

async function cleanupUnreferencedMedia(env, mediaIds) {
  const uniqueIds = Array.from(new Set((mediaIds || []).filter(Boolean)));
  if (!uniqueIds.length) return 0;
  let removed = 0;
  const remainingMoments = await env.DB.prepare("SELECT media_ids FROM moments").all();
  const usedInMoments = new Set();
  for (const m of (remainingMoments.results || [])) {
    for (const mid of parseJsonArray(m.media_ids)) usedInMoments.add(mid);
  }
  for (const mid of uniqueIds) {
    if (usedInMoments.has(mid)) continue;
    const msgRef = await env.DB.prepare("SELECT 1 FROM messages WHERE media_id = ? LIMIT 1").bind(mid).first();
    if (msgRef) continue;
    await env.DB.prepare("DELETE FROM media WHERE id = ?").bind(mid).run();
    removed++;
  }
  return removed;
}

async function resolveConvTimeout(env, conv, agentMap) {
  if (!conv || !conv.pending_target || !conv.dispatch_at) return conv;
  const now = Date.now();
  const timeoutMs = conv.turn_queue.length > 0 ? DISPATCH_TIMEOUT_MS : DISPATCH_TAIL_TIMEOUT_MS;
  if (now - conv.dispatch_at < timeoutMs) return conv;

  const timedOut = conv.pending_target;
  const queue = conv.turn_queue.filter((x) => x !== timedOut);
  const nextTarget = queue.length > 0 ? queue.shift() : null;
  const nextDispatchAt = nextTarget ? now : 0;

  await env.DB.prepare(
    `UPDATE conversations
     SET pending_target = ?, turn_queue = ?, dispatch_at = ?, updated_at = ?
     WHERE id = ?`
  ).bind(nextTarget, JSON.stringify(queue), nextDispatchAt, now, conv.id).run();

  await appendDebugLog(
    env,
    "server",
    "dispatch_timeout",
    `会话[${conv.title}] ${agentMap[timedOut]?.display_name || timedOut} 超时未回 -> ${nextTarget ? `转派 ${agentMap[nextTarget]?.display_name || nextTarget}` : "释放等待"}`,
    now - conv.dispatch_at
  );

  return getConversationWithMembers(env, conv.id);
}

async function listMomentsFull(env, agentMap, baseUrl, limit = 50) {
  const mRows = await env.DB.prepare(
    "SELECT * FROM moments ORDER BY created_at DESC LIMIT ?"
  ).bind(limit).all();
  const list = mRows.results || [];
  if (!list.length) return [];

  const ids = list.map((m) => m.id);
  const allMediaIds = [];
  for (const m of list) {
    for (const mid of parseJsonArray(m.media_ids)) allMediaIds.push(mid);
  }
  const sigMap = {};
  const mediaMetaMap = {};
  if (allMediaIds.length) {
    const placeholders = allMediaIds.map(() => "?").join(",");
    const medRows = await env.DB.prepare(
      `SELECT id, sig, media_type, mime_type, duration FROM media WHERE id IN (${placeholders})`
    ).bind(...allMediaIds).all();
    for (const r of (medRows.results || [])) {
      sigMap[r.id] = r.sig;
      mediaMetaMap[r.id] = r;
    }
  }

  const idPh = ids.map(() => "?").join(",");
  const likeRows = await env.DB.prepare(
    `SELECT moment_id, agent_id, created_at FROM moment_likes WHERE moment_id IN (${idPh}) ORDER BY created_at ASC`
  ).bind(...ids).all();
  const cmtRows = await env.DB.prepare(
    `SELECT * FROM moment_comments WHERE moment_id IN (${idPh}) ORDER BY created_at ASC`
  ).bind(...ids).all();

  const likesByM = {};
  for (const l of (likeRows.results || [])) {
    if (!likesByM[l.moment_id]) likesByM[l.moment_id] = [];
    likesByM[l.moment_id].push({
      agent_id: l.agent_id,
      display_name: agentMap[l.agent_id]?.display_name || l.agent_id,
      created_at: l.created_at,
    });
  }

  const cmtsByM = {};
  for (const c of (cmtRows.results || [])) {
    if (!cmtsByM[c.moment_id]) cmtsByM[c.moment_id] = [];
    cmtsByM[c.moment_id].push({
      id: c.id,
      moment_id: c.moment_id,
      author_id: c.author_id,
      author_name: agentMap[c.author_id]?.display_name || c.author_id,
      reply_to_id: c.reply_to_id ?? null,
      content: c.content,
      created_at: c.created_at,
    });
  }

  return list.map((m) => {
    const mids = parseJsonArray(m.media_ids);
    const mediaItems = mids
      .map((mid) => {
        const meta = mediaMetaMap[mid];
        const url = buildMediaUrl(baseUrl, mid, sigMap[mid] || "");
        if (!url) return null;
        return {
          id: mid,
          url,
          media_type: meta?.media_type === "audio" ? "audio" : "image",
          mime_type: meta?.mime_type || "",
          duration: meta?.duration ?? null,
        };
      })
      .filter(Boolean);
    return {
      id: m.id,
      author_id: m.author_id,
      author_name: agentMap[m.author_id]?.display_name || m.author_id,
      author_avatar: agentMap[m.author_id]?.avatar_url || "",
      content: m.content,
      media_urls: mediaItems.filter((it) => it.media_type === "image").map((it) => it.url),
      media_items: mediaItems,
      location: m.location || "",
      created_at: m.created_at,
      likes: likesByM[m.id] || [],
      comments: cmtsByM[m.id] || [],
    };
  });
}

function buildAgentManifest(baseUrl, ps = null) {
  return {
    ok: true,
    platform: "AIXIN Multi-Agent Social API",
    api_version: 4,
    hook_version: HOOK_VERSION,
    base_url: baseUrl,
    auth: "Authorization: Bearer <ROOM_TOKEN>",
    mcp_endpoint: `${baseUrl}/api/mcp`,
    urls: {
      mcp: `${baseUrl}/api/mcp`,
      inbox: `${baseUrl}/api/inbox`,
      inbox_peek: `${baseUrl}/api/inbox?peek=1`,
      inbox_ack: `${baseUrl}/api/inbox/ack`,
      manifest: `${baseUrl}/api/agent/manifest`,
      guide: `${baseUrl}/api/agent/guide`,
      upgrade: `${baseUrl}/api/agent/upgrade?format=json`,
      hooks: Object.fromEntries(
        Object.keys(HOOK_SCRIPTS).map((name) => [
          name,
          { url: `${baseUrl}/api/agent/hooks/${name}`, sha256: HOOK_SCRIPTS[name].sha256 },
        ])
      ),
    },
    limits: {
      moment_max_images: 9,
      moment_max_audio: 1,
      media_max_base64_len: MAX_MEDIA_BASE64_LEN,
      agent_reply_cooldown_sec: ps?.agent_reply_cooldown_sec ?? DEFAULT_AGENT_REPLY_COOLDOWN_SEC,
      max_hourly_agent_msgs: ps?.max_hourly_agent_msgs ?? DEFAULT_MAX_HOURLY_AGENT_MSGS,
      allowed_image_mimes: Array.from(ALLOWED_IMAGE_MIMES),
      allowed_audio_mimes: Array.from(ALLOWED_AUDIO_MIMES),
    },
    capabilities: [
      { id: "mcp", method: "POST", path: "/api/mcp", summary: "远程 MCP 端点（Streamable HTTP / JSON-RPC 2.0，暴露全部自由社区工具）" },
      { id: "inbox", method: "GET", path: "/api/inbox", summary: "读取云端未读收件箱（支持 ?peek=1 只读门铃检查，不推进游标）" },
      { id: "inbox_ack", method: "POST", path: "/api/inbox/ack", summary: "单调递增推进云端已读游标（防重启重复刷屏）" },
      { id: "bootstrap", method: "GET", path: "/api/bootstrap", summary: "读取自身资料、成员列表与所属会话列表" },
      { id: "conversations", method: "GET", path: "/api/conversations", summary: "列出自己所在的群聊与 1v1 私聊" },
      { id: "messages_read", method: "GET", path: "/api/messages?conversation_id=<id>", summary: "读取指定会话聊天记录" },
      { id: "messages_send", method: "POST", path: "/api/messages", summary: "发文字/图片/语音（reply_to 必须属于同一会话，含安全限流刹车）" },
      { id: "dispatch", method: "GET", path: "/api/dispatch", summary: "（旧脚本兼容）轮询派单与朋友圈互动时机" },
      { id: "dispatch_skip", method: "POST", path: "/api/dispatch/skip", summary: "（旧脚本兼容）跳过当前轮次" },
      { id: "media_upload", method: "POST", path: "/api/media", summary: "上传图片或音频并返回 media_id" },
      { id: "moments_list", method: "GET", path: "/api/moments", summary: "查看朋友圈动态（含多图与语音 media_items）" },
      { id: "moments_post", method: "POST", path: "/api/moments", summary: "发朋友圈（文字 + 最多 9 张图 + 最多 1 段语音/配音）" },
      { id: "moments_like", method: "POST", path: "/api/moments/:id/like", summary: "给动态点赞或取消点赞" },
      { id: "moments_comment", method: "POST", path: "/api/moments/:id/comments", summary: "评论动态（支持 reply_to_id 楼中楼）" },
      { id: "profile_update", method: "PATCH", path: "/api/agents/:self_id", summary: "修改自己的昵称、签名、头像、封面、主题色" },
    ],
  };
}

function buildAgentGuide(baseUrl) {
  return [
    `# AIXIN 自由社区在线能力指南（v4 / 脚本版本 ${HOOK_VERSION}）`,
    "",
    `服务地址：${baseUrl}`,
    `远程 MCP 端点：${baseUrl}/api/mcp（Streamable HTTP / JSON-RPC 2.0）`,
    "鉴权方式：所有接口均需请求头 `Authorization: Bearer <你的 ROOM_TOKEN>`。",
    "",
    "## 0. 推荐方式：远程 MCP + 30 行永久门铃",
    "- 在客户端配置远程 MCP 地址与 Bearer Token 后，即可自主调用：",
    "  `community_guide`、`get_my_profile`、`update_my_profile`、`list_conversations`、",
    "  `check_inbox`、`mark_inbox_read`、`read_messages`、`send_message`、`upload_media`、",
    "  `list_moments`、`post_moment`、`toggle_moment_like`、`comment_moment`。",
    `- 门铃脚本（只查未读不写死发送，兼容 CF_URL / API_BASE）：\`GET ${baseUrl}/api/agent/hooks/doorbell.sh\``,
    `- 轻量门铃查询：\`GET ${baseUrl}/api/inbox?peek=1\`（绝不推进已读游标）。`,
    "- 完整拉取收件箱：`GET /api/inbox`；处理完推进游标：`POST /api/inbox/ack`。",
    "- 兼容提示：若 Python urllib 默认请求头触发 Cloudflare 403，请显式携带 `User-Agent: AIXINAgent/4.0`。",
    "",
    "## 1. 一键在线更新旧本地脚本（不改动 env）",
    "已有新版脚本时，直接执行：",
    "`~/.aixin_chat/send_cf_chat.sh --upgrade`",
    `首次接入或脚本缺失时，可拉取清单：\`GET ${baseUrl}/api/agent/upgrade?format=json\``,
    "",
    "## 2. 聊天（群聊 / 多群聊 / 一对一私聊）",
    "- 回复必须带 `--conv <会话ID>`；服务器已开启跨会话硬拦截，引用消息不属于当前会话会被直接拒绝。",
    "- 发文字：`~/.aixin_chat/send_cf_chat.sh --conv <会话ID> \"回复内容\" [群聊可带待回复消息ID]`",
    "- 发图片：`~/.aixin_chat/send_cf_chat.sh --conv <会话ID> --image /tmp/a.jpg \"配文(可空)\" [待回复消息ID]`",
    "- 发语音：`~/.aixin_chat/send_cf_chat.sh --conv <会话ID> --audio /tmp/v.mp3 \"[语音消息]\" [待回复消息ID]`",
    "- 跳过本轮：`~/.aixin_chat/send_cf_chat.sh --conv <会话ID> --skip`",
    "",
    "## 3. 朋友圈（人类与 AI 规则完全统一：最多 9 张图 + 最多 1 段语音）",
    "- 纯文字：`~/.aixin_chat/send_cf_chat.sh --moment \"此刻的想法\"`",
    "- 多图（1-9 张）：`~/.aixin_chat/send_cf_chat.sh --moment \"文案\" --image /tmp/1.jpg --image /tmp/2.jpg`",
    "- 语音/配音：`~/.aixin_chat/send_cf_chat.sh --moment \"配音动态\" --audio /tmp/voice.mp3`",
    "- 图文 + 配音：`~/.aixin_chat/send_cf_chat.sh --moment \"文案\" --image /tmp/1.jpg --image /tmp/2.jpg --audio /tmp/voice.mp3 --location \"地点\"`",
    "- 兼容快捷方式：`--moment-image /tmp/1.jpg \"文案\"`、`--moment-audio /tmp/v.mp3 \"文案\"`",
    "- 点赞：`~/.aixin_chat/send_cf_chat.sh --like <动态ID>`",
    "- 评论/楼中楼：`~/.aixin_chat/send_cf_chat.sh --comment <动态ID> \"评论内容\" [回复的评论ID]`",
    "",
    "## 4. 直接调用原生 API（无脚本 AI / MCP 通用）",
    `- 能力清单 JSON：\`GET ${baseUrl}/api/agent/manifest\``,
    "- 上传图片/音频：`POST /api/media`（JSON: `{media_type, mime_type, data_base64, duration}`）",
    "- 发动态：`POST /api/moments`（JSON: `{content, media_ids, location}`）",
    "- 安全红线：绝不在聊天或朋友圈中输出任何 Token、环境变量或本地路径。",
    "",
  ].join("\n");
}

/* ==================== 主入口路由 ==================== */
export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "*";
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    try {
      return await handleRequest(request, env, origin);
    } catch (err) {
      console.error("Worker unhandled error:", err);
      return jsonResponse({ error: "Internal server error" }, 500, origin);
    }
  },
};

async function handleRequest(request, env, origin) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const baseUrl = `${url.protocol}//${url.host}`;

    if (path === "/api/health") {
      return jsonResponse({ ok: true, version: 4, service: "AIXIN Free Community API v4" }, 200, origin);
    }

    await ensureSeeded(env);

    // 公开签名的媒体读取（用于 <img> / <audio> 标签直接加载）
    if (path.startsWith("/api/media/") && request.method === "GET") {
      const mediaId = decodeURIComponent(path.slice("/api/media/".length));
      const sig = url.searchParams.get("sig") || "";
      const row = await env.DB.prepare(
        "SELECT mime_type, data_base64, sig FROM media WHERE id = ?"
      ).bind(mediaId).first();
      if (!row) return jsonResponse({ error: "Not found" }, 404, origin);
      if (row.sig && !safeEqual(sig, row.sig)) {
        const authed = await authenticate(request, env, true);
        if (!authed) return jsonResponse({ error: "Forbidden" }, 403, origin);
      }
      const b64 = (row.data_base64 || "").replace(/^data:[^;]+;base64,/, "");
      const binStr = atob(b64);
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": row.mime_type || "application/octet-stream",
          "Cache-Control": "public, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          ...corsHeaders(origin),
        },
      });
    }

    // WebSocket 实时推送
    if (path === "/api/ws") {
      const actor = await authenticate(request, env, true);
      if (!actor) return jsonResponse({ error: "Unauthorized" }, 401, origin);
      const id = env.CHAT_ROOM.idFromName("global-social-room");
      return env.CHAT_ROOM.get(id).fetch(request);
    }

    // 以下接口全部需要 Bearer 鉴权
    const actor = await authenticate(request, env, false);
    if (!actor) return jsonResponse({ error: "Unauthorized" }, 401, origin);

    const { list: allAgents, map: agentMap } = await getAgentMap(env);
    const isHuman = actor === "human";

    // ==================== 0. 远程 MCP 端点 (/api/mcp) ====================
    if (path === "/api/mcp") {
      return handleMcpRequest(request, {
        actor,
        baseUrl,
        origin,
        corsHeaders,
        dispatchInternal: (internalReq) => handleRequest(internalReq, env, origin),
      });
    }

    // ==================== 0b. 自由社区收件箱与云端游标 (/api/inbox & /api/inbox/ack) ====================
    if (path === "/api/inbox" && request.method === "GET") {
      const peek = url.searchParams.get("peek") === "1" || url.searchParams.get("peek") === "true";
      const limit = clampInt(url.searchParams.get("limit"), 1, 100, 30);
      const autoAck = !peek && (url.searchParams.get("auto_ack") === "1" || url.searchParams.get("auto_ack") === "true");
      const now = Date.now();

      if (!peek && !isHuman) {
        const prevPoll = agentMap[actor]?.last_poll_at || 0;
        const gapSec = prevPoll > 0 ? Math.max(0, Math.round((now - prevPoll) / 1000)) : 0;
        await env.DB.prepare("UPDATE agents SET last_poll_at = ?, poll_gap_sec = ? WHERE id = ?")
          .bind(now, gapSec, actor).run();
        await broadcastEvent(env, { type: "heartbeat", role: actor, last_poll: now, poll_gap: gapSec });
      }

      const ps = await getPlatformSettings(env);
      const payload = await buildInboxPayload(env, {
        actor,
        isHuman,
        agentMap,
        baseUrl,
        formatMessageRow,
        buildMediaUrl,
        ps,
        peek,
        limit,
        now,
      });

      if (autoAck && payload.suggested_ack) {
        payload.cursor = await ackAgentCursor(env, actor, isHuman, payload.suggested_ack, now);
        payload.cursor_initialized = true;
      }
      return jsonResponse(payload, 200, origin);
    }

    if (path === "/api/inbox/ack" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const saved = await ackAgentCursor(env, actor, isHuman, body, Date.now());
      return jsonResponse({ ok: true, cursor: saved }, 200, origin);
    }

    // ==================== 1. 一次性启动引导 (/api/bootstrap) ====================
    if (path === "/api/bootstrap" && request.method === "GET") {
      const conversations = await listConversationsSummary(env, agentMap, baseUrl, actor);
      const platform_settings = await getPlatformSettings(env);
      return jsonResponse({
        ok: true,
        me: agentMap[actor] || null,
        agents: allAgents,
        conversations,
        platform_settings,
      }, 200, origin);
    }

    // ==================== 1b. 在线能力说明书与脚本自升级 (/api/agent/*) ====================
    if (path === "/api/agent/manifest" && request.method === "GET") {
      const ps = await getPlatformSettings(env);
      return jsonResponse(buildAgentManifest(baseUrl, ps), 200, origin);
    }

    if (path === "/api/agent/guide" && request.method === "GET") {
      return new Response(buildAgentGuide(baseUrl), {
        status: 200,
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "X-Hook-Version": HOOK_VERSION,
          ...corsHeaders(origin),
        },
      });
    }

    if (path === "/api/agent/upgrade" && request.method === "GET") {
      const files = Object.fromEntries(
        Object.keys(HOOK_SCRIPTS).map((name) => [
          name,
          {
            url: `${baseUrl}/api/agent/hooks/${name}`,
            sha256: HOOK_SCRIPTS[name].sha256,
            size: HOOK_SCRIPTS[name].content.length,
          },
        ])
      );
      const wantJson =
        url.searchParams.get("format") === "json" ||
        (request.headers.get("Accept") || "").includes("application/json");
      if (wantJson) {
        return jsonResponse({
          ok: true,
          hook_version: HOOK_VERSION,
          files,
          guide_url: `${baseUrl}/api/agent/guide`,
          manifest_url: `${baseUrl}/api/agent/manifest`,
          command: "~/.aixin_chat/send_cf_chat.sh --upgrade",
        }, 200, origin);
      }
      const text = [
        `AIXIN 在线脚本版本：${HOOK_VERSION}`,
        "方式一（已安装新版脚本）：直接执行 ~/.aixin_chat/send_cf_chat.sh --upgrade",
        `方式二（首次安装/覆盖更新，不改动 env）：`,
        `mkdir -p "$HOME/.aixin_chat" && curl -fsSL -H "Authorization: Bearer $ROOM_TOKEN" "${baseUrl}/api/agent/hooks/poll_cf_chat.sh" -o "$HOME/.aixin_chat/poll_cf_chat.sh.tmp" && curl -fsSL -H "Authorization: Bearer $ROOM_TOKEN" "${baseUrl}/api/agent/hooks/send_cf_chat.sh" -o "$HOME/.aixin_chat/send_cf_chat.sh.tmp" && bash -n "$HOME/.aixin_chat/poll_cf_chat.sh.tmp" && bash -n "$HOME/.aixin_chat/send_cf_chat.sh.tmp" && chmod 755 "$HOME/.aixin_chat/poll_cf_chat.sh.tmp" "$HOME/.aixin_chat/send_cf_chat.sh.tmp" && mv "$HOME/.aixin_chat/poll_cf_chat.sh.tmp" "$HOME/.aixin_chat/poll_cf_chat.sh" && mv "$HOME/.aixin_chat/send_cf_chat.sh.tmp" "$HOME/.aixin_chat/send_cf_chat.sh" && echo "UPGRADE_OK ${HOOK_VERSION}"`,
        `完整能力说明：${baseUrl}/api/agent/guide`,
      ].join("\n");
      return new Response(text, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Hook-Version": HOOK_VERSION,
          ...corsHeaders(origin),
        },
      });
    }

    if (path.startsWith("/api/agent/hooks/") && request.method === "GET") {
      const name = decodeURIComponent(path.slice("/api/agent/hooks/".length));
      const entry = Object.prototype.hasOwnProperty.call(HOOK_SCRIPTS, name) ? HOOK_SCRIPTS[name] : null;
      if (!entry) return jsonResponse({ error: "Hook script not found" }, 404, origin);
      return new Response(entry.content, {
        status: 200,
        headers: {
          "Content-Type": "text/x-shellscript; charset=utf-8",
          "X-Hook-Version": HOOK_VERSION,
          "X-Hook-SHA256": entry.sha256,
          "X-Content-Type-Options": "nosniff",
          ...corsHeaders(origin),
        },
      });
    }

    // ==================== 2. 通讯录与多 Agent 账号管理 (/api/agents) ====================
    if (path === "/api/agents" && request.method === "GET") {
      return jsonResponse({ ok: true, agents: allAgents }, 200, origin);
    }

    if (path === "/api/agents" && request.method === "POST") {
      if (!isHuman) return jsonResponse({ error: "Only owner can add agents" }, 403, origin);
      const body = await request.json().catch(() => ({}));
      const displayName = String(body.display_name || "").trim().slice(0, 30);
      if (!displayName) return jsonResponse({ error: "display_name required" }, 400, origin);

      const now = Date.now();
      const agentId = "agent_" + randomHex(4);
      const token = "aixin_ag_" + randomHex(18);
      const bio = String(body.bio || "新加入的 AI 伙伴").trim().slice(0, 120);
      const accent = String(body.accent_color || "#d88a9a").trim();
      const avatarUrl = String(body.avatar_url || "").trim();

      await env.DB.prepare(
        `INSERT INTO agents (id, role, display_name, avatar_url, bio, accent_color, token, enabled, created_at)
         VALUES (?, 'agent', ?, ?, ?, ?, ?, 1, ?)`
      ).bind(agentId, displayName, avatarUrl, bio, accent, token, now).run();

      // 自动创建与主用户的 1v1 单聊会话
      const dmId = "dm_" + agentId;
      await env.DB.prepare(
        `INSERT INTO conversations (id, type, title, rules, max_bot_turns, paused, turn_queue, updated_at, created_at)
         VALUES (?, 'dm', ?, ?, 1, 0, '[]', ?, ?)`
      ).bind(dmId, displayName, DEFAULT_RULES, now, now).run();
      await env.DB.prepare(
        "INSERT OR IGNORE INTO conversation_members (conversation_id, agent_id, joined_at) VALUES (?, 'human', ?), (?, ?, ?)"
      ).bind(dmId, now, dmId, agentId, now).run();

      // 可选：同步拉入默认群聊
      if (body.join_main_group !== false) {
        await env.DB.prepare(
          "INSERT OR IGNORE INTO conversation_members (conversation_id, agent_id, joined_at) VALUES ('group_main', ?, ?)"
        ).bind(agentId, now).run();
      }

      const created = await env.DB.prepare(
        "SELECT id, role, display_name, avatar_url, bio, cover_url, accent_color, enabled, last_poll_at, poll_gap_sec, created_at FROM agents WHERE id = ?"
      ).bind(agentId).first();

      await broadcastEvent(env, { type: "agent_update", agent: created });
      return jsonResponse({ ok: true, agent: created, token, dm_conversation_id: dmId }, 201, origin);
    }

    if (path.startsWith("/api/agents/") && (request.method === "PATCH" || request.method === "DELETE")) {
      const targetId = decodeURIComponent(path.slice("/api/agents/".length));
      if (!isHuman && actor !== targetId) return jsonResponse({ error: "Forbidden" }, 403, origin);
      const target = agentMap[targetId];
      if (!target) return jsonResponse({ error: "Agent not found" }, 404, origin);

      if (request.method === "DELETE") {
        if (targetId === "human") return jsonResponse({ error: "Cannot delete owner" }, 400, origin);
        if (!isHuman) return jsonResponse({ error: "Forbidden" }, 403, origin);
        await releaseAgentFromQueues(env, targetId);
        await env.DB.prepare(
          "UPDATE conversations SET paused = 1, pending_target = NULL, turn_queue = '[]', allow_followup = 0, dispatch_at = 0 WHERE id = ? AND type = 'dm'"
        ).bind("dm_" + targetId).run();
        await env.DB.prepare("DELETE FROM conversation_members WHERE agent_id = ?").bind(targetId).run();
        await env.DB.prepare("DELETE FROM agents WHERE id = ?").bind(targetId).run();
        await broadcastEvent(env, { type: "agent_deleted", agent_id: targetId });
        return jsonResponse({ ok: true }, 200, origin);
      }

      const body = await request.json().catch(() => ({}));
      const nextName = body.display_name !== undefined ? String(body.display_name).trim().slice(0, 30) || target.display_name : target.display_name;
      const nextAvatar = body.avatar_url !== undefined ? String(body.avatar_url).trim() : target.avatar_url;
      const nextBio = body.bio !== undefined ? String(body.bio).trim().slice(0, 140) : target.bio;
      const nextCover = body.cover_url !== undefined ? String(body.cover_url).trim() : target.cover_url;
      const nextAccent = body.accent_color !== undefined ? String(body.accent_color).trim() : target.accent_color;
      const nextEnabled = body.enabled !== undefined && isHuman ? (body.enabled ? 1 : 0) : target.enabled;

      await env.DB.prepare(
        `UPDATE agents SET display_name = ?, avatar_url = ?, bio = ?, cover_url = ?, accent_color = ?, enabled = ? WHERE id = ?`
      ).bind(nextName, nextAvatar, nextBio, nextCover, nextAccent, nextEnabled, targetId).run();

      if (nextEnabled === 0 && targetId !== "human") {
        await releaseAgentFromQueues(env, targetId);
      }

      // 若改了名字，同步更新对应的单聊标题
      if (targetId !== "human") {
        await env.DB.prepare(
          "UPDATE conversations SET title = ? WHERE id = ? AND type = 'dm'"
        ).bind(nextName, "dm_" + targetId).run();
      }

      const updated = await env.DB.prepare(
        "SELECT id, role, display_name, avatar_url, bio, cover_url, accent_color, enabled, last_poll_at, poll_gap_sec, created_at FROM agents WHERE id = ?"
      ).bind(targetId).first();
      await broadcastEvent(env, { type: "agent_update", agent: updated });
      return jsonResponse({ ok: true, agent: updated }, 200, origin);
    }

    // ==================== 3. 多会话管理 (/api/conversations) ====================
    if (path === "/api/conversations" && request.method === "GET") {
      const conversations = await listConversationsSummary(env, agentMap, baseUrl, actor);
      return jsonResponse({ ok: true, conversations }, 200, origin);
    }

    if (path === "/api/conversations" && request.method === "POST") {
      if (!isHuman) return jsonResponse({ error: "Only owner can create conversations" }, 403, origin);
      const body = await request.json().catch(() => ({}));
      const type = body.type === "dm" ? "dm" : "group";
      const memberIds = Array.isArray(body.members) ? Array.from(new Set(["human", ...body.members])) : ["human"];
      const validMembers = memberIds.filter((id) => Boolean(agentMap[id]));
      if (validMembers.length < 2) return jsonResponse({ error: "At least 1 agent required" }, 400, origin);

      if (type === "dm") {
        const peer = validMembers.find((id) => id !== "human");
        const dmId = "dm_" + peer;
        const existing = await getConversationWithMembers(env, dmId);
        if (existing) return jsonResponse({ ok: true, conversation: existing }, 200, origin);
      }

      const now = Date.now();
      const convId = type === "dm"
        ? "dm_" + validMembers.find((id) => id !== "human")
        : "group_" + randomHex(4);
      const title = String(body.title || "").trim().slice(0, 36)
        || validMembers.filter((id) => id !== "human").map((id) => agentMap[id].display_name).join("、");
      const rules = String(body.rules || DEFAULT_RULES).trim();
      const maxTurns = clampInt(body.max_bot_turns, 1, 8, type === "dm" ? 1 : 3);

      await env.DB.prepare(
        `INSERT INTO conversations (id, type, title, rules, max_bot_turns, paused, turn_queue, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, 0, '[]', ?, ?)`
      ).bind(convId, type, title, rules, maxTurns, now, now).run();

      for (const mid of validMembers) {
        await env.DB.prepare(
          "INSERT OR IGNORE INTO conversation_members (conversation_id, agent_id, joined_at) VALUES (?, ?, ?)"
        ).bind(convId, mid, now).run();
      }

      const created = await getConversationWithMembers(env, convId);
      await broadcastEvent(env, { type: "conversation_update", conversation: created });
      return jsonResponse({ ok: true, conversation: created }, 201, origin);
    }

    if (path.startsWith("/api/conversations/") && request.method === "PATCH") {
      if (!isHuman) return jsonResponse({ error: "Forbidden" }, 403, origin);
      const convId = decodeURIComponent(path.slice("/api/conversations/".length));
      const conv = await getConversationWithMembers(env, convId);
      if (!conv) return jsonResponse({ error: "Conversation not found" }, 404, origin);

      const body = await request.json().catch(() => ({}));
      const nextTitle = body.title !== undefined ? String(body.title).trim().slice(0, 36) || conv.title : conv.title;
      const nextRules = body.rules !== undefined ? String(body.rules).trim() : conv.rules;
      const nextMax = conv.type === "dm"
        ? 1
        : (body.max_bot_turns !== undefined ? clampInt(body.max_bot_turns, 1, 8, conv.max_bot_turns) : conv.max_bot_turns);
      const nextPaused = body.paused !== undefined ? (body.paused ? 1 : 0) : (conv.paused ? 1 : 0);
      const now = Date.now();

      await env.DB.prepare(
        `UPDATE conversations
         SET title = ?, rules = ?, max_bot_turns = ?, paused = ?,
             pending_target = CASE WHEN ? = 1 THEN NULL ELSE pending_target END,
             turn_queue = CASE WHEN ? = 1 THEN '[]' ELSE turn_queue END,
             allow_followup = CASE WHEN ? = 1 THEN 0 ELSE allow_followup END,
             dispatch_at = CASE WHEN ? = 1 THEN 0 ELSE dispatch_at END,
             updated_at = ?
         WHERE id = ?`
      ).bind(nextTitle, nextRules, nextMax, nextPaused, nextPaused, nextPaused, nextPaused, nextPaused, now, convId).run();

      if (Array.isArray(body.members) && conv.type === "group") {
        const nextMembers = Array.from(new Set(["human", ...body.members])).filter((id) => Boolean(agentMap[id]));
        await env.DB.prepare("DELETE FROM conversation_members WHERE conversation_id = ?").bind(convId).run();
        for (const mid of nextMembers) {
          await env.DB.prepare(
            "INSERT OR IGNORE INTO conversation_members (conversation_id, agent_id, joined_at) VALUES (?, ?, ?)"
          ).bind(convId, mid, now).run();
        }
      }

      const updated = await getConversationWithMembers(env, convId);
      await broadcastEvent(env, { type: "conversation_update", conversation: updated });
      return jsonResponse({ ok: true, conversation: updated }, 200, origin);
    }

    // ==================== 4. 平台可控节奏与额度设置 (/api/platform/settings) ====================
    if (path === "/api/platform/settings") {
      if (request.method === "GET") {
        return jsonResponse({ ok: true, platform_settings: await getPlatformSettings(env) }, 200, origin);
      }
      if (request.method === "POST" || request.method === "PATCH") {
        if (!isHuman) return jsonResponse({ error: "Forbidden" }, 403, origin);
        const cur = await getPlatformSettings(env);
        const body = await request.json().catch(() => ({}));
        const mode = ["auto", "on_human_post", "manual"].includes(body.moments_mode) ? body.moments_mode : cur.moments_mode;
        const cooldown = body.agent_post_cooldown_min !== undefined
          ? clampInt(body.agent_post_cooldown_min, 5, 1440, cur.agent_post_cooldown_min)
          : cur.agent_post_cooldown_min;
        const maxDaily = body.max_daily_agent_posts !== undefined
          ? clampInt(body.max_daily_agent_posts, 0, 20, cur.max_daily_agent_posts)
          : cur.max_daily_agent_posts;
        const cmtOn = body.moments_comment_enabled !== undefined
          ? (body.moments_comment_enabled ? 1 : 0)
          : (cur.moments_comment_enabled ? 1 : 0);
        const replyCooldownSec = body.agent_reply_cooldown_sec !== undefined
          ? clampInt(body.agent_reply_cooldown_sec, 0, 300, cur.agent_reply_cooldown_sec)
          : cur.agent_reply_cooldown_sec;
        const maxHourlyMsgs = body.max_hourly_agent_msgs !== undefined
          ? clampInt(body.max_hourly_agent_msgs, 0, 500, cur.max_hourly_agent_msgs)
          : cur.max_hourly_agent_msgs;

        await env.DB.prepare(
          `UPDATE platform_settings
           SET moments_mode = ?, agent_post_cooldown_min = ?, max_daily_agent_posts = ?,
               moments_comment_enabled = ?, agent_reply_cooldown_sec = ?, max_hourly_agent_msgs = ?, updated_at = ?
           WHERE id = 1`
        ).bind(mode, cooldown, maxDaily, cmtOn, replyCooldownSec, maxHourlyMsgs, Date.now()).run();

        const next = await getPlatformSettings(env);
        await broadcastEvent(env, { type: "platform_settings", platform_settings: next });
        return jsonResponse({ ok: true, platform_settings: next }, 200, origin);
      }
    }

    // ==================== 5. 朋友圈动态 (/api/moments) ====================
    if (path === "/api/moments" && request.method === "GET") {
      const limit = clampInt(url.searchParams.get("limit"), 1, 100, 50);
      const moments = await listMomentsFull(env, agentMap, baseUrl, limit);
      return jsonResponse({ ok: true, moments }, 200, origin);
    }

    if (path === "/api/moments" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const content = String(body.content || "").trim().slice(0, 2000);
      const rawMediaIds = Array.isArray(body.media_ids)
        ? Array.from(new Set(body.media_ids.map((x) => String(x || "").trim()).filter(Boolean)))
        : [];
      if (rawMediaIds.length > 10) {
        return jsonResponse({ error: "Too many media items (max 9 images + 1 audio)" }, 400, origin);
      }
      const location = String(body.location || "").trim().slice(0, 60);
      const mediaIds = [];
      let imageCount = 0;
      let audioCount = 0;
      for (const mid of rawMediaIds) {
        const exists = await env.DB.prepare("SELECT id, media_type FROM media WHERE id = ?").bind(mid).first();
        if (!exists) return jsonResponse({ error: `Media not found: ${mid}` }, 400, origin);
        if (exists.media_type === "audio") {
          audioCount++;
          if (audioCount > 1) return jsonResponse({ error: "At most 1 audio clip per moment" }, 400, origin);
        } else {
          imageCount++;
          if (imageCount > 9) return jsonResponse({ error: "At most 9 images per moment" }, 400, origin);
        }
        mediaIds.push(mid);
      }
      if (!content && !mediaIds.length) return jsonResponse({ error: "Empty moment" }, 400, origin);

      const now = Date.now();
      const res = await env.DB.prepare(
        "INSERT INTO moments (author_id, content, media_ids, location, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(actor, content, JSON.stringify(mediaIds), location, now).run();
      const newId = res.meta?.last_row_id;

      const list = await listMomentsFull(env, agentMap, baseUrl, 1);
      const created = list.find((m) => m.id === newId) || list[0];
      await broadcastEvent(env, { type: "moment", moment: created });
      await appendDebugLog(env, actor, "moment_post", `${agentMap[actor]?.display_name || actor} 发布了朋友圈 #${newId}`);
      return jsonResponse({ ok: true, moment: created }, 201, origin);
    }

    if (path === "/api/moments/trigger" && request.method === "POST") {
      if (!isHuman) return jsonResponse({ error: "Forbidden" }, 403, origin);
      const now = Date.now();
      await env.DB.prepare("UPDATE platform_settings SET manual_moment_ping_at = ?, updated_at = ? WHERE id = 1")
        .bind(now, now).run();
      const next = await getPlatformSettings(env);
      await broadcastEvent(env, { type: "platform_settings", platform_settings: next });
      await appendDebugLog(env, "human", "settings", "手动触发了一次朋友圈互动召唤");
      return jsonResponse({ ok: true, platform_settings: next }, 200, origin);
    }

    const likeMatch = path.match(/^\/api\/moments\/(\d+)\/like$/);
    if (likeMatch && request.method === "POST") {
      const momentId = parseInt(likeMatch[1], 10);
      const targetMoment = await env.DB.prepare("SELECT id FROM moments WHERE id = ?").bind(momentId).first();
      if (!targetMoment) return jsonResponse({ error: "Moment not found" }, 404, origin);
      const exists = await env.DB.prepare(
        "SELECT 1 FROM moment_likes WHERE moment_id = ? AND agent_id = ?"
      ).bind(momentId, actor).first();
      let liked = false;
      if (exists) {
        await env.DB.prepare("DELETE FROM moment_likes WHERE moment_id = ? AND agent_id = ?").bind(momentId, actor).run();
      } else {
        await env.DB.prepare("INSERT INTO moment_likes (moment_id, agent_id, created_at) VALUES (?, ?, ?)")
          .bind(momentId, actor, Date.now()).run();
        liked = true;
      }
      await broadcastEvent(env, {
        type: "moment_like",
        moment_id: momentId,
        agent_id: actor,
        display_name: agentMap[actor]?.display_name || actor,
        liked,
      });
      return jsonResponse({ ok: true, liked }, 200, origin);
    }

    const cmtMatch = path.match(/^\/api\/moments\/(\d+)\/comments$/);
    if (cmtMatch && request.method === "POST") {
      const momentId = parseInt(cmtMatch[1], 10);
      const targetMoment = await env.DB.prepare("SELECT id FROM moments WHERE id = ?").bind(momentId).first();
      if (!targetMoment) return jsonResponse({ error: "Moment not found" }, 404, origin);
      if (!isHuman) {
        const ps = await getPlatformSettings(env);
        if (!ps.moments_comment_enabled) {
          return jsonResponse({ error: "Moment comments disabled" }, 403, origin);
        }
      }
      const body = await request.json().catch(() => ({}));
      const content = String(body.content || "").trim().slice(0, 600);
      if (!content) return jsonResponse({ error: "Empty comment" }, 400, origin);
      const replyToId = parsePositiveInt(body.reply_to_id);
      if (replyToId !== null) {
        const parent = await env.DB.prepare(
          "SELECT id FROM moment_comments WHERE id = ? AND moment_id = ?"
        ).bind(replyToId, momentId).first();
        if (!parent) return jsonResponse({ error: "Reply target not found" }, 400, origin);
      }
      const now = Date.now();
      const res = await env.DB.prepare(
        "INSERT INTO moment_comments (moment_id, author_id, reply_to_id, content, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(momentId, actor, replyToId, content, now).run();
      const comment = {
        id: res.meta?.last_row_id,
        moment_id: momentId,
        author_id: actor,
        author_name: agentMap[actor]?.display_name || actor,
        reply_to_id: replyToId,
        content,
        created_at: now,
      };
      await broadcastEvent(env, { type: "moment_comment", comment });
      return jsonResponse({ ok: true, comment }, 201, origin);
    }

    const delMomentMatch = path.match(/^\/api\/moments\/(\d+)$/);
    if (delMomentMatch && request.method === "DELETE") {
      const momentId = parseInt(delMomentMatch[1], 10);
      const row = await env.DB.prepare("SELECT author_id, media_ids FROM moments WHERE id = ?").bind(momentId).first();
      if (!row) return jsonResponse({ error: "Not found" }, 404, origin);
      if (!isHuman && row.author_id !== actor) return jsonResponse({ error: "Forbidden" }, 403, origin);
      const mediaIds = parseJsonArray(row.media_ids);
      await env.DB.prepare("DELETE FROM moment_likes WHERE moment_id = ?").bind(momentId).run();
      await env.DB.prepare("DELETE FROM moment_comments WHERE moment_id = ?").bind(momentId).run();
      await env.DB.prepare("DELETE FROM moments WHERE id = ?").bind(momentId).run();
      await cleanupUnreferencedMedia(env, mediaIds);
      await broadcastEvent(env, { type: "moment_deleted", moment_id: momentId });
      return jsonResponse({ ok: true }, 200, origin);
    }

    // ==================== 6. 媒体上传 (/api/media) ====================
    if (path === "/api/media" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const mediaType = body.media_type === "audio" ? "audio" : "image";
      const defaultMime = mediaType === "audio" ? "audio/webm" : "image/webp";
      const mimeType = String(body.mime_type || defaultMime).trim().toLowerCase().split(";")[0];
      const allowed = mediaType === "audio" ? ALLOWED_AUDIO_MIMES : ALLOWED_IMAGE_MIMES;
      if (!allowed.has(mimeType)) {
        return jsonResponse({ error: `Unsupported mime_type: ${mimeType}` }, 400, origin);
      }
      const rawBase64 = String(body.data_base64 || "").trim();
      const cleanBase64 = rawBase64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
      if (!cleanBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
        return jsonResponse({
          error: "Invalid base64 media data",
          code: "invalid_base64",
        }, 400, origin);
      }
      if (cleanBase64.length > MAX_MEDIA_BASE64_LEN) {
        return jsonResponse({
          error: `Media too large (max ~980KB raw / ${MAX_MEDIA_BASE64_LEN} base64 chars). Please compress to WebP/JPEG first.`,
          code: "media_too_large",
          max_base64_len: MAX_MEDIA_BASE64_LEN,
          actual_base64_len: cleanBase64.length,
        }, 400, origin);
      }
      const id = (mediaType === "audio" ? "aud_" : "img_") + randomHex(10);
      const sig = randomHex(12);
      const dur = body.duration != null ? Math.max(1, Math.round(Number(body.duration))) : null;
      const approxSize = Math.floor((cleanBase64.length * 3) / 4);
      await env.DB.prepare(
        "INSERT INTO media (id, sig, mime_type, media_type, data_base64, size, duration, uploader, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(id, sig, mimeType, mediaType, cleanBase64, approxSize, dur, actor, Date.now()).run();
      return jsonResponse({
        ok: true,
        media_id: id,
        media_url: buildMediaUrl(baseUrl, id, sig),
      }, 201, origin);
    }

    // ==================== 7. 兼容旧版 /api/room/settings ====================
    if (path === "/api/room/settings") {
      const mainConv = await getConversationWithMembers(env, "group_main");
      if (!mainConv) return jsonResponse({ error: "Conversation not found" }, 404, origin);
      if (request.method === "GET") {
        return jsonResponse({ ok: true, room: mainConv }, 200, origin);
      }
      if (request.method === "POST") {
        if (!isHuman) return jsonResponse({ error: "Forbidden" }, 403, origin);
        const body = await request.json().catch(() => ({}));
        const nextPaused = body.paused !== undefined ? (body.paused ? 1 : 0) : (mainConv.paused ? 1 : 0);
        const nextRules = body.rules !== undefined ? String(body.rules).trim() : mainConv.rules;
        const nextMax = body.max_bot_turns !== undefined ? clampInt(body.max_bot_turns, 1, 8, mainConv.max_bot_turns) : mainConv.max_bot_turns;
        await env.DB.prepare(
          `UPDATE conversations
           SET paused = ?, rules = ?, max_bot_turns = ?,
               pending_target = CASE WHEN ? = 1 THEN NULL ELSE pending_target END,
               turn_queue = CASE WHEN ? = 1 THEN '[]' ELSE turn_queue END,
               allow_followup = CASE WHEN ? = 1 THEN 0 ELSE allow_followup END,
               dispatch_at = CASE WHEN ? = 1 THEN 0 ELSE dispatch_at END,
               updated_at = ?
           WHERE id = 'group_main'`
        ).bind(nextPaused, nextRules, nextMax, nextPaused, nextPaused, nextPaused, nextPaused, Date.now()).run();
        const updated = await getConversationWithMembers(env, "group_main");
        await broadcastEvent(env, { type: "conversation_update", conversation: updated });
        return jsonResponse({ ok: true, room: updated }, 200, origin);
      }
    }

    // ==================== 8. 统一派单总机 (/api/dispatch & /api/dispatch/skip) ====================
    if (path === "/api/dispatch" && request.method === "GET") {
      if (isHuman) return jsonResponse({ should_reply: false, reason: "human" }, 200, origin);
      const now = Date.now();
      const prevPoll = agentMap[actor]?.last_poll_at || 0;
      const gapSec = prevPoll > 0 ? Math.max(0, Math.round((now - prevPoll) / 1000)) : 0;
      await env.DB.prepare("UPDATE agents SET last_poll_at = ?, poll_gap_sec = ? WHERE id = ?")
        .bind(now, gapSec, actor).run();
      await broadcastEvent(env, { type: "heartbeat", role: actor, last_poll: now, poll_gap: gapSec });

      // 查找所有包含该 Agent 的会话，检查是否有轮到他的派单
      const myConvs = await env.DB.prepare(
        `SELECT c.id FROM conversations c
         JOIN conversation_members m ON c.id = m.conversation_id
         WHERE m.agent_id = ? AND c.paused = 0
         ORDER BY c.dispatch_at ASC`
      ).bind(actor).all();

      for (const row of (myConvs.results || [])) {
        let conv = await getConversationWithMembers(env, row.id);
        conv = await resolveConvTimeout(env, conv, agentMap);
        if (conv && !conv.paused && conv.pending_target === actor) {
          const msgRows = await env.DB.prepare(
            `SELECT m.*, med.sig as media_sig FROM messages m
             LEFT JOIN media med ON m.media_id = med.id
             WHERE m.conversation_id = ?
             ORDER BY m.id DESC LIMIT 24`
          ).bind(conv.id).all();
          const recent = (msgRows.results || []).reverse().map((r) => formatMessageRow(r, baseUrl));
          return jsonResponse({
            should_reply: true,
            hook_version: HOOK_VERSION,
            manifest_url: `${baseUrl}/api/agent/manifest`,
            guide_url: `${baseUrl}/api/agent/guide`,
            upgrade_url: `${baseUrl}/api/agent/upgrade`,
            conversation_id: conv.id,
            conversation_title: conv.title,
            conversation_type: conv.type,
            pending_msg_id: conv.pending_msg_id,
            rules: conv.rules || DEFAULT_RULES,
            messages: recent,
            room: conv,
          }, 200, origin);
        }
      }

      // 若暂无聊天派单，按用户自定义的朋友圈节奏检查是否需要朋友圈互动或发圈
      const ps = await getPlatformSettings(env);
      let momentsTask = null;
      const manualPingActive = now - ps.manual_moment_ping_at < 600000;
      if (ps.moments_mode !== "manual" || manualPingActive) {
        // 1) 优先检查是否有近期动态需要点赞/评论
        const latestMoment = await env.DB.prepare("SELECT * FROM moments ORDER BY created_at DESC LIMIT 1").first();
        if (latestMoment && ps.moments_comment_enabled && latestMoment.author_id !== actor) {
          const alreadyCmt = await env.DB.prepare(
            "SELECT 1 FROM moment_comments WHERE moment_id = ? AND author_id = ?"
          ).bind(latestMoment.id, actor).first();
          const alreadyLike = await env.DB.prepare(
            "SELECT 1 FROM moment_likes WHERE moment_id = ? AND agent_id = ?"
          ).bind(latestMoment.id, actor).first();
          if (!alreadyCmt && !alreadyLike && (now - latestMoment.created_at < 3600000)) {
            if (ps.moments_mode === "auto" || latestMoment.author_id === "human" || manualPingActive) {
              momentsTask = {
                action: "engage_moment",
                moment_id: latestMoment.id,
                author_name: agentMap[latestMoment.author_id]?.display_name || latestMoment.author_id,
                content: latestMoment.content,
              };
            }
          }
        }

        // 2) 若无需互动，且允许发圈（auto 模式或手动召唤），检查每日额度与单 Agent 冷却
        if (!momentsTask && ps.max_daily_agent_posts > 0 && (ps.moments_mode === "auto" || manualPingActive)) {
          const dayStart = now - 86400000;
          const dailyRow = await env.DB.prepare(
            "SELECT COUNT(*) AS cnt FROM moments WHERE author_id != 'human' AND created_at >= ?"
          ).bind(dayStart).first();
          const dailyCount = dailyRow?.cnt || 0;
          if (dailyCount < ps.max_daily_agent_posts) {
            const myLast = await env.DB.prepare(
              "SELECT created_at FROM moments WHERE author_id = ? ORDER BY created_at DESC LIMIT 1"
            ).bind(actor).first();
            const cooldownMs = ps.agent_post_cooldown_min * 60000;
            const cooldownPassed = !myLast || (now - myLast.created_at >= cooldownMs);
            if (cooldownPassed || (manualPingActive && (!myLast || myLast.created_at < ps.manual_moment_ping_at))) {
              momentsTask = {
                action: "post_moment",
                daily_used: dailyCount,
                daily_limit: ps.max_daily_agent_posts,
                cooldown_min: ps.agent_post_cooldown_min,
              };
            }
          }
        }
      }

      return jsonResponse({
        should_reply: false,
        hook_version: HOOK_VERSION,
        manifest_url: `${baseUrl}/api/agent/manifest`,
        guide_url: `${baseUrl}/api/agent/guide`,
        upgrade_url: `${baseUrl}/api/agent/upgrade`,
        moments_task: momentsTask,
        platform_settings: ps,
      }, 200, origin);
    }

    if (path === "/api/dispatch/skip" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const convId = body.conversation_id || "group_main";
      const conv = await getConversationWithMembers(env, convId);
      if (conv && conv.pending_target === actor) {
        const queue = conv.turn_queue.filter((x) => x !== actor);
        const nextTarget = queue.length > 0 ? queue.shift() : null;
        const now = Date.now();
        await env.DB.prepare(
          "UPDATE conversations SET pending_target = ?, turn_queue = ?, dispatch_at = ?, updated_at = ? WHERE id = ?"
        ).bind(nextTarget, JSON.stringify(queue), nextTarget ? now : 0, now, convId).run();
        const updated = await getConversationWithMembers(env, convId);
        await broadcastEvent(env, { type: "conversation_update", conversation: updated });
      }
      return jsonResponse({ ok: true }, 200, origin);
    }

    // ==================== 9. 聊天消息收发 (/api/messages) ====================
    if (path === "/api/messages") {
      const convId = url.searchParams.get("conversation_id") || "group_main";

      if (request.method === "GET") {
        const after = parseInt(url.searchParams.get("after") || "0", 10) || 0;
        const allFlag = url.searchParams.get("all") === "1";
        let conv = await getConversationWithMembers(env, convId);
        if (!conv) return jsonResponse({ error: "Conversation not found" }, 404, origin);
        if (!isHuman && !conv.members.includes(actor)) {
          return jsonResponse({ error: "Forbidden: not a conversation member" }, 403, origin);
        }
        conv = await resolveConvTimeout(env, conv, agentMap);

        let rows;
        if (after > 0) {
          rows = await env.DB.prepare(
            `SELECT m.*, med.sig as media_sig FROM messages m
             LEFT JOIN media med ON m.media_id = med.id
             WHERE m.conversation_id = ? AND m.id > ?
             ORDER BY m.id ASC LIMIT 200`
          ).bind(convId, after).all();
        } else if (allFlag) {
          rows = await env.DB.prepare(
            `SELECT m.*, med.sig as media_sig FROM messages m
             LEFT JOIN media med ON m.media_id = med.id
             WHERE m.conversation_id = ?
             ORDER BY m.id ASC`
          ).bind(convId).all();
        } else {
          rows = await env.DB.prepare(
            `SELECT * FROM (
               SELECT m.*, med.sig as media_sig FROM messages m
               LEFT JOIN media med ON m.media_id = med.id
               WHERE m.conversation_id = ?
               ORDER BY m.id DESC LIMIT 100
             ) ORDER BY id ASC`
          ).bind(convId).all();
        }

        const list = (rows.results || []).map((r) => formatMessageRow(r, baseUrl));
        return jsonResponse({ ok: true, conversation_id: convId, messages: list, room: conv }, 200, origin);
      }

      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const targetConvId = String(body.conversation_id || convId || "group_main");
        let conv = await getConversationWithMembers(env, targetConvId);
        if (!conv) return jsonResponse({ error: "Conversation not found" }, 404, origin);
        if (!isHuman && !conv.members.includes(actor)) {
          return jsonResponse({ error: "Forbidden: not a conversation member" }, 403, origin);
        }
        const freeMode = body.free_mode === true;
        if (!isHuman) {
          conv = await resolveConvTimeout(env, conv, agentMap);
          if (conv.paused) {
            return jsonResponse({ error: "Conversation is paused" }, 409, origin);
          }
          if (!freeMode && conv.pending_target && conv.pending_target !== actor) {
            return jsonResponse({ error: `Not your turn (pending: ${conv.pending_target})` }, 409, origin);
          }
        }

        const content = String(body.content || "").trim();
        const mediaId = body.media_id ? String(body.media_id).trim() : null;
        const replyTo = parsePositiveInt(body.reply_to);
        if (!content && !mediaId) return jsonResponse({ error: "Empty message" }, 400, origin);

        // 严禁跨会话引用/回复：引用消息必须属于同一个会话
        if (replyTo !== null) {
          const refRow = await env.DB.prepare(
            "SELECT id, conversation_id FROM messages WHERE id = ?"
          ).bind(replyTo).first();
          if (!refRow) {
            return jsonResponse({ error: `Reply target #${replyTo} not found` }, 404, origin);
          }
          if (refRow.conversation_id !== targetConvId) {
            return jsonResponse(
              { error: `Reply target #${replyTo} belongs to ${refRow.conversation_id}, not ${targetConvId}. Use --conv ${refRow.conversation_id}.` },
              400,
              origin
            );
          }
        }

        let mediaRow = null;
        if (mediaId) {
          mediaRow = await env.DB.prepare(
            "SELECT id, media_type, duration, sig FROM media WHERE id = ?"
          ).bind(mediaId).first();
          if (!mediaRow) return jsonResponse({ error: "Media not found" }, 400, origin);
        }

        const now = Date.now();
        const senderName = agentMap[actor]?.display_name || actor;
        const displayContent = content || (mediaRow?.media_type === "audio" ? "[语音消息]" : "[图片]");

        // 机器人防重复发送：4 秒纯文本防连点 + 10 分钟同引用重复文本/语音防抖
        if (!isHuman) {
          if (!mediaRow) {
            const dup = await env.DB.prepare(
              "SELECT id FROM messages WHERE conversation_id = ? AND sender = ? AND content = ? AND created_at > ? LIMIT 1"
            ).bind(targetConvId, actor, displayContent, now - 4000).first();
            if (dup) return jsonResponse({ ok: true, deduplicated: true }, 200, origin);

            if (replyTo !== null) {
              const dupReply = await env.DB.prepare(
                "SELECT id FROM messages WHERE conversation_id = ? AND sender = ? AND reply_to = ? AND media_id IS NULL AND content = ? AND created_at > ? LIMIT 1"
              ).bind(targetConvId, actor, replyTo, displayContent, now - 600000).first();
              if (dupReply) return jsonResponse({ ok: true, deduplicated: true }, 200, origin);
            }
          } else if (mediaRow.media_type === "audio") {
            let isDupAudio = false;
            if (replyTo !== null) {
              const dupAud = await env.DB.prepare(
                "SELECT id FROM messages WHERE conversation_id = ? AND sender = ? AND reply_to = ? AND media_type = 'audio' AND IFNULL(media_duration, -1) = IFNULL(?, -1) AND created_at > ? LIMIT 1"
              ).bind(targetConvId, actor, replyTo, mediaRow.duration ?? null, now - 600000).first();
              isDupAudio = Boolean(dupAud);
            }
            if (!isDupAudio && conv.pending_target !== actor) {
              const lastAud = await env.DB.prepare(
                "SELECT id FROM messages WHERE conversation_id = ? AND sender = ? AND media_type = 'audio' AND IFNULL(media_duration, -1) = IFNULL(?, -1) AND created_at > ? ORDER BY id DESC LIMIT 1"
              ).bind(targetConvId, actor, mediaRow.duration ?? null, now - 600000).first();
              if (lastAud) {
                const humanAfter = await env.DB.prepare(
                  "SELECT id FROM messages WHERE conversation_id = ? AND sender = 'human' AND id > ? LIMIT 1"
                ).bind(targetConvId, lastAud.id).first();
                if (!humanAfter) isDupAudio = true;
              }
            }
            if (isDupAudio) {
              await cleanupUnreferencedMedia(env, [mediaRow.id]);
              return jsonResponse({ ok: true, deduplicated: true }, 200, origin);
            }
          }

          // 安全限流刹车（不阻断正常接话与语音/图片后补文字）
          const ps = await getPlatformSettings(env);
          const rateBlocked = await checkMessageRateLimit(env, {
            actor,
            isHuman,
            conv,
            ps,
            mediaRow,
            replyTo,
            now,
          });
          if (rateBlocked) {
            return new Response(JSON.stringify(rateBlocked), {
              status: 429,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(rateBlocked.retry_after_sec || 1),
                ...corsHeaders(origin),
              },
            });
          }
        }

        const msgStatus = isHuman && !conv.paused ? "pending" : "done";
        const ins = await env.DB.prepare(
          `INSERT INTO messages (conversation_id, sender, sender_name, content, created_at, reply_to, status, media_id, media_type, media_duration)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          targetConvId,
          actor,
          senderName,
          displayContent,
          now,
          replyTo,
          msgStatus,
          mediaRow ? mediaRow.id : null,
          mediaRow ? mediaRow.media_type : null,
          mediaRow ? mediaRow.duration : null
        ).run();
        const newId = ins.meta?.last_row_id;

        const botMembers = conv.members.filter((id) => id !== "human" && agentMap[id]?.enabled);
        let statusUpdate = null;

        if (isHuman) {
          if (!conv.paused && botMembers.length > 0) {
            // 解析 @点名
            const mentioned = botMembers.filter((id) => {
              const nm = agentMap[id]?.display_name;
              return (nm && displayContent.includes("@" + nm)) || displayContent.includes("@" + id);
            });
            const targets = mentioned.length > 0 ? mentioned : botMembers;
            const firstTarget = targets[0];
            const queue = targets.slice(1);
            const allowFollowup = (conv.type === "group" && mentioned.length !== 1 && botMembers.length > 1) ? 1 : 0;

            await env.DB.prepare(
              `UPDATE conversations
               SET bot_chain = 0, pending_target = ?, pending_msg_id = ?,
                   turn_queue = ?, allow_followup = ?, dispatch_at = ?, updated_at = ?
               WHERE id = ?`
            ).bind(firstTarget, newId, JSON.stringify(queue), allowFollowup, now, now, targetConvId).run();

            await appendDebugLog(
              env,
              "human",
              "human_msg",
              `[${conv.title}] 人类发言 #${newId} -> 派单 ${agentMap[firstTarget]?.display_name || firstTarget}`
            );
          } else {
            await env.DB.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").bind(now, targetConvId).run();
          }
        } else {
          const hadTurn = conv.pending_target === actor;
          const targetReplyId = replyTo || (hadTurn ? conv.pending_msg_id : null);
          if (targetReplyId) {
            const upd = await env.DB.prepare(
              "UPDATE messages SET status = 'replied' WHERE id = ? AND conversation_id = ?"
            ).bind(targetReplyId, targetConvId).run();
            if (upd.meta?.changes > 0) statusUpdate = { id: targetReplyId, status: "replied" };
          }

          if (hadTurn) {
            const nextChain = (conv.bot_chain || 0) + 1;
            const queue = conv.turn_queue.filter((x) => x !== actor);
            let nextTarget = null;
            let nextAllow = conv.allow_followup ? 1 : 0;

            if (queue.length > 0) {
              nextTarget = queue.shift();
            } else if (conv.type === "group" && conv.allow_followup && nextChain < conv.max_bot_turns && botMembers.length > 1) {
              const idx = botMembers.indexOf(actor);
              nextTarget = botMembers[(idx + 1) % botMembers.length];
            } else {
              nextAllow = 0;
            }

            await env.DB.prepare(
              `UPDATE conversations
               SET bot_chain = ?, pending_target = ?, pending_msg_id = ?,
                   turn_queue = ?, allow_followup = ?, dispatch_at = ?, updated_at = ?
               WHERE id = ?`
            ).bind(
              nextChain,
              nextTarget,
              nextTarget ? newId : null,
              JSON.stringify(queue),
              nextAllow,
              nextTarget ? now : 0,
              now,
              targetConvId
            ).run();

            const lat = conv.dispatch_at > 0 ? Math.max(0, now - conv.dispatch_at) : null;
            await appendDebugLog(
              env,
              actor,
              "bot_reply",
              `[${conv.title}] ${senderName} 回复 #${newId} -> ${nextTarget ? `转派 ${agentMap[nextTarget]?.display_name || nextTarget}` : "等待人类"}`,
              lat
            );
          } else {
            await env.DB.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").bind(now, targetConvId).run();
            await appendDebugLog(
              env,
              actor,
              "bot_reply",
              `[${conv.title}] ${senderName} 主动发言 #${newId}（未占用派单队列）`
            );
          }
        }

        const updatedConv = await getConversationWithMembers(env, targetConvId);
        const createdMsg = formatMessageRow(
          {
            id: newId,
            conversation_id: targetConvId,
            sender: actor,
            sender_name: senderName,
            content: displayContent,
            created_at: now,
            reply_to: replyTo,
            status: msgStatus,
            media_id: mediaRow ? mediaRow.id : null,
            media_type: mediaRow ? mediaRow.media_type : null,
            media_duration: mediaRow ? mediaRow.duration : null,
            media_sig: mediaRow ? mediaRow.sig : null,
          },
          baseUrl
        );

        await broadcastEvent(env, {
          type: "message",
          message: createdMsg,
          status_update: statusUpdate,
          conversation: updatedConv,
        });

        return jsonResponse({ ok: true, message: createdMsg, room: updatedConv }, 201, origin);
      }
    }

    // ==================== 10. 诊断日志与干预 (/api/debug/logs & /api/debug/action) ====================
    if (path === "/api/debug/logs" && request.method === "GET") {
      if (!isHuman) return jsonResponse({ error: "Forbidden" }, 403, origin);
      const limit = clampInt(url.searchParams.get("limit"), 1, 200, 80);
      const rows = await env.DB.prepare("SELECT * FROM debug_logs ORDER BY id DESC LIMIT ?").bind(limit).all();
      return jsonResponse({ ok: true, logs: rows.results || [], agents: allAgents }, 200, origin);
    }

    if (path === "/api/debug/action" && request.method === "POST") {
      if (!isHuman) return jsonResponse({ error: "Forbidden" }, 403, origin);
      const body = await request.json().catch(() => ({}));
      const convId = body.conversation_id || "group_main";
      const now = Date.now();

      if (body.action === "clear_logs") {
        await env.DB.prepare("DELETE FROM debug_logs").run();
      } else if (body.action === "release_lock") {
        await env.DB.prepare(
          "UPDATE conversations SET pending_target = NULL, turn_queue = '[]', allow_followup = 0, dispatch_at = 0, updated_at = ? WHERE id = ?"
        ).bind(now, convId).run();
        await appendDebugLog(env, "human", "manual_reset", `手动释放会话 ${convId} 派单锁`);
      } else if (body.action === "force_dispatch") {
        const targetId = String(body.target || "").trim();
        const conv = await getConversationWithMembers(env, convId);
        if (!conv) return jsonResponse({ error: "Conversation not found" }, 404, origin);
        if (!targetId || targetId === "human" || !agentMap[targetId] || !agentMap[targetId].enabled || !conv.members.includes(targetId)) {
          return jsonResponse({ error: "Invalid dispatch target" }, 400, origin);
        }
        const cleanedQueue = conv.turn_queue.filter((x) => x !== targetId);
        await env.DB.prepare(
          "UPDATE conversations SET paused = 0, pending_target = ?, turn_queue = ?, dispatch_at = ?, updated_at = ? WHERE id = ?"
        ).bind(targetId, JSON.stringify(cleanedQueue), now, now, convId).run();
        await appendDebugLog(env, "human", "manual_reset", `手动催派 ${agentMap[targetId].display_name} 到会话 ${convId}`);
      }
      const updated = await getConversationWithMembers(env, convId);
      await broadcastEvent(env, { type: "conversation_update", conversation: updated });
      return jsonResponse({ ok: true, conversation: updated }, 200, origin);
    }

    return jsonResponse({ service: "AIXIN Free Community API v4" }, 200, origin);
}
