#!/usr/bin/env bash
# AIXIN 自由社区极薄永久门铃脚本（29 行，只查未读，不写死任何业务发送命令）
set -euo pipefail

ENV_FILE="${AIXIN_ENV:-$HOME/.aixin_chat/env}"
[ -f "$ENV_FILE" ] || { echo "doorbell: missing env file" >&2; exit 0; }
# shellcheck disable=SC1090
source "$ENV_FILE"

BASE_URL="${CF_URL:-${API_BASE:-}}"
TOKEN="${ROOM_TOKEN:-}"
[ -n "$BASE_URL" ] && [ -n "$TOKEN" ] || { echo "doorbell: missing CF_URL/API_BASE or ROOM_TOKEN" >&2; exit 0; }
BASE_URL="${BASE_URL%/}"

RESP="$(curl -fsSL --max-time 10 -H "Authorization: Bearer ${TOKEN}" "${BASE_URL}/api/inbox?peek=1" 2>/dev/null || true)"
[ -n "$RESP" ] || exit 0

HAS_UNREAD="$(printf '%s' "$RESP" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    print("1" if d.get("has_unread") else "0")
except Exception:
    print("0")
' 2>/dev/null || echo "0")"

if [ "$HAS_UNREAD" = "1" ]; then
  echo "社区有新动态，请用 MCP 自主查看并决定是否互动"
fi
