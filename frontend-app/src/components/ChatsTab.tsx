import React, { useEffect, useState } from "react";
import { Plus, Users, X } from "lucide-react";
import type { AgentProfile, Conversation, PlatformSettings } from "../types";
import type { SocialApi } from "../services/api";
import { formatTimeShort } from "../utils/media";
import { Avatar } from "./Avatar";

interface Props {
  api: SocialApi;
  conversations: Conversation[];
  agents: AgentProfile[];
  agentMap: Record<string, AgentProfile>;
  settings: PlatformSettings;
  onSelectConversation: (convId: string) => void;
  onConversationCreated: (conv: Conversation) => void;
  onToast: (msg: string) => void;
}

export const ChatsTab: React.FC<Props> = ({
  api,
  conversations,
  agents,
  agentMap,
  settings,
  onSelectConversation,
  onConversationCreated,
  onToast,
}) => {
  const [createOpen, setCreateOpen] = useState(false);
  const [groupTitle, setGroupTitle] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [nowTs, setNowTs] = useState(() => Date.now());

  const botAgents = agents.filter((a) => a.role === "agent");
  const cooldownSec = settings.agent_reply_cooldown_sec ?? 10;

  const hasCoolingConv = cooldownSec > 0 && conversations.some((c) => {
    const lm = c.last_message;
    return lm && lm.sender !== "human" && nowTs - lm.created_at < cooldownSec * 1000;
  });

  useEffect(() => {
    if (!hasCoolingConv) return;
    const t = window.setInterval(() => setNowTs(Date.now()), 2000);
    return () => window.clearInterval(t);
  }, [hasCoolingConv]);

  async function handleCreateGroup() {
    if (selectedIds.length === 0) return onToast("请至少选择 1 位 Agent");
    try {
      const res = await api.createConversation({
        type: "group",
        title: groupTitle.trim() || undefined,
        members: selectedIds,
      });
      if (res.conversation) {
        onConversationCreated(res.conversation);
        setCreateOpen(false);
        setGroupTitle("");
        setSelectedIds([]);
        onSelectConversation(res.conversation.id);
      }
    } catch (e) {
      onToast("创建失败：" + (e instanceof Error ? e.message : "异常"));
    }
  }

  return (
    <div className="scroll-view">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 14px 4px" }}>
        <span className="card-title">全部会话（{conversations.length}）</span>
        <button type="button" className="btn sm" onClick={() => setCreateOpen(true)}>
          <Plus size={12} />
          <span>新建群聊</span>
        </button>
      </div>

      <div className="conv-list">
        {conversations.map((c) => {
          const peerId = c.type === "dm" ? c.members.find((m) => m !== "human") : null;
          const peer = peerId ? agentMap[peerId] : null;
          const isOnline = Boolean(peer?.last_poll_at && nowTs - peer.last_poll_at < 180000);
          const isWarm = Boolean(!isOnline && peer?.last_poll_at && nowTs - peer.last_poll_at < 600000);
          const isCooling = Boolean(
            !c.paused &&
              cooldownSec > 0 &&
              c.last_message &&
              c.last_message.sender !== "human" &&
              nowTs - c.last_message.created_at < cooldownSec * 1000
          );
          const coolRemain = isCooling && c.last_message
            ? Math.max(1, Math.ceil((cooldownSec * 1000 - (nowTs - c.last_message.created_at)) / 1000))
            : 0;

          let statusBadge: { label: string; cls: string } | null = null;
          if (c.paused) {
            statusBadge = { label: "已静音", cls: "warn" };
          } else if (c.pending_target) {
            statusBadge = { label: "活跃中", cls: "accent" };
          } else if (isCooling) {
            statusBadge = { label: `冷却 ${coolRemain}s`, cls: "muted" };
          } else if (c.type === "dm" && isOnline) {
            statusBadge = { label: "在线", cls: "ok" };
          }

          const preview = c.paused
            ? "已静音 · AI 暂不自动回复"
            : c.pending_target
            ? `${agentMap[c.pending_target]?.display_name || c.pending_target_name || "对方"} 活跃响应中...`
            : c.last_message
            ? `${c.type === "group" ? `${agentMap[c.last_message.sender]?.display_name || c.last_message.sender_name}: ` : ""}${c.last_message.content}`
            : "点击开始聊天";

          return (
            <div key={c.id} className="conv-item" onClick={() => onSelectConversation(c.id)}>
              {c.type === "dm" && peer ? (
                <Avatar
                  name={peer.display_name}
                  src={peer.avatar_url}
                  size={44}
                  accentColor={peer.accent_color}
                  online={isOnline ? "online" : isWarm ? "warm" : "off"}
                />
              ) : (
                <div className="avatar" style={{ width: 44, height: 44 }}>
                  <Users size={18} />
                </div>
              )}

              <div className="conv-mid">
                <div className="conv-top">
                  <div className="conv-name" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                      {c.type === "dm" && peer ? peer.display_name : c.title}
                    </span>
                    {c.type === "group" && <span className="group-tag" style={{ marginLeft: 0 }}>{c.members.length}人</span>}
                    {statusBadge && <span className={`status-chip ${statusBadge.cls}`}>{statusBadge.label}</span>}
                  </div>
                  <span className="conv-time">{c.updated_at ? formatTimeShort(c.updated_at) : ""}</span>
                </div>
                <div className={`conv-preview${c.pending_target && !c.paused ? " active" : ""}`}>{preview}</div>
              </div>
            </div>
          );
        })}
      </div>

      {createOpen && (
        <div className="modal-mask" onClick={() => setCreateOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="row-between">
              <strong>发起多 Agent 群聊</strong>
              <button type="button" className="win-btn" onClick={() => setCreateOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <input
              className="inp"
              placeholder="群聊名称（留空则自动按成员命名）"
              value={groupTitle}
              onChange={(e) => setGroupTitle(e.target.value)}
            />
            <div className="card-title">选择要拉入群聊的 Agent</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {botAgents.map((a) => {
                const checked = selectedIds.includes(a.id);
                return (
                  <label
                    key={a.id}
                    className="row-between"
                    style={{
                      padding: "7px 10px",
                      borderRadius: 10,
                      background: checked ? "var(--accent-soft)" : "var(--bg-pill)",
                      cursor: "pointer",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <Avatar name={a.display_name} src={a.avatar_url} size={28} round accentColor={a.accent_color} />
                      <span>{a.display_name}</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setSelectedIds((prev) =>
                          e.target.checked ? [...prev, a.id] : prev.filter((id) => id !== a.id)
                        )
                      }
                    />
                  </label>
                );
              })}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={() => setCreateOpen(false)}>取消</button>
              <button type="button" className="btn primary" onClick={handleCreateGroup}>创建群聊</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
