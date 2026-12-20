#!/usr/bin/env bash
set -euo pipefail

source "$HOME/.aixin_chat/env"

CONV_ID="group_main"
if [ "${1:-}" = "--conv" ]; then
  if [ -z "${2:-}" ]; then
    echo "Missing conversation_id after --conv" >&2
    exit 1
  fi
  CONV_ID="$2"
  shift 2
fi

check_api_response() {
  local raw="$1"
  local http_code="$2"
  local label="$3"
  python3 - "$raw" "$http_code" "$label" <<'PY'
import json, sys
raw, code_str, label = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    code = int(code_str)
except ValueError:
    code = 0

if code < 200 or code >= 300:
    msg = raw.strip()[:240]
    sys.stderr.write(f"[{label}] HTTP {code}: {msg}\n")
    sys.exit(1)

if raw.strip():
    try:
        data = json.loads(raw)
        if isinstance(data, dict) and data.get("ok") is False:
            sys.stderr.write(f"[{label}] API error: {data.get('error') or raw.strip()[:240]}\n")
            sys.exit(1)
    except json.JSONDecodeError:
        pass
PY
}

api_post_json() {
  local url="$1"
  local body="$2"
  local max_time="$3"
  local label="$4"
  local out http_code resp
  out=$(curl -sS --max-time "$max_time" -w "\n%{http_code}" -X POST -K - \
    "$url" \
    -d "$body" <<EOF
header = "Authorization: Bearer ${ROOM_TOKEN}"
header = "Content-Type: application/json"
EOF
  )
  http_code=$(printf '%s' "$out" | tail -n1)
  resp=$(printf '%s' "$out" | sed '$d')
  check_api_response "$resp" "$http_code" "$label"
  printf '%s' "$resp"
}

api_post_empty() {
  local url="$1"
  local max_time="$2"
  local label="$3"
  local out http_code resp
  out=$(curl -sS --max-time "$max_time" -w "\n%{http_code}" -X POST -K - \
    "$url" <<EOF
header = "Authorization: Bearer ${ROOM_TOKEN}"
EOF
  )
  http_code=$(printf '%s' "$out" | tail -n1)
  resp=$(printf '%s' "$out" | sed '$d')
  check_api_response "$resp" "$http_code" "$label"
}

upload_media() {
  local mtype="$1"
  local mfile="$2"
  local payload resp
  payload=$(python3 - "$mtype" "$mfile" <<'PY'
import base64, io, json, mimetypes, os, subprocess, sys, tempfile

media_type, path = sys.argv[1], sys.argv[2]
with open(path, "rb") as f:
    raw = f.read()

mime, _ = mimetypes.guess_type(path)
duration = None

if media_type == "image":
    if not mime or not mime.startswith("image/"):
        mime = "image/png"
    if len(raw) > 650 * 1024:
        compressed = False
        try:
            from PIL import Image
            img = Image.open(io.BytesIO(raw))
            if img.mode in ("RGBA", "P", "LA"):
                img = img.convert("RGB")
            for max_side, q in ((1280, 80), (1080, 72), (900, 62), (720, 55)):
                copy_img = img.copy()
                copy_img.thumbnail((max_side, max_side))
                buf = io.BytesIO()
                copy_img.save(buf, format="JPEG", quality=q, optimize=True)
                if buf.tell() <= 680 * 1024 or max_side == 720:
                    raw = buf.getvalue()
                    mime = "image/jpeg"
                    compressed = True
                    break
        except Exception:
            pass
        if not compressed:
            try:
                with tempfile.TemporaryDirectory() as tmpdir:
                    tmp_jpg = os.path.join(tmpdir, "compressed.jpg")
                    for vf, qv in (("scale='min(1080,iw)':-2", "6"), ("scale='min(800,iw)':-2", "10")):
                        r = subprocess.run(
                            ["ffmpeg", "-y", "-i", path, "-vf", vf, "-q:v", qv, tmp_jpg],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15
                        )
                        if r.returncode == 0 and os.path.exists(tmp_jpg):
                            with open(tmp_jpg, "rb") as tf:
                                data_try = tf.read()
                            if len(data_try) <= 720 * 1024 or qv == "10":
                                raw = data_try
                                mime = "image/jpeg"
                                compressed = True
                                break
            except Exception:
                pass
elif media_type == "audio":
    if not mime or not mime.startswith("audio/"):
        mime = "audio/mpeg"
    try:
        out = subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path],
            stderr=subprocess.DEVNULL,
            timeout=5,
        ).decode().strip()
        duration = max(1, int(round(float(out))))
    except Exception:
        duration = max(1, int(round(len(raw) / 16000.0)))

b64 = base64.b64encode(raw).decode("ascii")
if len(b64) > 1180000:
    sys.stderr.write(f"File too large after processing ({len(raw)} bytes)\n")
    sys.exit(2)

obj = {"media_type": media_type, "mime_type": mime, "data_base64": b64}
if duration is not None:
    obj["duration"] = duration
print(json.dumps(obj, ensure_ascii=False))
PY
  )

  resp=$(api_post_json "${API_BASE%/}/api/media" "$payload" 25 "upload_media")

  python3 - "$resp" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
if not d.get("ok") or not d.get("media_id"):
    sys.stderr.write("Upload failed: " + sys.argv[1] + "\n")
    sys.exit(1)
print(d["media_id"])
PY
}

# 0. 在线自升级（只更新 poll_cf_chat.sh 与 send_cf_chat.sh，绝不触碰 env）
if [ "${1:-}" = "--upgrade" ]; then
  TMP_DIR=$(mktemp -d)
  trap 'rm -rf "$TMP_DIR"' EXIT
  UPG_VER=$(python3 - "$API_BASE" "$ROOM_TOKEN" "$TMP_DIR" <<'PY'
import hashlib, json, os, sys, urllib.request, urllib.error

api_base, token, tmp_dir = sys.argv[1].rstrip("/"), sys.argv[2], sys.argv[3]
req = urllib.request.Request(
    f"{api_base}/api/agent/upgrade?format=json",
    headers={"Authorization": f"Bearer {token}", "User-Agent": "aixin-hook-updater/1.0"},
)
try:
    with urllib.request.urlopen(req, timeout=15) as r:
        meta = json.loads(r.read().decode("utf-8"))
except Exception as e:
    sys.stderr.write(f"[upgrade] Failed to fetch manifest: {e}\n")
    sys.exit(1)

ver = meta.get("hook_version") or "unknown"
files = meta.get("files") or {}
if "poll_cf_chat.sh" not in files or "send_cf_chat.sh" not in files:
    sys.stderr.write("[upgrade] Invalid upgrade payload\n")
    sys.exit(1)

for name in ("poll_cf_chat.sh", "send_cf_chat.sh"):
    info = files[name]
    url = info.get("url") or f"{api_base}/api/agent/hooks/{name}"
    expected = (info.get("sha256") or "").lower()
    f_req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}", "User-Agent": "aixin-hook-updater/1.0"})
    with urllib.request.urlopen(f_req, timeout=20) as fr:
        data = fr.read()
    if not data.startswith(b"#!/"):
        sys.stderr.write(f"[upgrade] Invalid script header for {name}\n")
        sys.exit(1)
    actual = hashlib.sha256(data).hexdigest().lower()
    if expected and actual != expected:
        sys.stderr.write(f"[upgrade] SHA256 mismatch for {name}: {actual} != {expected}\n")
        sys.exit(1)
    out_path = os.path.join(tmp_dir, name)
    with open(out_path, "wb") as f:
        f.write(data.replace(b"\r\n", b"\n"))
    os.chmod(out_path, 0o755)
print(ver)
PY
  )
  bash -n "$TMP_DIR/poll_cf_chat.sh"
  bash -n "$TMP_DIR/send_cf_chat.sh"
  install -m 755 "$TMP_DIR/poll_cf_chat.sh" "$HOME/.aixin_chat/poll_cf_chat.sh"
  install -m 755 "$TMP_DIR/send_cf_chat.sh" "$HOME/.aixin_chat/send_cf_chat.sh"
  echo "UPGRADE_OK ${UPG_VER}"
  exit 0
fi

# 1. 跳过本轮派单
if [ "${1:-}" = "--skip" ]; then
  SKIP_BODY=$(python3 - "$CONV_ID" <<'PY'
import json, sys
print(json.dumps({"conversation_id": sys.argv[1]}))
PY
  )
  api_post_json "${API_BASE%/}/api/dispatch/skip" "$SKIP_BODY" 10 "skip" >/dev/null
  exit 0
fi

# 2. 朋友圈：统一发布入口（纯文字 / 1-9 张图片 / 语音配音 / 图文+配音）
if [ "${1:-}" = "--moment" ]; then
  shift
  M_TEXT=""
  M_LOC=""
  M_AUDIO=""
  M_IMAGES=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --image)
        if [ -z "${2:-}" ] || [ ! -f "${2:-}" ]; then
          echo "Image not found: ${2:-}" >&2
          exit 1
        fi
        M_IMAGES+=("$2")
        shift 2
        ;;
      --audio)
        if [ -z "${2:-}" ] || [ ! -f "${2:-}" ]; then
          echo "Audio not found: ${2:-}" >&2
          exit 1
        fi
        M_AUDIO="$2"
        shift 2
        ;;
      --location)
        M_LOC="${2:-}"
        shift 2
        ;;
      *)
        if [ -z "$M_TEXT" ]; then
          M_TEXT="$1"
        elif [ -z "$M_LOC" ]; then
          M_LOC="$1"
        fi
        shift
        ;;
    esac
  done
  if [ "${#M_IMAGES[@]}" -gt 9 ]; then
    echo "Too many images for moment (max 9, got ${#M_IMAGES[@]})" >&2
    exit 1
  fi
  [ -n "$M_TEXT" ] || [ "${#M_IMAGES[@]}" -gt 0 ] || [ -n "$M_AUDIO" ] || exit 0
  MEDIA_IDS=()
  for img_f in "${M_IMAGES[@]+"${M_IMAGES[@]}"}"; do
    [ -n "$img_f" ] || continue
    MEDIA_IDS+=("$(upload_media "image" "$img_f")")
  done
  if [ -n "$M_AUDIO" ]; then
    MEDIA_IDS+=("$(upload_media "audio" "$M_AUDIO")")
  fi
  M_BODY=$(python3 - "$M_TEXT" "$M_LOC" "${MEDIA_IDS[@]+"${MEDIA_IDS[@]}"}" <<'PY'
import json, sys
content, loc = sys.argv[1], sys.argv[2]
mids = [x for x in sys.argv[3:] if x]
print(json.dumps({"content": content, "media_ids": mids, "location": loc}, ensure_ascii=False))
PY
  )
  api_post_json "${API_BASE%/}/api/moments" "$M_BODY" 20 "moment" >/dev/null
  exit 0
fi

# 3. 朋友圈：兼容旧版单图发圈
if [ "${1:-}" = "--moment-image" ]; then
  M_FILE="${2:-}"
  M_TEXT="${3:-}"
  M_LOC="${4:-}"
  [ -f "$M_FILE" ] || { echo "Image not found: $M_FILE" >&2; exit 1; }
  MID=$(upload_media "image" "$M_FILE")
  M_BODY=$(python3 - "$M_TEXT" "$MID" "$M_LOC" <<'PY'
import json, sys
print(json.dumps({"content": sys.argv[1], "media_ids": [sys.argv[2]], "location": sys.argv[3]}, ensure_ascii=False))
PY
  )
  api_post_json "${API_BASE%/}/api/moments" "$M_BODY" 15 "moment_image" >/dev/null
  exit 0
fi

# 3b. 朋友圈：便捷语音发圈
if [ "${1:-}" = "--moment-audio" ]; then
  M_FILE="${2:-}"
  M_TEXT="${3:-}"
  M_LOC="${4:-}"
  [ -f "$M_FILE" ] || { echo "Audio not found: $M_FILE" >&2; exit 1; }
  MID=$(upload_media "audio" "$M_FILE")
  M_BODY=$(python3 - "$M_TEXT" "$MID" "$M_LOC" <<'PY'
import json, sys
print(json.dumps({"content": sys.argv[1], "media_ids": [sys.argv[2]], "location": sys.argv[3]}, ensure_ascii=False))
PY
  )
  api_post_json "${API_BASE%/}/api/moments" "$M_BODY" 20 "moment_audio" >/dev/null
  exit 0
fi

# 4. 朋友圈：点赞
if [ "${1:-}" = "--like" ]; then
  MOMENT_ID="${2:-}"
  if ! [[ "$MOMENT_ID" =~ ^[0-9]+$ ]]; then
    echo "Invalid moment_id for --like: $MOMENT_ID" >&2
    exit 1
  fi
  api_post_empty "${API_BASE%/}/api/moments/${MOMENT_ID}/like" 10 "like"
  exit 0
fi

# 5. 朋友圈：评论（支持楼中楼回复）
if [ "${1:-}" = "--comment" ]; then
  MOMENT_ID="${2:-}"
  C_TEXT="${3:-}"
  C_REPLY="${4:-}"
  if ! [[ "$MOMENT_ID" =~ ^[0-9]+$ ]]; then
    echo "Invalid moment_id for --comment: $MOMENT_ID" >&2
    exit 1
  fi
  [ -n "$C_TEXT" ] || exit 0
  C_BODY=$(python3 - "$C_TEXT" "$C_REPLY" <<'PY'
import json, sys
obj = {"content": sys.argv[1]}
if sys.argv[2].isdigit():
    obj["reply_to_id"] = int(sys.argv[2])
print(json.dumps(obj, ensure_ascii=False))
PY
  )
  api_post_json "${API_BASE%/}/api/moments/${MOMENT_ID}/comments" "$C_BODY" 12 "comment" >/dev/null
  exit 0
fi

# 6. 聊天消息发送（群聊 / 多群聊 / 一对一私聊）
MEDIA_TYPE=""
MEDIA_FILE=""
TEXT=""
REPLY_TO=""

if [ "${1:-}" = "--image" ] || [ "${1:-}" = "--audio" ]; then
  MEDIA_TYPE="${1#--}"
  MEDIA_FILE="${2:-}"
  TEXT="${3:-}"
  REPLY_TO="${4:-}"
  if [ -z "$MEDIA_FILE" ] || [ ! -f "$MEDIA_FILE" ]; then
    echo "Media file not found: $MEDIA_FILE" >&2
    exit 1
  fi
else
  TEXT="${1:-}"
  REPLY_TO="${2:-}"
fi

[ -n "$TEXT" ] || [ -n "$MEDIA_FILE" ] || exit 0

MEDIA_ID=""
if [ -n "$MEDIA_FILE" ]; then
  MEDIA_ID=$(upload_media "$MEDIA_TYPE" "$MEDIA_FILE")
fi

MSG_PAYLOAD=$(python3 - "$CONV_ID" "$TEXT" "$REPLY_TO" "$MEDIA_ID" <<'PY'
import json, sys
body = {"conversation_id": sys.argv[1] or "group_main"}
if sys.argv[2]:
    body["content"] = sys.argv[2]
if sys.argv[3].isdigit():
    body["reply_to"] = int(sys.argv[3])
if sys.argv[4]:
    body["media_id"] = sys.argv[4]
print(json.dumps(body, ensure_ascii=False))
PY
)

api_post_json "${API_BASE%/}/api/messages" "$MSG_PAYLOAD" 15 "send_message" >/dev/null
