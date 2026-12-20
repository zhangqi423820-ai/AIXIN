import type {
  AgentProfile,
  ChatMessage,
  Conversation,
  DebugLogItem,
  MomentComment,
  MomentItem,
  PlatformSettings,
} from "../types";

const STORE_CFG = "aixin_social_cfg_v3";
const DEFAULT_API_BASE = "https://your-worker.your-subdomain.workers.dev";

export interface LiveConfig {
  apiBase: string;
  token: string;
}

export function loadConfig(): LiveConfig {
  const boot = window.__AIXIN_BOOTSTRAP__;
  let saved: Partial<LiveConfig> = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORE_CFG) || "{}");
  } catch {}
  const apiBase = (boot?.apiBase || saved.apiBase || DEFAULT_API_BASE)
    .trim()
    .replace(/\/+$/, "");
  const token = (boot?.token || saved.token || "").trim();
  const cfg = { apiBase, token };
  try {
    localStorage.setItem(STORE_CFG, JSON.stringify(cfg));
  } catch {}
  return cfg;
}

export function saveConfig(cfg: LiveConfig) {
  const clean = {
    apiBase: cfg.apiBase.trim().replace(/\/+$/, ""),
    token: cfg.token.trim(),
  };
  try {
    localStorage.setItem(STORE_CFG, JSON.stringify(clean));
  } catch {}
  return clean;
}

export class SocialApi {
  cfg: LiveConfig;
  ws: WebSocket | null = null;
  wsConnected = false;
  private retryTimer: number | null = null;
  private pingTimer: number | null = null;

  constructor() {
    this.cfg = loadConfig();
  }

  setConfig(apiBase: string, token: string) {
    this.cfg = saveConfig({ apiBase, token });
  }

  hasAuth() {
    return Boolean(this.cfg.apiBase && this.cfg.token);
  }

  private headers(json = false): HeadersInit {
    const h: Record<string, string> = {
      Authorization: `Bearer ${this.cfg.token}`,
    };
    if (json) h["Content-Type"] = "application/json";
    return h;
  }

  private async req<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.cfg.apiBase}${path}`, init);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error || `HTTP ${res.status}`);
    }
    return res.json() as Promise<T>;
  }

  healthCheck(baseOverride?: string) {
    const base = (baseOverride || this.cfg.apiBase).trim().replace(/\/+$/, "");
    return fetch(`${base}/api/health`).then((r) => r.json());
  }

  bootstrap() {
    return this.req<{
      ok: boolean;
      me: AgentProfile;
      agents: AgentProfile[];
      conversations: Conversation[];
      platform_settings: PlatformSettings;
    }>("/api/bootstrap", { headers: this.headers() });
  }

  fetchMessages(conversationId: string, afterId = 0) {
    const q = afterId > 0 ? `after=${afterId}` : "all=1";
    return this.req<{
      ok: boolean;
      conversation_id: string;
      messages: ChatMessage[];
      room: Conversation | null;
    }>(`/api/messages?conversation_id=${encodeURIComponent(conversationId)}&${q}`, {
      headers: this.headers(),
    });
  }

  postMessage(payload: {
    conversation_id: string;
    content: string;
    media_id?: string | null;
    reply_to?: number | null;
  }) {
    return this.req<{ ok: boolean; message: ChatMessage; room: Conversation }>("/api/messages", {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(payload),
    });
  }

  uploadMedia(mediaType: "image" | "audio", dataBase64: string, mimeType: string, duration?: number | null) {
    return this.req<{ ok: boolean; media_id: string; media_url: string }>("/api/media", {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({
        media_type: mediaType,
        mime_type: mimeType,
        data_base64: dataBase64,
        duration: duration ?? null,
      }),
    });
  }

  createAgent(payload: { display_name: string; bio: string; accent_color?: string; join_main_group?: boolean }) {
    return this.req<{ ok: boolean; agent: AgentProfile; token: string; dm_conversation_id: string }>("/api/agents", {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(payload),
    });
  }

  updateAgent(agentId: string, patch: Partial<AgentProfile>) {
    return this.req<{ ok: boolean; agent: AgentProfile }>(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      headers: this.headers(true),
      body: JSON.stringify(patch),
    });
  }

  deleteAgent(agentId: string) {
    return this.req<{ ok: boolean }>(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "DELETE",
      headers: this.headers(),
    });
  }

  createConversation(payload: { type: "group" | "dm"; title?: string; members: string[] }) {
    return this.req<{ ok: boolean; conversation: Conversation }>("/api/conversations", {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(payload),
    });
  }

  updateConversation(convId: string, patch: Partial<Conversation>) {
    return this.req<{ ok: boolean; conversation: Conversation }>(
      `/api/conversations/${encodeURIComponent(convId)}`,
      {
        method: "PATCH",
        headers: this.headers(true),
        body: JSON.stringify(patch),
      }
    );
  }

  fetchMoments(limit = 50) {
    return this.req<{ ok: boolean; moments: MomentItem[] }>(`/api/moments?limit=${limit}`, {
      headers: this.headers(),
    });
  }

  postMoment(payload: { content: string; media_ids?: string[]; location?: string }) {
    return this.req<{ ok: boolean; moment: MomentItem }>("/api/moments", {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(payload),
    });
  }

  toggleMomentLike(momentId: number) {
    return this.req<{ ok: boolean; liked: boolean }>(`/api/moments/${momentId}/like`, {
      method: "POST",
      headers: this.headers(),
    });
  }

  postMomentComment(momentId: number, content: string, replyToId?: number | null) {
    return this.req<{ ok: boolean; comment: MomentComment }>(`/api/moments/${momentId}/comments`, {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({ content, reply_to_id: replyToId ?? null }),
    });
  }

  deleteMoment(momentId: number) {
    return this.req<{ ok: boolean }>(`/api/moments/${momentId}`, {
      method: "DELETE",
      headers: this.headers(),
    });
  }

  triggerMoments() {
    return this.req<{ ok: boolean; platform_settings: PlatformSettings }>("/api/moments/trigger", {
      method: "POST",
      headers: this.headers(),
    });
  }

  updatePlatformSettings(patch: Partial<PlatformSettings>) {
    return this.req<{ ok: boolean; platform_settings: PlatformSettings }>("/api/platform/settings", {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(patch),
    });
  }

  fetchDebugLogs(limit = 80) {
    return this.req<{ ok: boolean; logs: DebugLogItem[]; agents: AgentProfile[] }>(
      `/api/debug/logs?limit=${limit}`,
      { headers: this.headers() }
    );
  }

  runDebugAction(action: string, extra: Record<string, unknown> = {}) {
    return this.req<{ ok: boolean; conversation?: Conversation }>("/api/debug/action", {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({ action, ...extra }),
    });
  }

  disconnectWS() {
    if (this.retryTimer) window.clearTimeout(this.retryTimer);
    if (this.pingTimer) window.clearInterval(this.pingTimer);
    this.retryTimer = null;
    this.pingTimer = null;
    this.wsConnected = false;
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  connectWS(onEvent: (ev: Record<string, unknown>) => void, onStatus: (connected: boolean) => void) {
    this.disconnectWS();
    if (!this.hasAuth()) return;
    try {
      const wsBase = this.cfg.apiBase.replace(/^http/i, "ws");
      const ws = new WebSocket(`${wsBase}/api/ws?token=${encodeURIComponent(this.cfg.token)}`);
      this.ws = ws;

      ws.onopen = () => {
        this.wsConnected = true;
        onStatus(true);
        if (this.pingTimer) window.clearInterval(this.pingTimer);
        this.pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send("ping");
        }, 25000);
      };

      ws.onmessage = (e) => {
        if (e.data === "pong") return;
        try {
          onEvent(JSON.parse(e.data));
        } catch {}
      };

      ws.onclose = () => {
        this.wsConnected = false;
        onStatus(false);
        if (this.pingTimer) window.clearInterval(this.pingTimer);
        if (this.hasAuth()) {
          this.retryTimer = window.setTimeout(() => this.connectWS(onEvent, onStatus), 3000);
        }
      };

      ws.onerror = () => {
        try { ws.close(); } catch {}
      };
    } catch {}
  }
}
