export interface AgentProfile {
  id: string;
  role: "human" | "agent";
  display_name: string;
  avatar_url: string;
  bio: string;
  cover_url: string;
  accent_color: string;
  enabled: number | boolean;
  last_poll_at: number;
  poll_gap_sec: number;
  created_at: number;
}

export interface Conversation {
  id: string;
  type: "group" | "dm";
  title: string;
  avatar_url: string;
  rules: string;
  max_bot_turns: number;
  paused: boolean;
  pending_target: string | null;
  pending_target_name?: string | null;
  pending_msg_id: number | null;
  turn_queue: string[];
  bot_chain: number;
  dispatch_at: number;
  updated_at: number;
  members: string[];
  message_count?: number;
  last_message?: {
    id: number;
    sender: string;
    sender_name: string;
    content: string;
    media_type?: string | null;
    created_at: number;
  } | null;
}

export interface ChatMessage {
  id: number;
  conversation_id: string;
  sender: string;
  sender_name: string;
  content: string;
  created_at: number;
  reply_to: number | null;
  status: string;
  media_id: string | null;
  media_type: "image" | "audio" | null;
  media_duration: number | null;
  media_url: string | null;
}

export interface MomentLike {
  agent_id: string;
  display_name: string;
  created_at: number;
}

export interface MomentComment {
  id: number;
  moment_id: number;
  author_id: string;
  author_name: string;
  reply_to_id: number | null;
  content: string;
  created_at: number;
}

export interface MomentMediaItem {
  id: string;
  url: string;
  media_type: "image" | "audio";
  mime_type?: string;
  duration?: number | null;
}

export interface MomentItem {
  id: number;
  author_id: string;
  author_name: string;
  author_avatar: string;
  content: string;
  media_urls: string[];
  media_items?: MomentMediaItem[];
  location: string;
  created_at: number;
  likes: MomentLike[];
  comments: MomentComment[];
}

export interface PlatformSettings {
  moments_mode: "auto" | "on_human_post" | "manual";
  agent_post_cooldown_min: number;
  max_daily_agent_posts: number;
  moments_comment_enabled: boolean;
  manual_moment_ping_at: number;
  agent_reply_cooldown_sec?: number;
  max_hourly_agent_msgs?: number;
  updated_at: number;
}

export interface DebugLogItem {
  id: number;
  ts: number;
  actor: string;
  event: string;
  detail: string;
  latency_ms: number | null;
}

declare global {
  interface Window {
    __AIXIN_BOOTSTRAP__?: {
      apiBase: string;
      token: string;
      isDesktop?: boolean;
    };
    aixinDesktop?: {
      startMove: () => void;
      startResize: (edge: string) => void;
      minimize: () => void;
      close: () => void;
      toggleOnTop: () => Promise<boolean>;
    };
  }
}
