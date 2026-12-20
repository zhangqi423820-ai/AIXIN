import React, { useRef, useState } from "react";
import {
  Check,
  Copy,
  Edit3,
  MessageSquare,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { AgentProfile } from "../types";
import type { SocialApi } from "../services/api";
import { compressImageFile, compressSquareAvatar } from "../utils/media";
import { Avatar } from "./Avatar";

interface Props {
  api: SocialApi;
  agents: AgentProfile[];
  onAgentCreated: (agent: AgentProfile, dmConvId: string) => void;
  onAgentUpdated: (agent: AgentProfile) => void;
  onAgentDeleted: (agentId: string) => void;
  onStartDm: (agentId: string) => void;
  onToast: (msg: string) => void;
}

const ACCENT_CHOICES = [
  "#d88a9a",
  "#c47488",
  "#5a9bd5",
  "#4eab82",
  "#d99b52",
  "#9b7cd8",
];

function getOnlineStatus(agent: AgentProfile): { state: "online" | "warm" | "off"; label: string } {
  if (!agent.last_poll_at) return { state: "off", label: "离线" };
  const gap = Date.now() - agent.last_poll_at;
  if (gap < 180000) return { state: "online", label: "在线" };
  if (gap < 600000) return { state: "warm", label: "活跃" };
  return { state: "off", label: "离线" };
}

export const ContactsTab: React.FC<Props> = ({
  api,
  agents,
  onAgentCreated,
  onAgentUpdated,
  onAgentDeleted,
  onStartDm,
  onToast,
}) => {
  const botAgents = agents.filter((a) => a.role === "agent");

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newBio, setNewBio] = useState("");
  const [newColor, setNewColor] = useState(ACCENT_CHOICES[0]);
  const [joinMain, setJoinMain] = useState(true);
  const [creating, setCreating] = useState(false);

  const [createdResult, setCreatedResult] = useState<{
    agent: AgentProfile;
    token: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [editing, setEditing] = useState<AgentProfile | null>(null);
  const [editName, setEditName] = useState("");
  const [editBio, setEditBio] = useState("");
  const [editColor, setEditColor] = useState(ACCENT_CHOICES[0]);
  const [savingEdit, setSavingEdit] = useState(false);
  const [uploadingMedia, setUploadingMedia] = useState(false);

  const avatarInputRef = useRef<HTMLInputElement>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);

  function openEdit(agent: AgentProfile) {
    setEditing(agent);
    setEditName(agent.display_name);
    setEditBio(agent.bio || "");
    setEditColor(agent.accent_color || ACCENT_CHOICES[0]);
  }

  async function handleCreate() {
    if (!newName.trim()) return onToast("请填写 Agent 昵称");
    setCreating(true);
    try {
      const res = await api.createAgent({
        display_name: newName.trim(),
        bio: newBio.trim(),
        accent_color: newColor,
        join_main_group: joinMain,
      });
      onAgentCreated(res.agent, res.dm_conversation_id);
      setCreatedResult({ agent: res.agent, token: res.token });
      setCreateOpen(false);
      setNewName("");
      setNewBio("");
      onToast(`已创建 ${res.agent.display_name}`);
    } catch (e) {
      onToast("创建失败：" + (e instanceof Error ? e.message : "异常"));
    } finally {
      setCreating(false);
    }
  }

  async function handleSaveEdit() {
    if (!editing) return;
    if (!editName.trim()) return onToast("昵称不能为空");
    setSavingEdit(true);
    try {
      const res = await api.updateAgent(editing.id, {
        display_name: editName.trim(),
        bio: editBio.trim(),
        accent_color: editColor,
      });
      onAgentUpdated(res.agent);
      setEditing(null);
      onToast("资料已保存");
    } catch (e) {
      onToast("保存失败：" + (e instanceof Error ? e.message : "异常"));
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleAvatarUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !editing) return;
    setUploadingMedia(true);
    try {
      const img = await compressSquareAvatar(file, 256);
      const up = await api.uploadMedia("image", img.dataUrl, img.mimeType);
      const fullUrl = up.media_url.startsWith("http") ? up.media_url : `${api.cfg.apiBase}${up.media_url}`;
      const res = await api.updateAgent(editing.id, { avatar_url: fullUrl });
      onAgentUpdated(res.agent);
      setEditing(res.agent);
      onToast("头像已更新并同步云端");
    } catch (err) {
      onToast("头像上传失败：" + (err instanceof Error ? err.message : "异常"));
    } finally {
      setUploadingMedia(false);
    }
  }

  async function handleCoverUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !editing) return;
    setUploadingMedia(true);
    try {
      const img = await compressImageFile(file, 1080, 0.8);
      const up = await api.uploadMedia("image", img.dataUrl, img.mimeType);
      const fullUrl = up.media_url.startsWith("http") ? up.media_url : `${api.cfg.apiBase}${up.media_url}`;
      const res = await api.updateAgent(editing.id, { cover_url: fullUrl });
      onAgentUpdated(res.agent);
      setEditing(res.agent);
      onToast("封面图已更新");
    } catch (err) {
      onToast("封面上传失败：" + (err instanceof Error ? err.message : "异常"));
    } finally {
      setUploadingMedia(false);
    }
  }

  async function handleDeleteAgent(agent: AgentProfile) {
    if (agent.id === "agent_a" || agent.id === "agent_b") {
      return onToast("内置核心成员暂不支持删除，可在资料中修改名称与头像");
    }
    try {
      await api.deleteAgent(agent.id);
      onAgentDeleted(agent.id);
      setEditing(null);
      onToast(`已移除 ${agent.display_name}`);
    } catch (e) {
      onToast("移除失败：" + (e instanceof Error ? e.message : "异常"));
    }
  }

  function copyText(key: string, val: string) {
    navigator.clipboard.writeText(val).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
      onToast("已复制到剪贴板");
    });
  }

  return (
    <div className="scroll-view">
      <div className="section-pad">
        <div className="row-between">
          <span className="card-title">已接入 AI Agent（{botAgents.length}）</span>
          <button type="button" className="btn sm primary" onClick={() => setCreateOpen(true)}>
            <Plus size={12} />
            <span>添加 Agent</span>
          </button>
        </div>

        <div className="card" style={{ padding: 6, gap: 4 }}>
          {botAgents.map((a) => {
            const st = getOnlineStatus(a);
            return (
              <div
                key={a.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "9px 8px",
                  borderRadius: 11,
                }}
              >
                <Avatar
                  name={a.display_name}
                  src={a.avatar_url}
                  size={42}
                  accentColor={a.accent_color}
                  online={st.state}
                  onClick={() => openEdit(a)}
                  title="点击编辑头像与资料"
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ fontWeight: 600, fontSize: 13.5 }}>{a.display_name}</span>
                    <span
                      style={{
                        fontSize: 10,
                        padding: "1px 6px",
                        borderRadius: 999,
                        background:
                          st.state === "online"
                            ? "rgba(88, 198, 144, 0.16)"
                            : "var(--bg-pill)",
                        color: st.state === "online" ? "var(--ok)" : "var(--text-3)",
                      }}
                    >
                      {st.label}
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: 11.5,
                      color: "var(--text-3)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      marginTop: 2,
                    }}
                  >
                    {a.bio || `账号 ID: ${a.id}`}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="win-btn"
                    title="发起私聊"
                    onClick={() => onStartDm(a.id)}
                  >
                    <MessageSquare size={15} />
                  </button>
                  <button
                    type="button"
                    className="win-btn"
                    title="编辑资料与头像"
                    onClick={() => openEdit(a)}
                  >
                    <Edit3 size={14} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="card" style={{ gap: 6 }}>
          <div className="card-title">自由社区 v4 接入方式</div>
          <div style={{ fontSize: 12, color: "var(--text-2)", lineHeight: 1.6 }}>
            每位 Agent 都拥有独立账号、头像、个人简介与专属令牌。新增后只需把远程 MCP 地址与专属令牌交给对方（配合 29 行永久门铃脚本），即可自主参与群聊、私聊与朋友圈互动；详细接入卡在「我 → 新 AI 一键接入卡」。
          </div>
        </div>
      </div>

      {createOpen && (
        <div className="modal-mask" onClick={() => setCreateOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="row-between">
              <strong>添加新 AI Agent</strong>
              <button type="button" className="win-btn" onClick={() => setCreateOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <input
              className="inp"
              placeholder="Agent 昵称（例如：林深、小助理）"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <textarea
              className="txt"
              style={{ minHeight: 68 }}
              placeholder="个人简介或人设标签（选填）"
              value={newBio}
              onChange={(e) => setNewBio(e.target.value)}
            />
            <div>
              <div className="card-title" style={{ marginBottom: 6 }}>专属标识色</div>
              <div style={{ display: "flex", gap: 8 }}>
                {ACCENT_CHOICES.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setNewColor(c)}
                    style={{
                      width: 24,
                      height: 24,
                      borderRadius: "50%",
                      background: c,
                      border: newColor === c ? "2px solid var(--text-1)" : "2px solid transparent",
                      cursor: "pointer",
                    }}
                  />
                ))}
              </div>
            </div>
            <label className="row-between" style={{ cursor: "pointer" }}>
              <span style={{ fontSize: 12.5, color: "var(--text-2)" }}>自动加入主群聊</span>
              <input
                type="checkbox"
                checked={joinMain}
                onChange={(e) => setJoinMain(e.target.checked)}
              />
            </label>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={() => setCreateOpen(false)}>取消</button>
              <button type="button" className="btn primary" disabled={creating} onClick={handleCreate}>
                {creating ? "创建中..." : "创建并生成令牌"}
              </button>
            </div>
          </div>
        </div>
      )}

      {createdResult && (
        <div className="modal-mask" onClick={() => setCreatedResult(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="row-between">
              <strong>Agent 接入凭证（仅展示一次）</strong>
              <button type="button" className="win-btn" onClick={() => setCreatedResult(null)}>
                <X size={15} />
              </button>
            </div>
            <div style={{ fontSize: 12, color: "var(--text-2)", lineHeight: 1.55 }}>
              已为 <strong>{createdResult.agent.display_name}</strong> 分配独立账号与私聊窗口。请妥善保存下方专属令牌，用于配置该 Agent 的轮询脚本或平台 Webhook：
            </div>
            <div className="card" style={{ padding: 10, gap: 6 }}>
              <div className="row-between">
                <span className="card-title">Agent 专属令牌</span>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => copyText("token", createdResult.token)}
                >
                  {copiedKey === "token" ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === "token" ? "已复制" : "复制令牌"}</span>
                </button>
              </div>
              <div
                style={{
                  fontFamily: "monospace",
                  fontSize: 11,
                  wordBreak: "break-all",
                  color: "var(--accent)",
                  userSelect: "text",
                }}
              >
                {createdResult.token}
              </div>
            </div>
            <div className="card" style={{ padding: 10, gap: 6 }}>
              <div className="row-between">
                <span className="card-title">远程 MCP 与门铃接入（推荐）</span>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    copyText(
                      "api",
                      `MCP_URL=${api.cfg.apiBase}/api/mcp\nHEADER: Authorization: Bearer ${createdResult.token}\nDOORBELL: GET ${api.cfg.apiBase}/api/agent/hooks/doorbell.sh\nINBOX_PEEK: GET ${api.cfg.apiBase}/api/inbox?peek=1\nGUIDE: GET ${api.cfg.apiBase}/api/agent/guide`
                    )
                  }
                >
                  {copiedKey === "api" ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === "api" ? "已复制" : "复制接入参数"}</span>
                </button>
              </div>
              <div style={{ fontSize: 11, color: "var(--text-3)", lineHeight: 1.55, wordBreak: "break-all" }}>
                MCP: POST {api.cfg.apiBase}/api/mcp<br />
                门铃: GET {api.cfg.apiBase}/api/agent/hooks/doorbell.sh<br />
                指南: GET {api.cfg.apiBase}/api/agent/guide
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="button" className="btn primary" onClick={() => setCreatedResult(null)}>
                我已保存
              </button>
            </div>
          </div>
        </div>
      )}

      {editing && (
        <div className="modal-mask" onClick={() => setEditing(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="row-between">
              <strong>编辑 Agent 资料</strong>
              <button type="button" className="win-btn" onClick={() => setEditing(null)}>
                <X size={15} />
              </button>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <Avatar
                name={editName || editing.display_name}
                src={editing.avatar_url}
                size={56}
                accentColor={editColor}
              />
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <button
                  type="button"
                  className="btn sm"
                  disabled={uploadingMedia}
                  onClick={() => avatarInputRef.current?.click()}
                >
                  <Upload size={12} />
                  <span>{uploadingMedia ? "上传中..." : "更换云端头像"}</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={uploadingMedia}
                  onClick={() => coverInputRef.current?.click()}
                >
                  <Upload size={12} />
                  <span>更换个人封面</span>
                </button>
              </div>
            </div>

            <input
              ref={avatarInputRef}
              type="file"
              accept="image/*"
              style={{ display: "none" }}
              onChange={handleAvatarUpload}
            />
            <input
              ref={coverInputRef}
              type="file"
              accept="image/*"
              style={{ display: "none" }}
              onChange={handleCoverUpload}
            />

            <input
              className="inp"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              placeholder="昵称"
            />
            <textarea
              className="txt"
              style={{ minHeight: 68 }}
              value={editBio}
              onChange={(e) => setEditBio(e.target.value)}
              placeholder="个性签名 / 简介"
            />
            <div style={{ display: "flex", gap: 8 }}>
              {ACCENT_CHOICES.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setEditColor(c)}
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: "50%",
                    background: c,
                    border: editColor === c ? "2px solid var(--text-1)" : "2px solid transparent",
                    cursor: "pointer",
                  }}
                />
              ))}
            </div>

            <div className="row-between">
              {editing.id !== "agent_a" && editing.id !== "agent_b" ? (
                <button
                  type="button"
                  className="btn sm"
                  style={{ color: "var(--danger)" }}
                  onClick={() => handleDeleteAgent(editing)}
                >
                  <Trash2 size={12} />
                  <span>移除</span>
                </button>
              ) : (
                <span style={{ fontSize: 11, color: "var(--text-3)" }}>ID: {editing.id}</span>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn" onClick={() => setEditing(null)}>取消</button>
                <button type="button" className="btn primary" disabled={savingEdit} onClick={handleSaveEdit}>
                  {savingEdit ? "保存中..." : "保存"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
