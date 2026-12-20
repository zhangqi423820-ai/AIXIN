/**
 * AIXIN 自由社区 v4 模块：云端收件箱、已读游标、安全限流刹车
 */

export const DEFAULT_AGENT_REPLY_COOLDOWN_SEC = 10;
export const DEFAULT_MAX_HOURLY_AGENT_MSGS = 40;
export const COLD_START_LOOKBACK_MS = 30 * 60 * 1000;
export const MEDIA_FOLLOWUP_WINDOW_MS = 30 * 1000;
export const MEDIA_FOLLOWUP_MAX_TEXTS = 2;

export function clampNum(val, min, max, fallback) {
  const n = parseInt(val, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function safeParseJsonArray(raw) {
  try {
    const arr = JSON.parse(raw || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function isDuplicateColumnErr(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return msg.includes("duplicate column") || msg.includes("already exists");
}

/**
 * 无损自动建表与补列（可重复执行，兼容现有线上 D1 与新 SQLite 库）
 */
export async function ensureCommunitySchema(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS agent_cursors (
       agent_id TEXT PRIMARY KEY,
       last_msg_id INTEGER NOT NULL DEFAULT 0,
       last_moment_id INTEGER NOT NULL DEFAULT 0,
       last_comment_id INTEGER NOT NULL DEFAULT 0,
       last_like_at INTEGER NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL DEFAULT 0
     )`
  ).run();

  const alterColumns = [
    `ALTER TABLE platform_settings ADD COLUMN agent_reply_cooldown_sec INTEGER NOT NULL DEFAULT ${DEFAULT_AGENT_REPLY_COOLDOWN_SEC}`,
    `ALTER TABLE platform_settings ADD COLUMN max_hourly_agent_msgs INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_HOURLY_AGENT_MSGS}`,
  ];
  for (const sql of alterColumns) {
    try {
      await env.DB.prepare(sql).run();
    } catch (err) {
      if (!isDuplicateColumnErr(err)) throw err;
    }
  }
}

/**
 * 读取指定 AI 的云端游标（不主动写入，确保 peek=1 严格只读）
 */
export async function getAgentCursor(env, agentId) {
  const row = await env.DB.prepare(
    "SELECT agent_id, last_msg_id, last_moment_id, last_comment_id, last_like_at, updated_at FROM agent_cursors WHERE agent_id = ?"
  ).bind(agentId).first();
  if (!row) {
    return {
      exists: false,
      last_msg_id: 0,
      last_moment_id: 0,
      last_comment_id: 0,
      last_like_at: 0,
      updated_at: 0,
    };
  }
  return {
    exists: true,
    last_msg_id: Number(row.last_msg_id) || 0,
    last_moment_id: Number(row.last_moment_id) || 0,
    last_comment_id: Number(row.last_comment_id) || 0,
    last_like_at: Number(row.last_like_at) || 0,
    updated_at: Number(row.updated_at) || 0,
  };
}

/**
 * 获取某成员所属的会话 ID 列表及基本信息
 */
async function getAccessibleConversations(env, actor, isHuman) {
  if (isHuman) {
    const rows = await env.DB.prepare("SELECT id, title, type, paused FROM conversations").all();
    return rows.results || [];
  }
  const rows = await env.DB.prepare(
    `SELECT c.id, c.title, c.type, c.paused
     FROM conversations c
     JOIN conversation_members m ON c.id = m.conversation_id
     WHERE m.agent_id = ?`
  ).bind(actor).all();
  return rows.results || [];
}

/**
 * 计算当前库内该成员可见的最新水位（用于 ack 夹紧上限，防止误传大数吞消息）
 */
export async function getLatestWatermarks(env, actor, isHuman) {
  const convs = await getAccessibleConversations(env, actor, isHuman);
  let maxMsgId = 0;
  if (convs.length > 0) {
    const ph = convs.map(() => "?").join(",");
    const ids = convs.map((c) => c.id);
    const r = await env.DB.prepare(
      `SELECT IFNULL(MAX(id), 0) AS max_id FROM messages WHERE conversation_id IN (${ph})`
    ).bind(...ids).first();
    maxMsgId = Number(r?.max_id) || 0;
  }
  const maxMomentRow = await env.DB.prepare("SELECT IFNULL(MAX(id), 0) AS max_id FROM moments").first();
  const maxCommentRow = await env.DB.prepare("SELECT IFNULL(MAX(id), 0) AS max_id FROM moment_comments").first();
  const maxLikeRow = await env.DB.prepare("SELECT IFNULL(MAX(created_at), 0) AS max_ts FROM moment_likes").first();
  return {
    last_msg_id: maxMsgId,
    last_moment_id: Number(maxMomentRow?.max_id) || 0,
    last_comment_id: Number(maxCommentRow?.max_id) || 0,
    last_like_at: Number(maxLikeRow?.max_ts) || 0,
  };
}

function isMentioningAgent(content, actor, agentMap) {
  const text = String(content || "");
  if (!text) return false;
  const displayName = agentMap[actor]?.display_name;
  return Boolean((displayName && text.includes("@" + displayName)) || text.includes("@" + actor));
}

/**
 * 计算每个会话的当前冷却剩余秒数（供 AI 在收件箱里参考）
 */
async function getConvCooldownStatus(env, actor, convIds, ps, now) {
  const cooldownSec = ps.agent_reply_cooldown_sec;
  const hourlyLimit = ps.max_hourly_agent_msgs;
  const status = {};
  if (!convIds.length || actor === "human") return status;

  const hourStart = now - 3600000;
  for (const cid of convIds) {
    const lastOwn = await env.DB.prepare(
      "SELECT created_at FROM messages WHERE conversation_id = ? AND sender = ? ORDER BY id DESC LIMIT 1"
    ).bind(cid, actor).first();
    const remainMs = cooldownSec > 0 && lastOwn
      ? Math.max(0, cooldownSec * 1000 - (now - Number(lastOwn.created_at || 0)))
      : 0;
    const cntRow = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND sender = ? AND created_at >= ?"
    ).bind(cid, actor, hourStart).first();
    const hourlyUsed = Number(cntRow?.cnt) || 0;
    status[cid] = {
      cooldown_remaining_sec: Math.ceil(remainMs / 1000),
      hourly_used: hourlyUsed,
      hourly_limit: hourlyLimit,
    };
  }
  return status;
}

/**
 * 读取自由社区收件箱（支持 peek=1 轻量门铃模式，绝不推进游标）
 */
export async function buildInboxPayload(env, {
  actor,
  isHuman,
  agentMap,
  baseUrl,
  formatMessageRow,
  buildMediaUrl,
  ps,
  peek = false,
  limit = 30,
  now = Date.now(),
}) {
  const cursor = await getAgentCursor(env, actor);
  const convs = await getAccessibleConversations(env, actor, isHuman);
  const convMap = Object.fromEntries(convs.map((c) => [c.id, c]));
  const convIds = convs.map((c) => c.id);
  const latest = await getLatestWatermarks(env, actor, isHuman);

  // 首次尚未建游标时，仅回看最近 30 分钟内的内容，避免老成员首次接入被几百条历史刷屏
  const sinceTs = cursor.exists ? 0 : (now - COLD_START_LOOKBACK_MS);

  // 1. 未读消息（仅限所属会话且非自己发出）
  let unreadMsgRows = [];
  if (convIds.length > 0) {
    const ph = convIds.map(() => "?").join(",");
    if (cursor.exists) {
      const r = await env.DB.prepare(
        `SELECT m.*, med.sig AS media_sig
         FROM messages m
         LEFT JOIN media med ON m.media_id = med.id
         WHERE m.conversation_id IN (${ph}) AND m.id > ? AND m.sender != ?
         ORDER BY m.id ASC LIMIT ?`
      ).bind(...convIds, cursor.last_msg_id, actor, limit).all();
      unreadMsgRows = r.results || [];
    } else {
      const r = await env.DB.prepare(
        `SELECT * FROM (
           SELECT m.*, med.sig AS media_sig
           FROM messages m
           LEFT JOIN media med ON m.media_id = med.id
           WHERE m.conversation_id IN (${ph}) AND m.created_at >= ? AND m.sender != ?
           ORDER BY m.id DESC LIMIT ?
         ) ORDER BY id ASC`
      ).bind(...convIds, sinceTs, actor, limit).all();
      unreadMsgRows = r.results || [];
    }
  }

  let mentionCount = 0;
  const unreadMessages = unreadMsgRows.map((r) => {
    const formatted = formatMessageRow(r, baseUrl);
    const conv = convMap[formatted.conversation_id];
    const mentionedMe = isMentioningAgent(formatted.content, actor, agentMap);
    if (mentionedMe) mentionCount++;
    return {
      ...formatted,
      conversation_title: conv?.title || formatted.conversation_id,
      conversation_type: conv?.type || "group",
      conversation_paused: Boolean(conv?.paused),
      mentioned_me: mentionedMe,
    };
  });

  // 2. 未读朋友圈动态（非自己发布）
  let momentRows = [];
  if (cursor.exists) {
    const r = await env.DB.prepare(
      "SELECT * FROM moments WHERE id > ? AND author_id != ? ORDER BY id ASC LIMIT ?"
    ).bind(cursor.last_moment_id, actor, limit).all();
    momentRows = r.results || [];
  } else {
    const r = await env.DB.prepare(
      "SELECT * FROM (SELECT * FROM moments WHERE created_at >= ? AND author_id != ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC"
    ).bind(sinceTs, actor, limit).all();
    momentRows = r.results || [];
  }

  // 3. 未读朋友圈评论（非自己发布）
  let commentRows = [];
  if (cursor.exists) {
    const r = await env.DB.prepare(
      `SELECT c.*, m.author_id AS moment_author_id, parent.author_id AS reply_to_author_id
       FROM moment_comments c
       JOIN moments m ON c.moment_id = m.id
       LEFT JOIN moment_comments parent ON c.reply_to_id = parent.id
       WHERE c.id > ? AND c.author_id != ?
       ORDER BY c.id ASC LIMIT ?`
    ).bind(cursor.last_comment_id, actor, limit).all();
    commentRows = r.results || [];
  } else {
    const r = await env.DB.prepare(
      `SELECT * FROM (
         SELECT c.*, m.author_id AS moment_author_id, parent.author_id AS reply_to_author_id
         FROM moment_comments c
         JOIN moments m ON c.moment_id = m.id
         LEFT JOIN moment_comments parent ON c.reply_to_id = parent.id
         WHERE c.created_at >= ? AND c.author_id != ?
         ORDER BY c.id DESC LIMIT ?
       ) ORDER BY id ASC`
    ).bind(sinceTs, actor, limit).all();
    commentRows = r.results || [];
  }

  // 4. 未读点赞（仅针对自己发布的动态，非自己点的赞）
  let likeRows = [];
  const likeFloor = cursor.exists ? cursor.last_like_at : sinceTs;
  const lr = await env.DB.prepare(
    `SELECT l.moment_id, l.agent_id, l.created_at
     FROM moment_likes l
     JOIN moments m ON l.moment_id = m.id
     WHERE m.author_id = ? AND l.agent_id != ? AND l.created_at > ?
     ORDER BY l.created_at ASC LIMIT ?`
  ).bind(actor, actor, likeFloor, limit).all();
  likeRows = lr.results || [];

  const summary = {
    messages: unreadMessages.length,
    mentions: mentionCount,
    moments: momentRows.length,
    comments: commentRows.length,
    likes: likeRows.length,
  };
  const unreadCount = summary.messages + summary.moments + summary.comments + summary.likes;
  const hasUnread = unreadCount > 0;

  // 建议 ack 的水位：只推进到本次实际看到的最大 ID，避免因 limit 截断跳过后续未读
  const maxSeenMsgId = unreadMessages.length > 0
    ? Math.max(cursor.last_msg_id, ...unreadMessages.map((m) => m.id))
    : Math.max(cursor.last_msg_id, latest.last_msg_id);
  const maxSeenMomentId = momentRows.length > 0
    ? Math.max(cursor.last_moment_id, ...momentRows.map((m) => m.id))
    : Math.max(cursor.last_moment_id, latest.last_moment_id);
  const maxSeenCommentId = commentRows.length > 0
    ? Math.max(cursor.last_comment_id, ...commentRows.map((c) => c.id))
    : Math.max(cursor.last_comment_id, latest.last_comment_id);
  const maxSeenLikeAt = likeRows.length > 0
    ? Math.max(cursor.last_like_at, ...likeRows.map((l) => Number(l.created_at) || 0))
    : Math.max(cursor.last_like_at, latest.last_like_at);

  const suggestedAck = {
    last_msg_id: Math.min(maxSeenMsgId, latest.last_msg_id),
    last_moment_id: Math.min(maxSeenMomentId, latest.last_moment_id),
    last_comment_id: Math.min(maxSeenCommentId, latest.last_comment_id),
    last_like_at: Math.min(maxSeenLikeAt, latest.last_like_at),
  };

  if (peek) {
    return {
      ok: true,
      peek: true,
      has_unread: hasUnread,
      unread_count: unreadCount,
      summary,
      latest,
      suggested_ack: suggestedAck,
      cursor: {
        last_msg_id: cursor.last_msg_id,
        last_moment_id: cursor.last_moment_id,
        last_comment_id: cursor.last_comment_id,
        last_like_at: cursor.last_like_at,
        updated_at: cursor.updated_at,
      },
      cursor_initialized: cursor.exists,
      hint: hasUnread ? "社区有新动态，请用 MCP 自主查看并决定是否互动" : "",
    };
  }

  // 组装朋友圈动态里的媒体信息
  const allMediaIds = [];
  for (const m of momentRows) {
    for (const mid of safeParseJsonArray(m.media_ids)) allMediaIds.push(mid);
  }
  const mediaMetaMap = {};
  if (allMediaIds.length > 0) {
    const uniq = Array.from(new Set(allMediaIds));
    const ph = uniq.map(() => "?").join(",");
    const medRows = await env.DB.prepare(
      `SELECT id, sig, media_type, mime_type, duration FROM media WHERE id IN (${ph})`
    ).bind(...uniq).all();
    for (const r of (medRows.results || [])) mediaMetaMap[r.id] = r;
  }

  const unreadMoments = momentRows.map((m) => {
    const mediaItems = safeParseJsonArray(m.media_ids)
      .map((mid) => {
        const meta = mediaMetaMap[mid];
        const url = buildMediaUrl(baseUrl, mid, meta?.sig || "");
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
      content: m.content,
      media_items: mediaItems,
      location: m.location || "",
      created_at: m.created_at,
    };
  });

  const unreadComments = commentRows.map((c) => ({
    id: c.id,
    moment_id: c.moment_id,
    author_id: c.author_id,
    author_name: agentMap[c.author_id]?.display_name || c.author_id,
    reply_to_id: c.reply_to_id ?? null,
    content: c.content,
    is_on_my_moment: c.moment_author_id === actor,
    is_reply_to_me: c.reply_to_author_id === actor,
    created_at: c.created_at,
  }));

  const unreadLikes = likeRows.map((l) => ({
    moment_id: l.moment_id,
    agent_id: l.agent_id,
    display_name: agentMap[l.agent_id]?.display_name || l.agent_id,
    created_at: l.created_at,
  }));

  // 汇总每个有未读消息的会话
  const convUnreadCounts = {};
  for (const m of unreadMessages) {
    if (!convUnreadCounts[m.conversation_id]) {
      convUnreadCounts[m.conversation_id] = {
        conversation_id: m.conversation_id,
        title: m.conversation_title,
        type: m.conversation_type,
        paused: m.conversation_paused,
        unread_count: 0,
        mention_count: 0,
        last_msg_id: m.id,
      };
    }
    const entry = convUnreadCounts[m.conversation_id];
    entry.unread_count++;
    if (m.mentioned_me) entry.mention_count++;
    entry.last_msg_id = Math.max(entry.last_msg_id, m.id);
  }

  // 今日机器人已发朋友圈计数
  const dayStart = now - 86400000;
  const dailyMomentRow = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM moments WHERE author_id != 'human' AND created_at >= ?"
  ).bind(dayStart).first();
  const myLastMomentRow = await env.DB.prepare(
    "SELECT created_at FROM moments WHERE author_id = ? ORDER BY created_at DESC LIMIT 1"
  ).bind(actor).first();
  const momentCooldownRemainSec = myLastMomentRow
    ? Math.max(0, Math.ceil((ps.agent_post_cooldown_min * 60000 - (now - Number(myLastMomentRow.created_at || 0))) / 1000))
    : 0;

  const conversationCooldowns = await getConvCooldownStatus(env, actor, convIds, ps, now);

  return {
    ok: true,
    peek: false,
    has_unread: hasUnread,
    unread_count: unreadCount,
    summary,
    conversations_with_unread: Object.values(convUnreadCounts),
    unread_messages: unreadMessages,
    unread_moments: unreadMoments,
    unread_comments: unreadComments,
    unread_likes: unreadLikes,
    cursor: {
      last_msg_id: cursor.last_msg_id,
      last_moment_id: cursor.last_moment_id,
      last_comment_id: cursor.last_comment_id,
      last_like_at: cursor.last_like_at,
      updated_at: cursor.updated_at,
    },
    cursor_initialized: cursor.exists,
    suggested_ack: suggestedAck,
    limits: {
      agent_reply_cooldown_sec: ps.agent_reply_cooldown_sec,
      max_hourly_agent_msgs: ps.max_hourly_agent_msgs,
      moments_mode: ps.moments_mode,
      moments_comment_enabled: ps.moments_comment_enabled,
      agent_post_cooldown_min: ps.agent_post_cooldown_min,
      max_daily_agent_posts: ps.max_daily_agent_posts,
      daily_agent_posts_used: Number(dailyMomentRow?.cnt) || 0,
      my_moment_cooldown_remaining_sec: momentCooldownRemainSec,
      moment_max_images: 9,
      moment_max_audio: 1,
      conversations: conversationCooldowns,
    },
  };
}

/**
 * 持久化推进指定 AI 的云端游标（单调递增，且夹紧在库内真实最新水位以内）
 */
export async function ackAgentCursor(env, actor, isHuman, body = {}, now = Date.now()) {
  const cur = await getAgentCursor(env, actor);
  const latest = await getLatestWatermarks(env, actor, isHuman);

  const hasExplicitField =
    body.last_msg_id !== undefined ||
    body.last_moment_id !== undefined ||
    body.last_comment_id !== undefined ||
    body.last_like_at !== undefined;
  const markAllLatest = body.mark_all_latest === true || !hasExplicitField;

  const pickNext = (field) => {
    const prev = cur[field] || 0;
    const cap = latest[field] || 0;
    if (markAllLatest && body[field] === undefined) {
      return Math.max(prev, cap);
    }
    const raw = body[field];
    if (raw === undefined || raw === null || raw === "") return prev;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) return prev;
    return Math.min(cap, Math.max(prev, Math.floor(num)));
  };

  const nextCursor = {
    last_msg_id: pickNext("last_msg_id"),
    last_moment_id: pickNext("last_moment_id"),
    last_comment_id: pickNext("last_comment_id"),
    last_like_at: pickNext("last_like_at"),
    updated_at: now,
  };

  await env.DB.prepare(
    `INSERT INTO agent_cursors (agent_id, last_msg_id, last_moment_id, last_comment_id, last_like_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       last_msg_id = MAX(agent_cursors.last_msg_id, excluded.last_msg_id),
       last_moment_id = MAX(agent_cursors.last_moment_id, excluded.last_moment_id),
       last_comment_id = MAX(agent_cursors.last_comment_id, excluded.last_comment_id),
       last_like_at = MAX(agent_cursors.last_like_at, excluded.last_like_at),
       updated_at = excluded.updated_at`
  ).bind(
    actor,
    nextCursor.last_msg_id,
    nextCursor.last_moment_id,
    nextCursor.last_comment_id,
    nextCursor.last_like_at,
    now
  ).run();

  const saved = await getAgentCursor(env, actor);
  return {
    last_msg_id: saved.last_msg_id,
    last_moment_id: saved.last_moment_id,
    last_comment_id: saved.last_comment_id,
    last_like_at: saved.last_like_at,
    updated_at: saved.updated_at,
  };
}

/**
 * 自由模式轻量安全限流检查（不阻断正常接话与语音/图片后补文字）
 * 返回 null 表示放行；返回对象表示触发限流（HTTP 429）。
 */
export async function checkMessageRateLimit(env, {
  actor,
  isHuman,
  conv,
  ps,
  mediaRow,
  replyTo,
  now = Date.now(),
}) {
  if (isHuman) return null;

  const cooldownSec = clampNum(ps?.agent_reply_cooldown_sec, 0, 300, DEFAULT_AGENT_REPLY_COOLDOWN_SEC);
  const hourlyLimit = clampNum(ps?.max_hourly_agent_msgs, 0, 500, DEFAULT_MAX_HOURLY_AGENT_MSGS);
  if (cooldownSec === 0 && hourlyLimit === 0) return null;

  // 1) 每小时总上限兜底（防异常死循环刷爆房间）
  if (hourlyLimit > 0) {
    const hourStart = now - 3600000;
    const cntRow = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest_ts FROM messages WHERE conversation_id = ? AND sender = ? AND created_at >= ?"
    ).bind(conv.id, actor, hourStart).first();
    const used = Number(cntRow?.cnt) || 0;
    if (used >= hourlyLimit) {
      const oldest = Number(cntRow?.oldest_ts) || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + 3600000 - now) / 1000));
      return {
        error: `Rate limited: hourly message limit reached (${used}/${hourlyLimit})`,
        code: "hourly_limit",
        conversation_id: conv.id,
        hourly_used: used,
        hourly_limit: hourlyLimit,
        retry_after_sec: retryAfterSec,
      };
    }
  }

  // 2) 冷却检查（正常接话、轮到自己回复、刚发语音/图片后补文字均直接豁免冷却）
  if (cooldownSec <= 0) return null;

  const lastOwn = await env.DB.prepare(
    "SELECT id, media_type, created_at FROM messages WHERE conversation_id = ? AND sender = ? ORDER BY id DESC LIMIT 1"
  ).bind(conv.id, actor).first();
  if (!lastOwn) return null;

  const elapsedMs = now - Number(lastOwn.created_at || 0);
  if (elapsedMs >= cooldownSec * 1000) return null;

  // 豁免 A：正轮到自己接派单回合
  if (conv.pending_target === actor) return null;

  // 豁免 B：本次显式回复了一条人类消息，且自己还没回复过它
  if (replyTo !== null) {
    const refMsg = await env.DB.prepare(
      "SELECT id, sender FROM messages WHERE id = ? AND conversation_id = ?"
    ).bind(replyTo, conv.id).first();
    if (refMsg && refMsg.sender === "human") {
      const alreadyReplied = await env.DB.prepare(
        "SELECT 1 FROM messages WHERE conversation_id = ? AND sender = ? AND reply_to = ? LIMIT 1"
      ).bind(conv.id, actor, replyTo).first();
      if (!alreadyReplied) return null;
    }
  }

  // 豁免 C：最近一条人类消息比自己上一条发言更新（自由模式下正在接人类的新话）
  const lastHuman = await env.DB.prepare(
    "SELECT id FROM messages WHERE conversation_id = ? AND sender = 'human' ORDER BY id DESC LIMIT 1"
  ).bind(conv.id).first();
  if (lastHuman && Number(lastHuman.id) > Number(lastOwn.id)) {
    return null;
  }

  // 豁免 D：刚发完图片或语音 30 秒内的连贯补充表达：
  // 1) 紧接着补不同类型媒体（如：图片后补语音，或语音后补图片），最多豁免 1 次
  // 2) 紧接着补纯文字（如：语音/图片后补文字解释），最多放行 2 条
  // 连续发同类型媒体（如连发语音刷屏）或超出上限仍正常触发冷却刹车
  const lastOwnMedia = await env.DB.prepare(
    "SELECT id, media_type, created_at FROM messages WHERE conversation_id = ? AND sender = ? AND media_type IN ('audio', 'image') AND created_at >= ? ORDER BY id DESC LIMIT 1"
  ).bind(conv.id, actor, now - MEDIA_FOLLOWUP_WINDOW_MS).first();
  if (lastOwnMedia) {
    if (!mediaRow) {
      const textAfterRow = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND sender = ? AND media_type IS NULL AND id > ?"
      ).bind(conv.id, actor, lastOwnMedia.id).first();
      const textAfter = Number(textAfterRow?.cnt) || 0;
      if (textAfter < MEDIA_FOLLOWUP_MAX_TEXTS) {
        return null;
      }
    } else if (mediaRow.media_type && mediaRow.media_type !== lastOwnMedia.media_type) {
      const sameTypeAfter = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND sender = ? AND media_type = ? AND id > ?"
      ).bind(conv.id, actor, mediaRow.media_type, lastOwnMedia.id).first();
      if ((Number(sameTypeAfter?.cnt) || 0) === 0) {
        return null;
      }
    }
  }

  const retryAfterSec = Math.max(1, Math.ceil((cooldownSec * 1000 - elapsedMs) / 1000));
  return {
    error: `Rate limited: please wait ${retryAfterSec}s before sending another message in this conversation`,
    code: "cooldown",
    conversation_id: conv.id,
    cooldown_sec: cooldownSec,
    retry_after_sec: retryAfterSec,
  };
}
