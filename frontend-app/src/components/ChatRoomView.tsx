import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  FolderCog,
  History,
  Image as ImageIcon,
  Mic,
  Pause,
  Play,
  Plus,
  Reply,
  Search,
  Send,
  SlidersHorizontal,
  Smile,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import type { AgentProfile, ChatMessage, Conversation } from "../types";
import type { SocialApi } from "../services/api";
import { compressImageFile, type CompressedImage } from "../utils/media";
import {
  createStickerCategory,
  deleteLocalCustomSticker,
  deleteStickerCategory,
  fetchLocalStickerData,
  getCachedCloudMediaId,
  localStickerUrlToUploadPayload,
  readFileAsDataUrl,
  reorderStickerCategories,
  saveLocalStickerBase64,
  saveLocalStickerFromUrl,
  setCachedCloudMediaId,
  updateStickerCategory,
  updateStickerItemMeta,
  type LocalStickerGroup,
  type LocalStickerItem,
  type StickerCategory,
} from "../utils/stickers";
import { Avatar } from "./Avatar";

interface Props {
  api: SocialApi;
  conversation: Conversation;
  messages: ChatMessage[];
  agentMap: Record<string, AgentProfile>;
  onMessagesAdded: (msgs: ChatMessage[]) => void;
  onConversationUpdated: (conv: Conversation) => void;
  onOpenLightbox: (url: string) => void;
  onToast: (msg: string) => void;
}

function formatDateHeader(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const key = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  const yest = new Date(now.getTime() - 86400000);
  if (key(d) === key(now)) return "今天";
  if (key(d) === key(yest)) return "昨天";
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export const ChatRoomView: React.FC<Props> = ({
  api,
  conversation,
  messages,
  agentMap,
  onMessagesAdded,
  onConversationUpdated,
  onOpenLightbox,
  onToast,
}) => {
  const [text, setText] = useState("");
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const [pendingImg, setPendingImg] = useState<CompressedImage | null>(null);
  const [recording, setRecording] = useState(false);
  const [recSec, setRecSec] = useState(0);
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; msg: ChatMessage } | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [rulesDraft, setRulesDraft] = useState(conversation.rules || "");
  const [maxTurnsDraft, setMaxTurnsDraft] = useState(conversation.max_bot_turns || 3);
  const [titleDraft, setTitleDraft] = useState(conversation.title || "");

  const DEFAULT_VISIBLE = 30;
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState("");
  const [historySender, setHistorySender] = useState<string>("all");

  const [stickerOpen, setStickerOpen] = useState(false);
  const [stickerCategories, setStickerCategories] = useState<StickerCategory[]>([]);
  const [stickerGroups, setStickerGroups] = useState<LocalStickerGroup[]>([]);
  const [activeStickerGroup, setActiveStickerGroup] = useState<string>("flirt");
  const [stickerSearch, setStickerSearch] = useState("");
  const [activeStickerTag, setActiveStickerTag] = useState<string>("");
  const [stickerRenderLimit, setStickerRenderLimit] = useState<number>(60);
  const [uploadingSticker, setUploadingSticker] = useState(false);
  const [sendingStickerId, setSendingStickerId] = useState<string | null>(null);

  const [editingSticker, setEditingSticker] = useState<LocalStickerItem | null>(null);
  const [editStickerCat, setEditStickerCat] = useState<string>("");
  const [editStickerTags, setEditStickerTags] = useState<string>("");

  const [catMgrOpen, setCatMgrOpen] = useState(false);
  const [newCatName, setNewCatName] = useState("");
  const [newCatTags, setNewCatTags] = useState("");
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [editCatName, setEditCatName] = useState("");
  const [editCatTags, setEditCatTags] = useState("");

  const feedRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const imgInputRef = useRef<HTMLInputElement | null>(null);
  const stickerInputRef = useRef<HTMLInputElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recStreamRef = useRef<MediaStream | null>(null);
  const recTimerRef = useRef<number | null>(null);
  const recCanceledRef = useRef(false);
  const recStartRef = useRef(0);
  const lastConvIdRef = useRef<string>("");
  const lastTailIdRef = useRef<number>(0);

  const visibleMessages = useMemo(() => {
    if (messages.length <= visibleCount) return messages;
    return messages.slice(messages.length - visibleCount);
  }, [messages, visibleCount]);

  const hiddenCount = Math.max(0, messages.length - visibleMessages.length);
  const tailMsgId = messages.length > 0 ? messages[messages.length - 1].id : 0;

  useEffect(() => {
    setRulesDraft(conversation.rules || "");
    setMaxTurnsDraft(conversation.max_bot_turns || 3);
    setTitleDraft(conversation.title || "");
  }, [conversation.id, conversation.rules, conversation.max_bot_turns, conversation.title]);

  useEffect(() => {
    if (lastConvIdRef.current !== conversation.id) {
      lastConvIdRef.current = conversation.id;
      lastTailIdRef.current = 0;
      setVisibleCount(DEFAULT_VISIBLE);
    }
  }, [conversation.id]);

  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const isInitialOrNewTail = tailMsgId !== lastTailIdRef.current;
    if (isInitialOrNewTail || conversation.pending_target) {
      lastTailIdRef.current = tailMsgId;
      const scrollBottom = () => {
        if (feedRef.current) {
          feedRef.current.scrollTop = feedRef.current.scrollHeight;
        }
      };
      requestAnimationFrame(() => {
        scrollBottom();
        requestAnimationFrame(scrollBottom);
      });
      const t = window.setTimeout(scrollBottom, 80);
      return () => window.clearTimeout(t);
    }
  }, [conversation.id, tailMsgId, conversation.pending_target]);

  function handleLoadOlder() {
    const el = feedRef.current;
    const prevHeight = el ? el.scrollHeight : 0;
    const prevTop = el ? el.scrollTop : 0;
    setVisibleCount((prev) => prev + 30);
    requestAnimationFrame(() => {
      if (feedRef.current) {
        const diff = feedRef.current.scrollHeight - prevHeight;
        feedRef.current.scrollTop = prevTop + diff;
      }
    });
  }

  useEffect(() => {
    const closeCtx = () => setCtxMenu(null);
    window.addEventListener("click", closeCtx);
    return () => window.removeEventListener("click", closeCtx);
  }, []);

  const botMembers = conversation.members
    .filter((id) => id !== "human" && agentMap[id])
    .map((id) => agentMap[id]);

  const msgMap = new Map<number, ChatMessage>();
  messages.forEach((m) => msgMap.set(m.id, m));

  async function handleSend() {
    const trimmed = text.trim();
    if (!trimmed && !pendingImg) return;
    const imgObj = pendingImg;
    const rId = replyTarget?.id ?? null;

    setText("");
    setPendingImg(null);
    setReplyTarget(null);
    if (inputRef.current) inputRef.current.style.height = "28px";

    try {
      let mediaId: string | null = null;
      if (imgObj) {
        onToast("正在发送照片...");
        const up = await api.uploadMedia("image", imgObj.dataUrl, imgObj.mimeType);
        mediaId = up.media_id;
      }
      const res = await api.postMessage({
        conversation_id: conversation.id,
        content: trimmed || "[图片]",
        media_id: mediaId,
        reply_to: rId,
      });
      if (res.room) onConversationUpdated(res.room);
      if (res.message) onMessagesAdded([res.message]);
    } catch (e) {
      onToast("发送失败：" + (e instanceof Error ? e.message : "网络异常"));
    }
  }

  async function handlePickImage(file?: File) {
    if (!file || !file.type.startsWith("image/")) return;
    try {
      const comp = await compressImageFile(file);
      setPendingImg(comp);
      inputRef.current?.focus();
    } catch (e) {
      onToast(e instanceof Error ? e.message : "图片处理失败");
    }
  }

  async function refreshStickerGroups(preferGroup?: string) {
    const payload = await fetchLocalStickerData();
    const groups = payload.groups || [];
    setStickerCategories(payload.categories || []);
    setStickerGroups(groups);
    if (preferGroup && groups.some((g) => g.id === preferGroup)) {
      setActiveStickerGroup(preferGroup);
    } else if (groups.length > 0 && !groups.some((g) => g.id === activeStickerGroup)) {
      const flirt = groups.find((g) => g.id === "flirt" && g.items.length > 0);
      const firstNonEmpty = groups.find((g) => g.id !== "all" && g.items.length > 0);
      setActiveStickerGroup(flirt?.id || firstNonEmpty?.id || groups[0].id);
    }
  }

  function openEditStickerModal(st: LocalStickerItem) {
    setEditingSticker(st);
    setEditStickerCat(st.category || stickerCategories[0]?.id || "");
    setEditStickerTags((st.tags || []).join(" "));
  }

  async function saveEditStickerModal() {
    if (!editingSticker) return;
    const tags = editStickerTags
      .split(/[\s,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await updateStickerItemMeta({
        id: editingSticker.id,
        category: editStickerCat,
        tags,
      });
      setEditingSticker(null);
      await refreshStickerGroups();
      onToast("已更新表情分组与标签");
    } catch (e) {
      onToast(e instanceof Error ? e.message : "保存失败");
    }
  }

  async function handleCreateCategory() {
    const name = newCatName.trim();
    if (!name) return;
    const tags = newCatTags
      .split(/[\s,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      const created = await createStickerCategory(name, tags.length > 0 ? tags : [name]);
      setNewCatName("");
      setNewCatTags("");
      await refreshStickerGroups(created.id);
      onToast(`已新建分组「${created.name}」`);
    } catch (e) {
      onToast(e instanceof Error ? e.message : "新建失败");
    }
  }

  async function handleSaveEditCategory(cid: string) {
    const name = editCatName.trim();
    if (!name) return;
    const tags = editCatTags
      .split(/[\s,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await updateStickerCategory(cid, name, tags);
      setEditingCatId(null);
      await refreshStickerGroups();
      onToast("分组已更新");
    } catch (e) {
      onToast(e instanceof Error ? e.message : "修改失败");
    }
  }

  async function handleDeleteCategory(cid: string, name: string) {
    try {
      await deleteStickerCategory(cid);
      if (activeStickerGroup === cid) setActiveStickerGroup("all");
      await refreshStickerGroups();
      onToast(`已删除分组「${name}」，原表情已归入杂项`);
    } catch (e) {
      onToast(e instanceof Error ? e.message : "删除失败");
    }
  }

  async function handleMoveCategory(idx: number, dir: -1 | 1) {
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= stickerCategories.length) return;
    const order = stickerCategories.map((c) => c.id);
    const tmp = order[idx];
    order[idx] = order[nextIdx];
    order[nextIdx] = tmp;
    try {
      await reorderStickerCategories(order);
      await refreshStickerGroups();
    } catch (e) {
      onToast(e instanceof Error ? e.message : "排序失败");
    }
  }

  useEffect(() => {
    refreshStickerGroups();
  }, []);

  async function handleSendLocalSticker(st: LocalStickerItem) {
    if (sendingStickerId) return;
    setSendingStickerId(st.id);
    try {
      let mediaId = getCachedCloudMediaId(st.id);
      if (!mediaId) {
        const payload = await localStickerUrlToUploadPayload(st.url, st.isGif);
        const up = await api.uploadMedia("image", payload.dataUrl, payload.mimeType);
        mediaId = up.media_id;
        setCachedCloudMediaId(st.id, mediaId);
      }
      const res = await api.postMessage({
        conversation_id: conversation.id,
        content: "[表情包]",
        media_id: mediaId,
        reply_to: replyTarget?.id ?? null,
      });
      setReplyTarget(null);
      if (res.room) onConversationUpdated(res.room);
      if (res.message) onMessagesAdded([res.message]);
    } catch (e) {
      onToast("表情包发送失败：" + (e instanceof Error ? e.message : "异常"));
    } finally {
      setSendingStickerId(null);
    }
  }

  async function handleUploadCustomSticker(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploadingSticker(true);
    let added = 0;
    const targetCat = stickerCategories.some((c) => c.id === activeStickerGroup)
      ? activeStickerGroup
      : "";
    try {
      for (const file of Array.from(files).slice(0, 20)) {
        if (!file.type.startsWith("image/")) continue;
        const dataUrl = await readFileAsDataUrl(file);
        const label = file.name.replace(/\.[^.]+$/, "").slice(0, 14) || "sticker";
        await saveLocalStickerBase64(label, dataUrl, targetCat, targetCat ? [] : []);
        added++;
      }
      if (added > 0) {
        await refreshStickerGroups(targetCat || "custom");
        onToast(`已导入 ${added} 个表情包到本地收藏`);
      }
    } catch (e) {
      onToast("导入表情包失败：" + (e instanceof Error ? e.message : "异常"));
    } finally {
      setUploadingSticker(false);
    }
  }

  async function handleRemoveCustomSticker(st: LocalStickerItem) {
    try {
      await deleteLocalCustomSticker(st.name);
      await refreshStickerGroups();
      onToast("已从本地收藏移除");
    } catch {
      onToast("移除失败");
    }
  }

  async function handleCollectMsgImage(msg: ChatMessage) {
    if (!msg.media_url) return;
    const fullUrl = msg.media_url.startsWith("http")
      ? msg.media_url
      : `${api.cfg.apiBase}${msg.media_url}`;
    try {
      const saved = await saveLocalStickerFromUrl("chat_fav", fullUrl);
      const m = fullUrl.match(/\/api\/media\/([a-zA-Z0-9_-]+)/);
      if (m) setCachedCloudMediaId(saved.id, m[1]);
      await refreshStickerGroups();
      onToast("已添加到本地「我的收藏」");
    } catch (e) {
      onToast("收藏失败：" + (e instanceof Error ? e.message : "异常"));
    }
  }

  function stopRecCleanup() {
    if (recTimerRef.current) window.clearInterval(recTimerRef.current);
    recTimerRef.current = null;
    setRecording(false);
    setRecSec(0);
    if (recStreamRef.current) {
      recStreamRef.current.getTracks().forEach((t) => t.stop());
      recStreamRef.current = null;
    }
  }

  async function toggleRecord() {
    if (recorderRef.current && recorderRef.current.state === "recording") {
      recCanceledRef.current = false;
      recorderRef.current.stop();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recStreamRef.current = stream;
      const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : "";
      const mr = mime
        ? new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32000 })
        : new MediaRecorder(stream);
      recorderRef.current = mr;
      recChunksRef.current = [];
      recCanceledRef.current = false;
      recStartRef.current = Date.now();

      mr.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recChunksRef.current.push(ev.data);
      };
      mr.onstop = async () => {
        const dur = Math.max(1, Math.round((Date.now() - recStartRef.current) / 1000));
        const blob = new Blob(recChunksRef.current, { type: mr.mimeType || "audio/webm" });
        stopRecCleanup();
        recorderRef.current = null;
        if (recCanceledRef.current || !blob.size) return;
        const rId = replyTarget?.id ?? null;
        setReplyTarget(null);
        try {
          onToast("正在发送语音...");
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result || ""));
            r.onerror = () => reject(new Error("读取语音失败"));
            r.readAsDataURL(blob);
          });
          const up = await api.uploadMedia("audio", dataUrl, blob.type || "audio/webm", dur);
          const res = await api.postMessage({
            conversation_id: conversation.id,
            content: "[语音消息]",
            media_id: up.media_id,
            reply_to: rId,
          });
          if (res.room) onConversationUpdated(res.room);
          if (res.message) onMessagesAdded([res.message]);
          onToast("语音已发送");
        } catch (e) {
          onToast("语音发送失败：" + (e instanceof Error ? e.message : "网络异常"));
        }
      };

      mr.start(250);
      setRecording(true);
      setRecSec(0);
      recTimerRef.current = window.setInterval(() => {
        const sec = Math.floor((Date.now() - recStartRef.current) / 1000);
        setRecSec(sec);
        if (sec >= 60 && mr.state === "recording") mr.stop();
      }, 300);
    } catch {
      stopRecCleanup();
      onToast("麦克风未就绪或权限未开启");
    }
  }

  function playVoice(msg: ChatMessage) {
    if (!msg.media_url) return;
    if (playingId === msg.id && audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
      setPlayingId(null);
      return;
    }
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    const a = new Audio(msg.media_url);
    audioRef.current = a;
    setPlayingId(msg.id);
    a.onended = () => setPlayingId(null);
    a.onerror = () => {
      setPlayingId(null);
      onToast("语音播放失败");
    };
    a.play().catch(() => setPlayingId(null));
  }

  async function saveConvSettings() {
    try {
      const patch: Partial<Conversation> = {
        rules: rulesDraft.trim(),
      };
      if (conversation.type === "group") {
        patch.title = titleDraft.trim() || conversation.title;
        patch.max_bot_turns = Math.min(8, Math.max(1, maxTurnsDraft));
      }
      const res = await api.updateConversation(conversation.id, patch);
      if (res.conversation) onConversationUpdated(res.conversation);
      setRulesOpen(false);
      onToast("会话设置已保存");
    } catch (e) {
      onToast("保存失败：" + (e instanceof Error ? e.message : "异常"));
    }
  }

  function jumpTo(id: number) {
    const idx = messages.findIndex((m) => m.id === id);
    if (idx >= 0) {
      const needed = messages.length - idx;
      if (needed > visibleCount) {
        setVisibleCount(needed + 5);
        window.setTimeout(() => {
          const el = feedRef.current?.querySelector(`[data-mid="${id}"]`);
          if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
        }, 60);
        return;
      }
    }
    const el = feedRef.current?.querySelector(`[data-mid="${id}"]`);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  const filteredHistory = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    return [...messages]
      .reverse()
      .filter((m) => {
        if (historySender !== "all" && m.sender !== historySender) return false;
        if (!q) return true;
        const senderName = (agentMap[m.sender]?.display_name || m.sender_name || "").toLowerCase();
        return (m.content || "").toLowerCase().includes(q) || senderName.includes(q);
      });
  }, [messages, historyQuery, historySender, agentMap]);

  let lastDate = "";
  let prevSender = "";
  let prevTs = 0;
  let prevReplyTo: number | null = null;
  const lastMsgIdBySender = new Map<string, number>();

  return (
    <div className="main-body">
      <div className="chat-feed" ref={feedRef}>
        {hiddenCount > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              flexWrap: "wrap",
              padding: "4px 0 6px",
            }}
          >
            <button type="button" className="chip-btn" onClick={handleLoadOlder}>
              加载更早消息（还有 {hiddenCount} 条）
            </button>
            <button
              type="button"
              className="chip-btn"
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              onClick={() => setHistoryOpen(true)}
            >
              <History size={11} />
              <span>历史记录</span>
            </button>
          </div>
        )}
        {visibleMessages.length === 0 ? (
          <div className="empty-state">还没有消息，发第一句话开启这段对话吧。</div>
        ) : (
          visibleMessages.map((m) => {
            const d = new Date(m.created_at || Date.now());
            const dKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
            const showDate = dKey !== lastDate;
            if (showDate) {
              lastDate = dKey;
              prevSender = "";
              prevReplyTo = null;
            }
            const grouped = prevSender === m.sender && m.created_at - prevTs < 180000;
            const refMsg = m.reply_to ? msgMap.get(m.reply_to) : null;
            const isRedundantDmQuote = Boolean(
              conversation.type === "dm" &&
                refMsg &&
                refMsg.sender !== m.sender &&
                lastMsgIdBySender.get(refMsg.sender) === refMsg.id
            );
            const isRepeatedBurstQuote = Boolean(
              m.reply_to && prevSender === m.sender && prevReplyTo === m.reply_to
            );
            const showQuoteBox = Boolean(m.reply_to && !isRedundantDmQuote && !isRepeatedBurstQuote);
            prevSender = m.sender;
            prevTs = m.created_at;
            prevReplyTo = m.reply_to;
            lastMsgIdBySender.set(m.sender, m.id);

            const isMe = m.sender === "human";
            const profile = agentMap[m.sender];
            const displayName = profile?.display_name || m.sender_name || m.sender;
            const isSticker = Boolean(m.media_url && m.media_type === "image" && (m.content || "").startsWith("[表情包"));
            const isPlaceholder = Boolean(
              m.media_url &&
                (m.content === "[图片]" || m.content === "[语音消息]" || isSticker)
            );
            const mediaSrc = m.media_url
              ? m.media_url.startsWith("http") || m.media_url.startsWith("data:")
                ? m.media_url
                : `${api.cfg.apiBase}${m.media_url}`
              : null;

            return (
              <React.Fragment key={m.id}>
                {showDate && <div className="date-pill">{formatDateHeader(m.created_at)}</div>}
                <div className={`msg-row ${isMe ? "me" : "other"}${grouped ? " grouped" : ""}`} data-mid={m.id}>
                  {grouped ? (
                    <div style={{ width: 32, flexShrink: 0 }} />
                  ) : (
                    <Avatar
                      name={displayName}
                      src={profile?.avatar_url}
                      size={32}
                      round
                      accentColor={profile?.accent_color}
                    />
                  )}
                  <div className="msg-col">
                    {!grouped && (
                      <div className="msg-meta">
                        <span className="msg-sender" style={profile?.accent_color && !isMe ? { color: profile.accent_color } : undefined}>
                          {displayName}
                        </span>
                        <span>{d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}</span>
                      </div>
                    )}
                    <div
                      className={`bubble${
                        isSticker
                          ? " sticker-only"
                          : isPlaceholder && m.media_type === "image"
                          ? " media-only"
                          : ""
                      }`}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setCtxMenu({
                          x: Math.min(e.clientX, window.innerWidth - 146),
                          y: Math.min(e.clientY, window.innerHeight - 128),
                          msg: m,
                        });
                      }}
                    >
                      {showQuoteBox && (
                        <div className="quote-box" onClick={() => refMsg && jumpTo(refMsg.id)}>
                          {refMsg
                            ? `${agentMap[refMsg.sender]?.display_name || refMsg.sender_name}：${refMsg.content}`
                            : `引用消息 #${m.reply_to}`}
                        </div>
                      )}
                      {!isPlaceholder && <div>{m.content}</div>}
                      {mediaSrc && m.media_type === "image" && (
                        <img
                          className={isSticker ? "chat-sticker" : "chat-img"}
                          src={mediaSrc}
                          alt={isSticker ? "表情包" : "照片"}
                          loading="lazy"
                          onClick={() => onOpenLightbox(mediaSrc)}
                        />
                      )}
                      {m.media_url && m.media_type === "audio" && (
                        <div className="voice-bar">
                          <button type="button" className="voice-play" onClick={() => playVoice(m)}>
                            {playingId === m.id ? <Pause size={12} /> : <Play size={12} />}
                          </button>
                          <div className="voice-waves">
                            {Array.from({ length: 11 }).map((_, idx) => (
                              <i key={idx} />
                            ))}
                          </div>
                          <span style={{ fontSize: 11 }}>
                            {m.media_duration ? `${Math.max(1, Math.round(m.media_duration))}"` : "语音"}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </React.Fragment>
            );
          })
        )}

        {!conversation.paused && conversation.pending_target && (
          <div className="typing-bar">
            <span className="typing-dots">
              <span />
              <span />
              <span />
            </span>
            <span>
              {agentMap[conversation.pending_target]?.display_name || conversation.pending_target_name || "对方"} 活跃响应中...
            </span>
          </div>
        )}
      </div>

      <footer className="composer">
        {replyTarget && (
          <div className="strip-bar">
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              回复 {agentMap[replyTarget.sender]?.display_name || replyTarget.sender_name}：{replyTarget.content}
            </span>
            <button type="button" className="win-btn" style={{ width: 22, height: 22 }} onClick={() => setReplyTarget(null)}>
              <X size={13} />
            </button>
          </div>
        )}

        {pendingImg && (
          <div className="strip-bar">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <img src={pendingImg.dataUrl} alt="待发" style={{ width: 32, height: 32, borderRadius: 6, objectFit: "cover" }} />
              <span>已选照片（约 {pendingImg.sizeKB} KB）</span>
            </div>
            <button type="button" className="win-btn" style={{ width: 22, height: 22 }} onClick={() => setPendingImg(null)}>
              <X size={13} />
            </button>
          </div>
        )}

        {recording && (
          <div className="strip-bar">
            <span>正在录音 {String(Math.floor(recSec / 60)).padStart(2, "0")}:{String(recSec % 60).padStart(2, "0")}</span>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  recCanceledRef.current = true;
                  recorderRef.current?.stop();
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="btn sm primary"
                onClick={() => {
                  recCanceledRef.current = false;
                  recorderRef.current?.stop();
                }}
              >
                发送
              </button>
            </div>
          </div>
        )}

        <div className="row-between" style={{ gap: 6 }}>
          <div className="mention-bar">
            {conversation.type === "group" &&
              botMembers.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className="chip-btn"
                  onClick={() => {
                    setText((prev) => `@${a.display_name} ${prev}`);
                    inputRef.current?.focus();
                  }}
                >
                  @{a.display_name}
                </button>
              ))}
            {conversation.type === "group" && botMembers.length > 1 && (
              <button
                type="button"
                className="chip-btn"
                onClick={() => {
                  const all = botMembers.map((a) => `@${a.display_name}`).join(" ");
                  setText((prev) => `${all} ${prev}`);
                  inputRef.current?.focus();
                }}
              >
                @全员
              </button>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
            <button
              type="button"
              className="chip-btn"
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              onClick={() => setHistoryOpen(true)}
              title="搜索与浏览全部历史聊天记录"
            >
              <History size={11} />
              <span>记录</span>
            </button>
            <button
              type="button"
              className="chip-btn"
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              onClick={() => setRulesOpen(true)}
              title="编辑当前会话规则"
            >
              <SlidersHorizontal size={11} />
              <span>规则</span>
            </button>
          </div>
        </div>

        <div className="input-row">
          <button
            type="button"
            className={`win-btn${stickerOpen ? " active" : ""}`}
            title="表情包"
            onClick={() => setStickerOpen((prev) => !prev)}
          >
            <Smile size={16} />
          </button>
          <button type="button" className="win-btn" title="发照片" onClick={() => imgInputRef.current?.click()}>
            <ImageIcon size={16} />
          </button>
          <input
            ref={imgInputRef}
            type="file"
            accept="image/*"
            style={{ display: "none" }}
            onChange={(e) => {
              handlePickImage(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            className={`win-btn${recording ? " danger" : ""}`}
            title="录语音"
            onClick={toggleRecord}
          >
            <Mic size={16} />
          </button>

          <textarea
            ref={inputRef}
            className="chat-textarea"
            rows={1}
            placeholder={`在「${conversation.title}」里说点什么...`}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              e.target.style.height = "28px";
              e.target.style.height = Math.min(100, e.target.scrollHeight) + "px";
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            onPaste={(e) => {
              const items = e.clipboardData?.items || [];
              for (const it of items) {
                if (it.type.startsWith("image/")) {
                  const f = it.getAsFile();
                  if (f) {
                    e.preventDefault();
                    handlePickImage(f);
                    break;
                  }
                }
              }
            }}
          />

          <button type="button" className="send-circle" title="发送" onClick={handleSend}>
            <Send size={14} />
          </button>
        </div>
      </footer>

      {stickerOpen && (() => {
        const curGroup =
          stickerGroups.find((g) => g.id === activeStickerGroup) || stickerGroups[0] || null;
        const allGroupObj = stickerGroups.find((g) => g.id === "all") || curGroup;
        const q = stickerSearch.trim().toLowerCase();

        let baseItems = q ? (allGroupObj?.items || []) : (curGroup?.items || []);
        if (q) {
          baseItems = baseItems.filter((st) => {
            const hay = `${st.label} ${(st.tags || []).join(" ")}`.toLowerCase();
            return hay.includes(q);
          });
        } else if (activeStickerTag) {
          baseItems = baseItems.filter((st) => (st.tags || []).includes(activeStickerTag));
        }

        const shownItems = baseItems.slice(0, stickerRenderLimit);
        const hasMore = baseItems.length > shownItems.length;
        const presetTags = curGroup?.tags || [];

        return (
          <section className="sticker-panel">
            <div className="sticker-head">
              <div className="sticker-search-wrap">
                <Search
                  size={12}
                  style={{
                    position: "absolute",
                    left: 9,
                    top: "50%",
                    transform: "translateY(-50%)",
                    color: "var(--text-3)",
                    pointerEvents: "none",
                  }}
                />
                <input
                  className="sticker-search-inp"
                  placeholder="搜标签或关键词（如 亲亲、无语、沙雕）"
                  value={stickerSearch}
                  onChange={(e) => {
                    setStickerSearch(e.target.value);
                    setStickerRenderLimit(60);
                  }}
                />
                {stickerSearch && (
                  <button
                    type="button"
                    className="win-btn"
                    style={{
                      position: "absolute",
                      right: 3,
                      top: "50%",
                      transform: "translateY(-50%)",
                      width: 18,
                      height: 18,
                    }}
                    onClick={() => setStickerSearch("")}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <button
                type="button"
                className="btn sm"
                disabled={uploadingSticker}
                title="导入本地表情"
                onClick={() => stickerInputRef.current?.click()}
              >
                <Plus size={12} />
                <span>{uploadingSticker ? "导入中" : "导入"}</span>
              </button>
              <button
                type="button"
                className="btn sm"
                title="管理表情分组与标签"
                onClick={() => setCatMgrOpen(true)}
              >
                <FolderCog size={12} />
                <span>分组</span>
              </button>
              <button
                type="button"
                className="win-btn"
                style={{ width: 24, height: 24 }}
                onClick={() => setStickerOpen(false)}
              >
                <X size={14} />
              </button>
              <input
                ref={stickerInputRef}
                type="file"
                accept="image/*"
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  handleUploadCustomSticker(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>

            {!q && (
              <div className="sticker-tabs">
                <div className="sticker-tab-group">
                  {stickerGroups.map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      className={`sticker-tab-pill ${curGroup?.id === g.id ? "active" : ""}`}
                      onClick={() => {
                        setActiveStickerGroup(g.id);
                        setActiveStickerTag("");
                        setStickerRenderLimit(60);
                      }}
                    >
                      {g.name} {g.items.length}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {!q && presetTags.length > 0 && (
              <div className="sticker-tag-bar">
                <button
                  type="button"
                  className={`sticker-tag-chip ${!activeStickerTag ? "active" : ""}`}
                  onClick={() => {
                    setActiveStickerTag("");
                    setStickerRenderLimit(60);
                  }}
                >
                  全部
                </button>
                {presetTags.map((tg) => (
                  <button
                    key={tg}
                    type="button"
                    className={`sticker-tag-chip ${activeStickerTag === tg ? "active" : ""}`}
                    onClick={() => {
                      setActiveStickerTag((prev) => (prev === tg ? "" : tg));
                      setStickerRenderLimit(60);
                    }}
                  >
                    {tg}
                  </button>
                ))}
              </div>
            )}

            <div
              className="sticker-grid"
              data-drag-scroll="1"
              onScroll={(e) => {
                const el = e.currentTarget;
                if (hasMore && el.scrollTop + el.clientHeight >= el.scrollHeight - 80) {
                  setStickerRenderLimit((prev) => prev + 60);
                }
              }}
            >
              {!q && curGroup?.id === "custom" && (
                <button
                  type="button"
                  className="sticker-tile"
                  style={{ borderStyle: "dashed", color: "var(--text-3)", gap: 4 }}
                  disabled={uploadingSticker}
                  title="导入本地图片或 GIF 到我的收藏"
                  onClick={() => stickerInputRef.current?.click()}
                >
                  <Plus size={20} />
                  <span style={{ fontSize: 10.5 }}>{uploadingSticker ? "导入中" : "添加"}</span>
                </button>
              )}

              {shownItems.length === 0 && (q || curGroup?.id !== "custom") && (
                <div
                  className="empty-state"
                  style={{ gridColumn: "1 / -1", padding: "26px 10px", fontSize: 12 }}
                >
                  {q ? `没有找到包含「${stickerSearch.trim()}」的表情` : "当前分组暂无表情"}
                </div>
              )}

              {shownItems.map((st) => (
                <div
                  key={st.id}
                  className="sticker-tile"
                  style={sendingStickerId === st.id ? { opacity: 0.55 } : undefined}
                  title={st.tags && st.tags.length > 0 ? `${st.label} [${st.tags.join(" ")}]` : st.label}
                  onClick={() => handleSendLocalSticker(st)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openEditStickerModal(st);
                  }}
                >
                  <img src={st.url} alt={st.label} loading="lazy" />
                  <button
                    type="button"
                    className="sticker-edit-btn"
                    title="修改分组或标签"
                    onClick={(e) => {
                      e.stopPropagation();
                      openEditStickerModal(st);
                    }}
                  >
                    <Tag size={10} />
                  </button>
                  {st.source === "custom" && (
                    <button
                      type="button"
                      className="sticker-del"
                      title="移出本地收藏"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveCustomSticker(st);
                      }}
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>
              ))}

              {hasMore && (
                <button
                  type="button"
                  className="btn sm"
                  style={{ gridColumn: "1 / -1", margin: "4px auto" }}
                  onClick={() => setStickerRenderLimit((prev) => prev + 60)}
                >
                  继续加载（剩余 {baseItems.length - shownItems.length} 张）
                </button>
              )}
            </div>
          </section>
        );
      })()}

      {editingSticker && (
        <div className="modal-mask" onClick={() => setEditingSticker(null)}>
          <div className="modal-card" style={{ maxWidth: 344 }} onClick={(e) => e.stopPropagation()}>
            <div className="row-between">
              <strong>编辑表情分组与标签</strong>
              <button type="button" className="win-btn" onClick={() => setEditingSticker(null)}>
                <X size={15} />
              </button>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <img
                src={editingSticker.url}
                alt={editingSticker.label}
                style={{
                  width: 68,
                  height: 68,
                  objectFit: "contain",
                  borderRadius: 10,
                  background: "var(--bg-card)",
                  border: "1px solid var(--border-1)",
                  padding: 4,
                  flexShrink: 0,
                }}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="card-title" style={{ marginBottom: 4 }}>所属分组</div>
                <select
                  className="sel"
                  value={editStickerCat}
                  onChange={(e) => setEditStickerCat(e.target.value)}
                >
                  {stickerCategories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {(() => {
              const targetCatObj = stickerCategories.find((c) => c.id === editStickerCat);
              const curTagList = editStickerTags
                .split(/[\s,，]+/)
                .map((s) => s.trim())
                .filter(Boolean);
              if (!targetCatObj || targetCatObj.tags.length === 0) return null;
              return (
                <div>
                  <div className="card-title" style={{ marginBottom: 5 }}>快捷点选标签</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                    {targetCatObj.tags.map((tg) => {
                      const active = curTagList.includes(tg);
                      return (
                        <button
                          key={tg}
                          type="button"
                          className={`sticker-tag-chip ${active ? "active" : ""}`}
                          onClick={() => {
                            const next = active
                              ? curTagList.filter((x) => x !== tg)
                              : [...curTagList, tg];
                            setEditStickerTags(next.join(" "));
                          }}
                        >
                          {tg}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            <div>
              <div className="card-title" style={{ marginBottom: 4 }}>自定义标签（空格或逗号分隔）</div>
              <input
                className="inp"
                placeholder="例如：撩骚 亲亲 坏笑"
                value={editStickerTags}
                onChange={(e) => setEditStickerTags(e.target.value)}
              />
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={() => setEditingSticker(null)}>
                取消
              </button>
              <button type="button" className="btn primary" onClick={saveEditStickerModal}>
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {catMgrOpen && (
        <div className="modal-mask" onClick={() => setCatMgrOpen(false)}>
          <div
            className="modal-card"
            style={{ maxWidth: 368, maxHeight: "82vh", overflow: "hidden" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="row-between">
              <strong>表情分组管理</strong>
              <button type="button" className="win-btn" onClick={() => setCatMgrOpen(false)}>
                <X size={15} />
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div className="card-title">新建分组</div>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="inp"
                  style={{ flex: 1 }}
                  placeholder="分组名（如：早晚安）"
                  value={newCatName}
                  onChange={(e) => setNewCatName(e.target.value)}
                />
                <button type="button" className="btn primary" onClick={handleCreateCategory}>
                  新建
                </button>
              </div>
              <input
                className="inp"
                placeholder="预设标签，空格分隔（可选）"
                value={newCatTags}
                onChange={(e) => setNewCatTags(e.target.value)}
              />
            </div>

            <div
              data-drag-scroll="1"
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                paddingRight: 2,
              }}
            >
              {stickerCategories.map((c, idx) => {
                const count = stickerGroups.find((g) => g.id === c.id)?.items.length || 0;
                const isEditing = editingCatId === c.id;
                return (
                  <div key={c.id} className="cat-mgr-row" style={{ flexDirection: "column", alignItems: "stretch" }}>
                    {isEditing ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <input
                          className="inp"
                          value={editCatName}
                          onChange={(e) => setEditCatName(e.target.value)}
                          placeholder="分组名称"
                        />
                        <input
                          className="inp"
                          value={editCatTags}
                          onChange={(e) => setEditCatTags(e.target.value)}
                          placeholder="预设标签，空格分隔"
                        />
                        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                          <button type="button" className="btn sm" onClick={() => setEditingCatId(null)}>
                            取消
                          </button>
                          <button
                            type="button"
                            className="btn sm primary"
                            onClick={() => handleSaveEditCategory(c.id)}
                          >
                            保存
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="row-between" style={{ gap: 6 }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-1)" }}>
                            {c.name} <span style={{ color: "var(--text-3)", fontWeight: 400 }}>（{count}）</span>
                          </div>
                          <div
                            style={{
                              fontSize: 10.5,
                              color: "var(--text-3)",
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                          >
                            {c.tags.join(" / ") || "暂无预设标签"}
                          </div>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="win-btn"
                            style={{ width: 22, height: 22 }}
                            disabled={idx === 0}
                            title="上移"
                            onClick={() => handleMoveCategory(idx, -1)}
                          >
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            className="win-btn"
                            style={{ width: 22, height: 22 }}
                            disabled={idx === stickerCategories.length - 1}
                            title="下移"
                            onClick={() => handleMoveCategory(idx, 1)}
                          >
                            <ArrowDown size={12} />
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            style={{ height: 22, padding: "0 7px" }}
                            onClick={() => {
                              setEditingCatId(c.id);
                              setEditCatName(c.name);
                              setEditCatTags(c.tags.join(" "));
                            }}
                          >
                            编辑
                          </button>
                          {stickerCategories.length > 1 && (
                            <button
                              type="button"
                              className="win-btn"
                              style={{ width: 22, height: 22, color: "var(--danger, #e06c75)" }}
                              title="删除分组（原图不会删除）"
                              onClick={() => handleDeleteCategory(c.id, c.name)}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div style={{ fontSize: 11, color: "var(--text-3)" }}>
              删除分组只移除分类标签，不会删除原图；该分组下的表情会自动归入「杂项」。
            </div>
          </div>
        </div>
      )}

      {ctxMenu && (
        <div className="ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
          <button
            type="button"
            className="ctx-btn"
            onClick={() => {
              setReplyTarget(ctxMenu.msg);
              setCtxMenu(null);
            }}
          >
            <Reply size={13} />
            <span>引用回复</span>
          </button>
          {ctxMenu.msg.media_url && ctxMenu.msg.media_type === "image" && (
            <button
              type="button"
              className="ctx-btn"
              onClick={() => {
                handleCollectMsgImage(ctxMenu.msg);
                setCtxMenu(null);
              }}
            >
              <Smile size={13} />
              <span>添加到表情包</span>
            </button>
          )}
          <button
            type="button"
            className="ctx-btn"
            onClick={() => {
              navigator.clipboard.writeText(ctxMenu.msg.content).then(() => onToast("已复制文字")).catch(() => {});
              setCtxMenu(null);
            }}
          >
            <Copy size={13} />
            <span>复制文字</span>
          </button>
        </div>
      )}

      {rulesOpen && (
        <div className="modal-mask" onClick={() => setRulesOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="row-between">
              <strong>会话设置与规则</strong>
              <button type="button" className="win-btn" onClick={() => setRulesOpen(false)}>
                <X size={15} />
              </button>
            </div>
            {conversation.type === "group" && (
              <>
                <div>
                  <div className="card-title" style={{ marginBottom: 4 }}>群聊名称</div>
                  <input className="inp" value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)} />
                </div>
                <div className="row-between">
                  <span>Agent 自由互回上限（1-8 轮）</span>
                  <input
                    className="inp"
                    type="number"
                    min={1}
                    max={8}
                    style={{ width: 70, textAlign: "center" }}
                    value={maxTurnsDraft}
                    onChange={(e) => setMaxTurnsDraft(parseInt(e.target.value, 10) || 3)}
                  />
                </div>
              </>
            )}
            <div>
              <div className="card-title" style={{ marginBottom: 4 }}>本会话专属规则</div>
              <textarea className="txt" value={rulesDraft} onChange={(e) => setRulesDraft(e.target.value)} />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={() => setRulesOpen(false)}>取消</button>
              <button type="button" className="btn primary" onClick={saveConvSettings}>保存</button>
            </div>
          </div>
        </div>
      )}

      {historyOpen && (
        <div className="modal-mask" onClick={() => setHistoryOpen(false)}>
          <div
            className="modal-card"
            style={{ maxWidth: 376, height: "80vh", maxHeight: "80vh", overflow: "hidden" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="row-between">
              <strong>聊天历史记录（共 {messages.length} 条）</strong>
              <button type="button" className="win-btn" onClick={() => setHistoryOpen(false)}>
                <X size={15} />
              </button>
            </div>

            <div style={{ position: "relative" }}>
              <Search
                size={14}
                style={{
                  position: "absolute",
                  left: 10,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--text-3)",
                  pointerEvents: "none",
                }}
              />
              <input
                className="inp"
                style={{ paddingLeft: 30 }}
                placeholder="搜索关键词或发言人..."
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
              />
            </div>

            <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
              <button
                type="button"
                className="chip-btn"
                style={
                  historySender === "all"
                    ? { background: "var(--accent-soft)", borderColor: "var(--accent-border)", color: "var(--accent)" }
                    : undefined
                }
                onClick={() => setHistorySender("all")}
              >
                全部
              </button>
              <button
                type="button"
                className="chip-btn"
                style={
                  historySender === "human"
                    ? { background: "var(--accent-soft)", borderColor: "var(--accent-border)", color: "var(--accent)" }
                    : undefined
                }
                onClick={() => setHistorySender("human")}
              >
                {agentMap["human"]?.display_name || "我"}
              </button>
              {botMembers.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className="chip-btn"
                  style={
                    historySender === a.id
                      ? { background: "var(--accent-soft)", borderColor: "var(--accent-border)", color: "var(--accent)" }
                      : undefined
                  }
                  onClick={() => setHistorySender(a.id)}
                >
                  {a.display_name}
                </button>
              ))}
            </div>

            <div
              data-drag-scroll="1"
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                paddingRight: 2,
              }}
            >
              {filteredHistory.length === 0 ? (
                <div className="empty-state" style={{ padding: "24px 10px" }}>
                  没有匹配的历史记录
                </div>
              ) : (
                filteredHistory.map((m) => {
                  const sName = agentMap[m.sender]?.display_name || m.sender_name || m.sender;
                  const dt = new Date(m.created_at || Date.now());
                  const timeStr = `${dt.getMonth() + 1}/${dt.getDate()} ${dt.toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    hour12: false,
                  })}`;
                  return (
                    <div
                      key={m.id}
                      onClick={() => {
                        setHistoryOpen(false);
                        jumpTo(m.id);
                      }}
                      style={{
                        padding: "8px 10px",
                        borderRadius: 10,
                        background: "var(--bg-card)",
                        border: "1px solid var(--border-1)",
                        cursor: "pointer",
                        display: "flex",
                        flexDirection: "column",
                        gap: 3,
                      }}
                    >
                      <div className="row-between" style={{ fontSize: 11, color: "var(--text-3)" }}>
                        <span style={{ fontWeight: 600, color: "var(--accent)" }}>{sName}</span>
                        <span>{timeStr}</span>
                      </div>
                      <div
                        style={{
                          fontSize: 12.5,
                          color: "var(--text-1)",
                          lineHeight: 1.45,
                          wordBreak: "break-word",
                          display: "-webkit-box",
                          WebkitLineClamp: 3,
                          WebkitBoxOrient: "vertical",
                          overflow: "hidden",
                        }}
                      >
                        {m.content}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
