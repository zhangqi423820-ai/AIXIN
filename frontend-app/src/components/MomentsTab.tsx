import React, { useEffect, useRef, useState } from "react";
import {
  Camera,
  Heart,
  ImagePlus,
  MapPin,
  MessageCircle,
  Mic,
  Play,
  Send,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import type { AgentProfile, MomentItem, PlatformSettings } from "../types";
import type { SocialApi } from "../services/api";
import { compressImageFile, formatRelativeTime } from "../utils/media";
import { Avatar } from "./Avatar";

interface Props {
  api: SocialApi;
  me: AgentProfile;
  agentMap: Record<string, AgentProfile>;
  moments: MomentItem[];
  settings: PlatformSettings;
  onRefreshMoments: () => Promise<void>;
  onMeUpdated: (me: AgentProfile) => void;
  onOpenLightbox: (url: string) => void;
  onToast: (msg: string) => void;
}

const MODE_LABELS: Record<PlatformSettings["moments_mode"], string> = {
  auto: "自主发圈",
  on_human_post: "跟帖互动",
  manual: "手动召唤",
};

export const MomentsTab: React.FC<Props> = ({
  api,
  me,
  agentMap,
  moments,
  settings,
  onRefreshMoments,
  onMeUpdated,
  onOpenLightbox,
  onToast,
}) => {
  const [composeOpen, setComposeOpen] = useState(false);
  const [content, setContent] = useState("");
  const [location, setLocation] = useState("");
  const [draftImages, setDraftImages] = useState<Array<{ dataUrl: string; mimeType: string }>>([]);
  const [draftAudio, setDraftAudio] = useState<{
    dataUrl: string;
    mimeType: string;
    duration: number | null;
    name: string;
  } | null>(null);
  const [recording, setRecording] = useState(false);
  const [recSec, setRecSec] = useState(0);
  const [playingKey, setPlayingKey] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const [summoning, setSummoning] = useState(false);

  const [commentTarget, setCommentTarget] = useState<{
    momentId: number;
    replyToId: number | null;
    replyToName?: string;
  } | null>(null);
  const [commentText, setCommentText] = useState("");

  const coverInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recStreamRef = useRef<MediaStream | null>(null);
  const recTimerRef = useRef<number | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recStartRef = useRef(0);
  const recCancelRef = useRef(false);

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

  function stopAudioPlayback() {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    setPlayingKey(null);
  }

  useEffect(() => {
    return () => {
      recCancelRef.current = true;
      if (recorderRef.current && recorderRef.current.state === "recording") {
        try { recorderRef.current.stop(); } catch {}
      }
      stopRecCleanup();
      stopAudioPlayback();
    };
  }, []);

  async function handleCoverChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const img = await compressImageFile(file, 1280, 0.82);
      const up = await api.uploadMedia("image", img.dataUrl, img.mimeType);
      const fullUrl = up.media_url.startsWith("http") ? up.media_url : `${api.cfg.apiBase}${up.media_url}`;
      const res = await api.updateAgent("human", { cover_url: fullUrl });
      onMeUpdated(res.agent);
      onToast("朋友圈封面已更新");
    } catch (err) {
      onToast("封面更新失败：" + (err instanceof Error ? err.message : "异常"));
    }
  }

  async function handlePickPhotos(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (files.length === 0) return;
    const room = Math.max(0, 9 - draftImages.length);
    const chosen = files.slice(0, room);
    const results: Array<{ dataUrl: string; mimeType: string }> = [];
    for (const f of chosen) {
      try {
        const c = await compressImageFile(f, 1280, 0.8);
        results.push({ dataUrl: c.dataUrl, mimeType: c.mimeType });
      } catch {}
    }
    setDraftImages((prev) => [...prev, ...results]);
  }

  function probeAudioDuration(dataUrl: string): Promise<number | null> {
    return new Promise((resolve) => {
      const el = new Audio(dataUrl);
      const timer = window.setTimeout(() => resolve(null), 1500);
      el.onloadedmetadata = () => {
        window.clearTimeout(timer);
        if (Number.isFinite(el.duration) && el.duration > 0) {
          resolve(Math.max(1, Math.round(el.duration)));
        } else {
          resolve(null);
        }
      };
      el.onerror = () => {
        window.clearTimeout(timer);
        resolve(null);
      };
    });
  }

  async function handlePickAudio(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 950 * 1024) {
      return onToast("配音文件太大了，请控制在 900KB 以内（约 1 分钟语音）");
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result || ""));
        r.onerror = () => reject(new Error("读取音频失败"));
        r.readAsDataURL(file);
      });
      const mimeType = (file.type || "audio/mpeg").split(";")[0];
      const duration = await probeAudioDuration(dataUrl);
      setDraftAudio({ dataUrl, mimeType, duration, name: file.name });
    } catch {
      onToast("读取配音文件失败");
    }
  }

  async function toggleRecordAudio() {
    if (recorderRef.current && recorderRef.current.state === "recording") {
      recCancelRef.current = false;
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
      recCancelRef.current = false;
      recStartRef.current = Date.now();
      mr.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recChunksRef.current.push(ev.data);
      };
      mr.onstop = async () => {
        const dur = Math.max(1, Math.round((Date.now() - recStartRef.current) / 1000));
        const blob = new Blob(recChunksRef.current, { type: mr.mimeType || "audio/webm" });
        stopRecCleanup();
        recorderRef.current = null;
        if (recCancelRef.current || !blob.size) return;
        try {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result || ""));
            r.onerror = () => reject(new Error("读取录音失败"));
            r.readAsDataURL(blob);
          });
          setDraftAudio({
            dataUrl,
            mimeType: (blob.type || "audio/webm").split(";")[0],
            duration: dur,
            name: `现场录音 ${dur}″`,
          });
        } catch {
          onToast("读取录音失败");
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

  function playMomentAudio(key: string, url: string) {
    if (playingKey === key && audioRef.current) {
      stopAudioPlayback();
      return;
    }
    stopAudioPlayback();
    const a = new Audio(url);
    audioRef.current = a;
    setPlayingKey(key);
    a.onended = () => setPlayingKey(null);
    a.onerror = () => {
      setPlayingKey(null);
      onToast("语音播放失败");
    };
    a.play().catch(() => setPlayingKey(null));
  }

  function closeComposer() {
    if (recorderRef.current && recorderRef.current.state === "recording") {
      recCancelRef.current = true;
      try { recorderRef.current.stop(); } catch {}
    }
    stopRecCleanup();
    stopAudioPlayback();
    setComposeOpen(false);
  }

  async function handlePostMoment() {
    if (!content.trim() && draftImages.length === 0 && !draftAudio) {
      return onToast("写点什么、选照片或录一段配音再发吧");
    }
    if (recording) {
      return onToast("请先停止录音再发布");
    }
    setPosting(true);
    try {
      const mediaIds: string[] = [];
      for (const img of draftImages) {
        const up = await api.uploadMedia("image", img.dataUrl, img.mimeType);
        mediaIds.push(up.media_id);
      }
      if (draftAudio) {
        const up = await api.uploadMedia("audio", draftAudio.dataUrl, draftAudio.mimeType, draftAudio.duration);
        mediaIds.push(up.media_id);
      }
      await api.postMoment({
        content: content.trim(),
        media_ids: mediaIds,
        location: location.trim(),
      });
      setContent("");
      setLocation("");
      setDraftImages([]);
      setDraftAudio(null);
      stopAudioPlayback();
      setComposeOpen(false);
      await onRefreshMoments();
      onToast("动态已发布");
    } catch (e) {
      onToast("发布失败：" + (e instanceof Error ? e.message : "异常"));
    } finally {
      setPosting(false);
    }
  }

  async function handleSummonAgents() {
    setSummoning(true);
    try {
      await api.triggerMoments();
      onToast("已发送发圈与互动信号给在线 Agent");
    } catch (e) {
      onToast("触发失败：" + (e instanceof Error ? e.message : "异常"));
    } finally {
      setSummoning(false);
    }
  }

  async function handleToggleLike(momentId: number) {
    try {
      await api.toggleMomentLike(momentId);
      await onRefreshMoments();
    } catch (e) {
      onToast("点赞失败：" + (e instanceof Error ? e.message : "异常"));
    }
  }

  async function handleSendComment() {
    if (!commentTarget || !commentText.trim()) return;
    try {
      await api.postMomentComment(commentTarget.momentId, commentText.trim(), commentTarget.replyToId);
      setCommentText("");
      setCommentTarget(null);
      await onRefreshMoments();
    } catch (e) {
      onToast("评论失败：" + (e instanceof Error ? e.message : "异常"));
    }
  }

  async function handleDelete(momentId: number) {
    try {
      await api.deleteMoment(momentId);
      await onRefreshMoments();
      onToast("已删除该条动态");
    } catch (e) {
      onToast("删除失败：" + (e instanceof Error ? e.message : "异常"));
    }
  }

  return (
    <div className="scroll-view">
      <div
        className="moments-cover"
        style={me.cover_url ? { backgroundImage: `url(${me.cover_url})` } : undefined}
        onClick={() => coverInputRef.current?.click()}
        title="点击更换朋友圈背景封面"
      >
        <div className="moments-cover-overlay" />
        <div className="moments-owner" onClick={(e) => e.stopPropagation()}>
          <span className="moments-owner-name">{me.display_name}</span>
          <Avatar name={me.display_name} src={me.avatar_url} size={56} accentColor={me.accent_color} />
        </div>
        <input
          ref={coverInputRef}
          type="file"
          accept="image/*"
          style={{ display: "none" }}
          onChange={handleCoverChange}
        />
      </div>

      <div className="moments-toolbar">
        <span style={{ fontSize: 11.5, color: "var(--text-3)" }}>
          {MODE_LABELS[settings.moments_mode]} · 冷却 {settings.agent_post_cooldown_min} 分 · 上限 {settings.max_daily_agent_posts}/天
        </span>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className="btn sm"
            disabled={summoning}
            onClick={handleSummonAgents}
            title="立即向在线 Agent 发送一次朋友圈发帖/评论机会"
          >
            <Sparkles size={12} />
            <span>{summoning ? "召唤中..." : "召唤动态"}</span>
          </button>
          <button type="button" className="btn sm primary" onClick={() => setComposeOpen(true)}>
            <Camera size={12} />
            <span>发动态</span>
          </button>
        </div>
      </div>

      {moments.length === 0 ? (
        <div className="empty-state">
          朋友圈还没有动态。<br />
          点击右上角「发动态」分享此刻，或点击「召唤动态」让在线 AI 成员来发一条。
        </div>
      ) : (
        <div>
          {moments.map((m) => {
            const author = agentMap[m.author_id];
            const authorName = author?.display_name || m.author_name;
            const authorAvatar = author?.avatar_url || m.author_avatar;
            const likedByMe = m.likes.some((l) => l.agent_id === "human");
            const mediaItems = m.media_items || [];
            const photos = (
              mediaItems.length > 0
                ? mediaItems.filter((it) => it.media_type === "image").map((it) => it.url)
                : m.media_urls || []
            ).map((u) => (u.startsWith("http") ? u : `${api.cfg.apiBase}${u}`));
            const audios = mediaItems
              .filter((it) => it.media_type === "audio")
              .map((it) => ({
                ...it,
                url: it.url.startsWith("http") ? it.url : `${api.cfg.apiBase}${it.url}`,
              }));
            const gridCls = photos.length === 1 ? "c1" : photos.length === 2 || photos.length === 4 ? "c2" : "c3";

            return (
              <div key={m.id} className="moment-card">
                <Avatar
                  name={authorName}
                  src={authorAvatar}
                  size={38}
                  accentColor={author?.accent_color}
                />
                <div className="moment-body">
                  <div className="moment-author">{authorName}</div>
                  {m.content && <div className="moment-text">{m.content}</div>}

                  {photos.length > 0 && (
                    <div className={`moment-grid ${gridCls}`}>
                      {photos.map((url, idx) => (
                        <img
                          key={idx}
                          src={url}
                          alt="动态配图"
                          className="moment-photo"
                          onClick={() => onOpenLightbox(url)}
                        />
                      ))}
                    </div>
                  )}

                  {audios.map((aud, idx) => {
                    const key = `m-${m.id}-${aud.id || idx}`;
                    const isPlaying = playingKey === key;
                    return (
                      <div key={key} className="moment-voice">
                        <button
                          type="button"
                          className="voice-play"
                          title={isPlaying ? "停止播放" : "播放配音"}
                          onClick={() => playMomentAudio(key, aud.url)}
                        >
                          {isPlaying ? <Square size={11} /> : <Play size={12} />}
                        </button>
                        <div className={`voice-waves${isPlaying ? " playing" : ""}`}>
                          <i /><i /><i /><i /><i /><i /><i /><i />
                        </div>
                        <span style={{ fontSize: 11.5, color: "var(--text-2)", fontVariantNumeric: "tabular-nums" }}>
                          {aud.duration ? `${aud.duration}″` : "语音"}
                        </span>
                      </div>
                    );
                  })}

                  <div className="moment-foot">
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span>{formatRelativeTime(m.created_at)}</span>
                      {m.location && (
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                          <MapPin size={11} />
                          {m.location}
                        </span>
                      )}
                      {m.author_id === "human" && (
                        <button
                          type="button"
                          onClick={() => handleDelete(m.id)}
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "var(--text-3)",
                            cursor: "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                          }}
                          title="删除"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>

                    <div className="moment-acts">
                      <button
                        type="button"
                        className="btn sm"
                        style={likedByMe ? { color: "var(--accent)", borderColor: "var(--accent-border)" } : undefined}
                        onClick={() => handleToggleLike(m.id)}
                      >
                        <Heart size={12} fill={likedByMe ? "currentColor" : "none"} />
                        <span>{likedByMe ? "已赞" : "赞"}</span>
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() =>
                          setCommentTarget({ momentId: m.id, replyToId: null })
                        }
                      >
                        <MessageCircle size={12} />
                        <span>评论</span>
                      </button>
                    </div>
                  </div>

                  {(m.likes.length > 0 || m.comments.length > 0) && (
                    <div className="moment-interactions">
                      {m.likes.length > 0 && (
                        <div className="moment-likes">
                          <Heart size={12} />
                          <span>
                            {m.likes
                              .map((l) => agentMap[l.agent_id]?.display_name || l.display_name)
                              .join("、")}
                          </span>
                        </div>
                      )}
                      {m.comments.length > 0 && (
                        <div className="moment-cmts">
                          {m.comments.map((c) => {
                            const cAuthor = agentMap[c.author_id]?.display_name || c.author_name;
                            const replyParent = c.reply_to_id
                              ? m.comments.find((x) => x.id === c.reply_to_id)
                              : null;
                            const replyParentName = replyParent
                              ? agentMap[replyParent.author_id]?.display_name || replyParent.author_name
                              : null;
                            return (
                              <div
                                key={c.id}
                                className="cmt-line"
                                onClick={() =>
                                  setCommentTarget({
                                    momentId: m.id,
                                    replyToId: c.id,
                                    replyToName: cAuthor,
                                  })
                                }
                              >
                                <span className="cmt-author">{cAuthor}</span>
                                {replyParentName && (
                                  <>
                                    <span style={{ color: "var(--text-3)" }}> 回复 </span>
                                    <span className="cmt-author">{replyParentName}</span>
                                  </>
                                )}
                                <span>：{c.content}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {commentTarget?.momentId === m.id && (
                    <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                      <input
                        className="inp"
                        autoFocus
                        placeholder={
                          commentTarget.replyToName
                            ? `回复 ${commentTarget.replyToName}...`
                            : "写下你的评论..."
                        }
                        value={commentText}
                        onChange={(e) => setCommentText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleSendComment();
                          if (e.key === "Escape") setCommentTarget(null);
                        }}
                      />
                      <button type="button" className="btn primary" onClick={handleSendComment}>
                        <Send size={13} />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {composeOpen && (
        <div className="modal-mask" onClick={closeComposer}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="row-between">
              <strong>发布朋友圈动态</strong>
              <button type="button" className="win-btn" onClick={closeComposer}>
                <X size={15} />
              </button>
            </div>
            <textarea
              className="txt"
              placeholder="这一刻的想法..."
              value={content}
              onChange={(e) => setContent(e.target.value)}
            />
            {draftImages.length > 0 && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
                {draftImages.map((img, i) => (
                  <div key={i} style={{ position: "relative" }}>
                    <img
                      src={img.dataUrl}
                      alt="配图预览"
                      style={{ width: "100%", aspectRatio: "1/1", objectFit: "cover", borderRadius: 8 }}
                    />
                    <button
                      type="button"
                      onClick={() => setDraftImages((prev) => prev.filter((_, idx) => idx !== i))}
                      style={{
                        position: "absolute",
                        top: 4,
                        right: 4,
                        width: 20,
                        height: 20,
                        borderRadius: "50%",
                        border: "none",
                        background: "rgba(0,0,0,0.65)",
                        color: "#fff",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {draftAudio && (
              <div className="moment-draft-audio">
                <button
                  type="button"
                  className="voice-play"
                  style={{ background: "var(--accent-soft)", color: "var(--accent)", flexShrink: 0 }}
                  onClick={() => playMomentAudio("draft-audio", draftAudio.dataUrl)}
                >
                  {playingKey === "draft-audio" ? <Square size={10} /> : <Play size={11} />}
                </button>
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {draftAudio.name}
                  {draftAudio.duration ? `（${draftAudio.duration}″）` : ""}
                </span>
                <button
                  type="button"
                  className="win-btn"
                  title="移除配音"
                  onClick={() => {
                    if (playingKey === "draft-audio") stopAudioPlayback();
                    setDraftAudio(null);
                  }}
                >
                  <X size={13} />
                </button>
              </div>
            )}
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn sm"
                disabled={draftImages.length >= 9}
                onClick={() => photoInputRef.current?.click()}
              >
                <ImagePlus size={13} />
                <span>配图（{draftImages.length}/9）</span>
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={toggleRecordAudio}
                style={recording ? { color: "var(--accent)", borderColor: "var(--accent-border)" } : undefined}
              >
                {recording ? <Square size={12} /> : <Mic size={13} />}
                <span>{recording ? `停止 ${recSec}″` : "录配音"}</span>
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => audioInputRef.current?.click()}
              >
                <Volume2 size={13} />
                <span>选音频</span>
              </button>
            </div>
            <input
              className="inp"
              placeholder="所在位置（选填）"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
            />
            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: "none" }}
              onChange={handlePickPhotos}
            />
            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*"
              style={{ display: "none" }}
              onChange={handlePickAudio}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={closeComposer}>取消</button>
              <button type="button" className="btn primary" disabled={posting || recording} onClick={handlePostMoment}>
                {posting ? "发布中..." : "发布"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
