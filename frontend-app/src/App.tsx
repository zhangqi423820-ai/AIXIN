import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  Compass,
  MessageCircle,
  Minus,
  Pin,
  User,
  Users,
  X,
} from "lucide-react";
import type {
  AgentProfile,
  ChatMessage,
  Conversation,
  MomentItem,
  PlatformSettings,
} from "./types";
import { SocialApi } from "./services/api";
import { installGlobalDragScroll } from "./utils/dragScroll";
import { ChatsTab } from "./components/ChatsTab";
import { ChatRoomView } from "./components/ChatRoomView";
import { ContactsTab } from "./components/ContactsTab";
import { MomentsTab } from "./components/MomentsTab";
import { MeTab } from "./components/MeTab";

type TabId = "chats" | "contacts" | "moments" | "me";

const STORE_THEME = "aixin_social_theme_v3";
const STORE_WALL = "aixin_social_wall_v3";
const STORE_SOUND = "aixin_social_sound_v3";
const STORE_LAST_CONV = "aixin_social_last_conv_v3";

const DEFAULT_ME: AgentProfile = {
  id: "human",
  role: "human",
  display_name: "我",
  avatar_url: "",
  bio: "",
  cover_url: "",
  accent_color: "#d88a9a",
  enabled: 1,
  last_poll_at: 0,
  poll_gap_sec: 0,
  created_at: 0,
};

const DEFAULT_SETTINGS: PlatformSettings = {
  moments_mode: "auto",
  agent_post_cooldown_min: 45,
  max_daily_agent_posts: 6,
  moments_comment_enabled: true,
  manual_moment_ping_at: 0,
  agent_reply_cooldown_sec: 10,
  max_hourly_agent_msgs: 40,
  updated_at: 0,
};

function playSoftChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.09);
    gain.gain.setValueAtTime(0.04, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.16);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.17);
  } catch {}
}

export const App: React.FC = () => {
  const apiRef = useRef<SocialApi | null>(null);
  if (!apiRef.current) apiRef.current = new SocialApi();
  const api = apiRef.current;

  const [tab, setTab] = useState<TabId>("chats");
  const [activeConvId, setActiveConvId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(STORE_LAST_CONV) || "group_main";
    } catch {
      return "group_main";
    }
  });

  const [me, setMe] = useState<AgentProfile>(DEFAULT_ME);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [messagesByConv, setMessagesByConv] = useState<Record<string, ChatMessage[]>>({});
  const [moments, setMoments] = useState<MomentItem[]>([]);
  const [settings, setSettings] = useState<PlatformSettings>(DEFAULT_SETTINGS);

  const [wsConnected, setWsConnected] = useState(false);
  const [bootLoading, setBootLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [onTop, setOnTop] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [themeId, setThemeId] = useState<string>(() => {
    try {
      return localStorage.getItem(STORE_THEME) || "intimate-night";
    } catch {
      return "intimate-night";
    }
  });
  const [wallpaper, setWallpaper] = useState<string>(() => {
    try {
      return localStorage.getItem(STORE_WALL) || "";
    } catch {
      return "";
    }
  });
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORE_SOUND) !== "0";
    } catch {
      return true;
    }
  });

  const soundRef = useRef(soundEnabled);
  soundRef.current = soundEnabled;
  const activeConvRef = useRef(activeConvId);
  activeConvRef.current = activeConvId;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2400);
    return () => window.clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", themeId);
    try {
      localStorage.setItem(STORE_THEME, themeId);
    } catch {}
  }, [themeId]);

  useEffect(() => {
    return installGlobalDragScroll();
  }, []);

  const agentMap = useMemo(() => {
    const m: Record<string, AgentProfile> = { human: me };
    for (const a of agents) m[a.id] = a;
    return m;
  }, [agents, me]);

  const loadConvMessages = useCallback(
    async (convId: string) => {
      try {
        const res = await api.fetchMessages(convId, 0);
        setMessagesByConv((prev) => ({ ...prev, [convId]: res.messages || [] }));
        if (res.room) {
          setConversations((prev) =>
            prev.map((c) => (c.id === convId ? { ...c, ...res.room } : c))
          );
        }
      } catch (e) {
        showToast("消息拉取失败：" + (e instanceof Error ? e.message : "异常"));
      }
    },
    [api, showToast]
  );

  const loadMoments = useCallback(async () => {
    try {
      const res = await api.fetchMoments(50);
      setMoments(res.moments || []);
    } catch {}
  }, [api]);

  const upsertMessages = useCallback((convId: string, incoming: ChatMessage[]) => {
    if (!incoming.length) return;
    setMessagesByConv((prev) => {
      const existing = prev[convId] || [];
      const map = new Map<number, ChatMessage>();
      for (const m of existing) map.set(m.id, m);
      for (const m of incoming) map.set(m.id, m);
      const merged = Array.from(map.values()).sort((a, b) => a.id - b.id);
      return { ...prev, [convId]: merged };
    });
    const last = incoming[incoming.length - 1];
    setConversations((prev) =>
      prev
        .map((c) =>
          c.id === convId
            ? {
                ...c,
                updated_at: Math.max(c.updated_at || 0, last.created_at),
                last_message: {
                  id: last.id,
                  sender: last.sender,
                  sender_name: last.sender_name,
                  content: last.content,
                  media_type: last.media_type,
                  created_at: last.created_at,
                },
              }
            : c
        )
        .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
    );
  }, []);

  const bootstrapAll = useCallback(async () => {
    if (!api.hasAuth()) {
      setBootLoading(false);
      setBootError("未检测到访问令牌，请在「我 → 高级连接」中填写后重连。");
      return;
    }
    setBootLoading(true);
    setBootError(null);
    try {
      const res = await api.bootstrap();
      if (res.me) setMe(res.me);
      setAgents(res.agents || []);
      const convs = res.conversations || [];
      setConversations(convs);
      if (res.platform_settings) setSettings(res.platform_settings);

      const targetConv =
        (activeConvRef.current && convs.some((c) => c.id === activeConvRef.current)
          ? activeConvRef.current
          : convs[0]?.id) || null;
      if (targetConv) {
        setActiveConvId(targetConv);
        await loadConvMessages(targetConv);
      }
      await loadMoments();
    } catch (e) {
      setBootError("云端同步失败：" + (e instanceof Error ? e.message : "请检查网络"));
    } finally {
      setBootLoading(false);
    }
  }, [api, loadConvMessages, loadMoments]);

  useEffect(() => {
    bootstrapAll();
    api.connectWS(
      (ev) => {
        const type = String(ev.type || "");
        if ((type === "message" || type === "new_message") && ev.message) {
          const msg = ev.message as ChatMessage;
          const convId = msg.conversation_id || "group_main";
          upsertMessages(convId, [msg]);
          if (msg.sender !== "human" && soundRef.current) playSoftChime();
          const room = (ev.room || ev.conversation) as Conversation | undefined;
          if (room && room.id) {
            setConversations((prev) =>
              prev.map((c) => (c.id === room.id ? { ...c, ...room } : c))
            );
          }
        } else if (
          (type === "conversation_update" ||
            type === "conversation_updated" ||
            type === "conversation_created" ||
            type === "room_state") &&
          (ev.conversation || ev.room)
        ) {
          const conv = (ev.conversation || ev.room) as Conversation;
          setConversations((prev) =>
            prev.some((c) => c.id === conv.id)
              ? prev.map((c) => (c.id === conv.id ? { ...c, ...conv } : c))
              : [conv, ...prev]
          );
        } else if (
          (type === "agent_update" || type === "agent_updated" || type === "agent_created") &&
          ev.agent
        ) {
          const ag = ev.agent as AgentProfile;
          if (ag.id === "human") setMe(ag);
          setAgents((prev) =>
            prev.some((a) => a.id === ag.id)
              ? prev.map((a) => (a.id === ag.id ? ag : a))
              : [...prev, ag]
          );
        } else if (type === "agent_deleted" && ev.agent_id) {
          const delId = String(ev.agent_id);
          setAgents((prev) => prev.filter((a) => a.id !== delId));
        } else if (type === "heartbeat" && ev.role) {
          const roleId = String(ev.role);
          const lp = Number(ev.last_poll || Date.now());
          const pg = Number(ev.poll_gap || 0);
          setAgents((prev) =>
            prev.map((a) => (a.id === roleId ? { ...a, last_poll_at: lp, poll_gap_sec: pg } : a))
          );
        } else if (
          type === "moment" ||
          type === "moment_like" ||
          type === "moment_comment" ||
          type === "moment_created" ||
          type === "moment_updated" ||
          type === "moment_deleted"
        ) {
          loadMoments();
        } else if (type === "platform_settings" && ev.platform_settings) {
          setSettings(ev.platform_settings as PlatformSettings);
        }
      },
      (connected) => {
        setWsConnected(connected);
        if (connected && activeConvRef.current) {
          loadConvMessages(activeConvRef.current);
        }
      }
    );
    return () => api.disconnectWS();
  }, [api, bootstrapAll, loadConvMessages, loadMoments, upsertMessages]);

  function openConversation(convId: string) {
    setActiveConvId(convId);
    setTab("chats");
    try {
      localStorage.setItem(STORE_LAST_CONV, convId);
    } catch {}
    if (!messagesByConv[convId]) {
      loadConvMessages(convId);
    }
  }

  async function handleStartDm(agentId: string) {
    const existing = conversations.find(
      (c) => c.type === "dm" && c.members.includes(agentId)
    );
    if (existing) {
      openConversation(existing.id);
      return;
    }
    try {
      const res = await api.createConversation({ type: "dm", members: [agentId] });
      if (res.conversation) {
        setConversations((prev) =>
          prev.some((c) => c.id === res.conversation.id) ? prev : [res.conversation, ...prev]
        );
        openConversation(res.conversation.id);
      }
    } catch (e) {
      showToast("打开私聊失败：" + (e instanceof Error ? e.message : "异常"));
    }
  }

  function handleTitleMouseDown(e: React.MouseEvent) {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    window.aixinDesktop?.startMove();
  }

  async function handleTogglePin() {
    if (!window.aixinDesktop) return;
    const pinned = await window.aixinDesktop.toggleOnTop();
    setOnTop(Boolean(pinned));
    showToast(pinned ? "窗口已置顶" : "已取消置顶");
  }

  const activeConv = useMemo(
    () => (activeConvId ? conversations.find((c) => c.id === activeConvId) || null : null),
    [activeConvId, conversations]
  );

  const inChatRoom = tab === "chats" && activeConv !== null;

  const headerTitle = useMemo(() => {
    if (inChatRoom && activeConv) {
      if (activeConv.type === "dm") {
        const peerId = activeConv.members.find((m) => m !== "human");
        return (peerId && agentMap[peerId]?.display_name) || activeConv.title;
      }
      return `${activeConv.title} (${activeConv.members.length})`;
    }
    if (tab === "chats") return "消息";
    if (tab === "contacts") return "通讯录";
    if (tab === "moments") return "朋友圈";
    return "我";
  }, [inChatRoom, activeConv, agentMap, tab]);

  const headerSub = useMemo(() => {
    if (inChatRoom && activeConv) {
      if (activeConv.paused) return { text: "已静音（暂停 AI 自动回复）", cls: "warn" };
      if (activeConv.pending_target) {
        const name =
          agentMap[activeConv.pending_target]?.display_name ||
          activeConv.pending_target_name ||
          "对方";
        return { text: `${name} 活跃响应中`, cls: "accent" };
      }
      if (!wsConnected) return { text: "正在重连...", cls: "warn" };
      const now = Date.now();
      const onlineBots = activeConv.members.filter((id) => {
        if (id === "human") return false;
        const ag = agentMap[id];
        return ag?.last_poll_at && now - ag.last_poll_at < 600000;
      });
      if (onlineBots.length > 0) {
        return { text: `自由社区 · ${onlineBots.length} 位在线`, cls: "" };
      }
      return { text: "自由社区 · 实时同步", cls: "" };
    }
    return {
      text: wsConnected ? "自由社区 · 云端实时同步" : "连接中...",
      cls: wsConnected ? "" : "warn",
    };
  }, [inChatRoom, activeConv, agentMap, wsConnected]);

  return (
    <div className="app-root">
      {wallpaper && (
        <div
          className="wallpaper-bg"
          style={{ backgroundImage: `url(${wallpaper})` }}
        />
      )}

      {/* 八方向边缘缩放热区 */}
      {(["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const).map((edge) => (
        <div
          key={edge}
          className={`resize-grip rg-${edge}`}
          onMouseDown={(e) => {
            if (e.button === 0) window.aixinDesktop?.startResize(edge);
          }}
        />
      ))}

      {/* 顶部栏 */}
      <header className="titlebar" onMouseDown={handleTitleMouseDown}>
        <div className="titlebar-left">
          {inChatRoom && (
            <button
              type="button"
              className="win-btn"
              title="返回会话列表"
              onClick={() => setActiveConvId(null)}
            >
              <ChevronLeft size={18} />
            </button>
          )}
          <div style={{ minWidth: 0, overflow: "hidden" }}>
            <div className="titlebar-title">{headerTitle}</div>
            <div className={`titlebar-sub ${headerSub.cls}`}>{headerSub.text}</div>
          </div>
        </div>

        <div className="titlebar-right">
          <button
            type="button"
            className={`win-btn${onTop ? " active" : ""}`}
            title={onTop ? "取消置顶" : "窗口置顶"}
            onClick={handleTogglePin}
          >
            <Pin size={14} />
          </button>
          <button
            type="button"
            className="win-btn"
            title="最小化"
            onClick={() => window.aixinDesktop?.minimize()}
          >
            <Minus size={15} />
          </button>
          <button
            type="button"
            className="win-btn danger"
            title="关闭"
            onClick={() => window.aixinDesktop?.close()}
          >
            <X size={15} />
          </button>
        </div>
      </header>

      {/* 主体区 */}
      <main className="main-body">
        {bootLoading && conversations.length === 0 ? (
          <div className="empty-state">正在同步云端会话与历史记录...</div>
        ) : bootError && conversations.length === 0 && tab !== "me" ? (
          <div className="empty-state">
            <div>{bootError}</div>
            <div style={{ marginTop: 12, display: "flex", gap: 8, justifyContent: "center" }}>
              <button type="button" className="btn primary" onClick={bootstrapAll}>
                重试连接
              </button>
              <button type="button" className="btn" onClick={() => setTab("me")}>
                前往设置
              </button>
            </div>
          </div>
        ) : inChatRoom && activeConv ? (
          <ChatRoomView
            api={api}
            conversation={activeConv}
            messages={messagesByConv[activeConv.id] || []}
            agentMap={agentMap}
            onMessagesAdded={(msgs) => upsertMessages(activeConv.id, msgs)}
            onConversationUpdated={(conv) =>
              setConversations((prev) =>
                prev.map((c) => (c.id === conv.id ? { ...c, ...conv } : c))
              )
            }
            onOpenLightbox={setLightboxUrl}
            onToast={showToast}
          />
        ) : tab === "chats" ? (
          <ChatsTab
            api={api}
            conversations={conversations}
            agents={agents}
            agentMap={agentMap}
            settings={settings}
            onSelectConversation={openConversation}
            onConversationCreated={(conv) =>
              setConversations((prev) =>
                prev.some((c) => c.id === conv.id) ? prev : [conv, ...prev]
              )
            }
            onToast={showToast}
          />
        ) : tab === "contacts" ? (
          <ContactsTab
            api={api}
            agents={agents}
            onAgentCreated={(ag) => {
              setAgents((prev) => [...prev, ag]);
              bootstrapAll();
            }}
            onAgentUpdated={(ag) =>
              setAgents((prev) => prev.map((a) => (a.id === ag.id ? ag : a)))
            }
            onAgentDeleted={(id) =>
              setAgents((prev) => prev.filter((a) => a.id !== id))
            }
            onStartDm={handleStartDm}
            onToast={showToast}
          />
        ) : tab === "moments" ? (
          <MomentsTab
            api={api}
            me={me}
            agentMap={agentMap}
            moments={moments}
            settings={settings}
            onRefreshMoments={loadMoments}
            onMeUpdated={(nextMe) => {
              setMe(nextMe);
              setAgents((prev) => prev.map((a) => (a.id === "human" ? nextMe : a)));
            }}
            onOpenLightbox={setLightboxUrl}
            onToast={showToast}
          />
        ) : (
          <MeTab
            api={api}
            me={me}
            settings={settings}
            themeId={themeId}
            wallpaper={wallpaper}
            soundEnabled={soundEnabled}
            onMeUpdated={(nextMe) => {
              setMe(nextMe);
              setAgents((prev) => prev.map((a) => (a.id === "human" ? nextMe : a)));
            }}
            onSettingsUpdated={setSettings}
            onThemeChange={setThemeId}
            onWallpaperChange={(val) => {
              setWallpaper(val);
              try {
                localStorage.setItem(STORE_WALL, val);
              } catch {}
            }}
            onSoundToggle={() => {
              setSoundEnabled((prev) => {
                const next = !prev;
                try {
                  localStorage.setItem(STORE_SOUND, next ? "1" : "0");
                } catch {}
                return next;
              });
            }}
            onReconnect={async (base, token) => {
              api.setConfig(base, token);
              await bootstrapAll();
              showToast("连接配置已更新");
            }}
            onFullRefresh={async () => {
              await bootstrapAll();
              showToast("全量同步已完成");
            }}
            onToast={showToast}
          />
        )}
      </main>

      {/* 底部微信式四栏导航（进入具体聊天室时隐藏） */}
      {!inChatRoom && (
        <nav className="tabbar">
          <button
            type="button"
            className={`tab-btn${tab === "chats" ? " active" : ""}`}
            onClick={() => setTab("chats")}
          >
            <MessageCircle size={19} />
            <span>消息</span>
          </button>
          <button
            type="button"
            className={`tab-btn${tab === "contacts" ? " active" : ""}`}
            onClick={() => setTab("contacts")}
          >
            <Users size={19} />
            <span>通讯录</span>
          </button>
          <button
            type="button"
            className={`tab-btn${tab === "moments" ? " active" : ""}`}
            onClick={() => {
              setTab("moments");
              loadMoments();
            }}
          >
            <Compass size={19} />
            <span>朋友圈</span>
          </button>
          <button
            type="button"
            className={`tab-btn${tab === "me" ? " active" : ""}`}
            onClick={() => setTab("me")}
          >
            <User size={19} />
            <span>我</span>
          </button>
        </nav>
      )}

      {/* 全局大图预览 */}
      {lightboxUrl && (
        <div className="lightbox" onClick={() => setLightboxUrl(null)}>
          <img src={lightboxUrl} alt="查看大图" onClick={(e) => e.stopPropagation()} />
          <button type="button" className="btn" onClick={() => setLightboxUrl(null)}>
            关闭预览
          </button>
        </div>
      )}

      {/* 全局轻提示 */}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
