"""
AIXIN — Windows 独立桌面客户端 (PySide6 + QtWebEngine)
特性:
  - 原生 Win11 DWM 圆角与系统真实阴影（彻底消除透明底板与外圈脏虚框）
  - 内置固定端口本地回环静态服务 (http://127.0.0.1:18473)，支持 ES 模块、持久 localStorage 与麦克风
  - 单实例互斥防多开（重复启动直接唤起已有窗口到最前）
  - 顶部原生拖拽移动、八方向自由拖拽缩放，自动原子保存窗口尺寸与位置
  - 开机静默注入云端连接与密钥，直连全量历史记录，零本地演示残留
"""

import base64
import ctypes
import ctypes.wintypes
import functools
import http.server
import json
import os
import mimetypes
import sys
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

from PySide6.QtCore import QByteArray, QFile, QIODevice, QObject, QTimer, QUrl, Qt, Slot
from PySide6.QtGui import QAction, QColor, QGuiApplication, QIcon, QPainter, QPixmap
from PySide6.QtNetwork import QLocalServer, QLocalSocket
from PySide6.QtSvg import QSvgRenderer
from PySide6.QtWebChannel import QWebChannel
from PySide6.QtWebEngineCore import (
    QWebEnginePage,
    QWebEngineProfile,
    QWebEngineScript,
    QWebEngineSettings,
)
from PySide6.QtWebEngineWidgets import QWebEngineView
from PySide6.QtWidgets import QApplication, QFileDialog, QMainWindow, QMenu, QSystemTrayIcon

HERE = Path(__file__).resolve().parent
PROJECT_ROOT = HERE.parent
FRONTEND_DIST_DIR = PROJECT_ROOT / "frontend" / "dist"
SECRETS_FILE = PROJECT_ROOT / ".secrets.local.json"
PROFILE_DIR = HERE / ".desktop_profile"
WINDOW_STATE_FILE = PROFILE_DIR / "window_state.json"
CUSTOM_STICKERS_DIR = PROFILE_DIR / "custom_stickers"
STICKER_CATALOG_FILE = PROFILE_DIR / "sticker_catalog.json"
QQ_STICKERS_DIR = Path(os.environ["AIXIN_STICKERS_DIR"]) if os.environ.get("AIXIN_STICKERS_DIR") else (PROFILE_DIR / "stickers")
STICKER_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp"}

DEFAULT_STICKER_CATEGORIES = [
    {
        "id": "flirt",
        "name": "撩骚",
        "tags": ["撩骚", "亲亲", "色色", "坏笑", "让我看看", "馋", "挑逗", "脸红", "变态", "心动"],
    },
    {
        "id": "cute",
        "name": "撒娇贴贴",
        "tags": ["撒娇", "贴贴", "抱抱", "委屈", "求哄", "卖萌", "比心", "晚安", "想你"],
    },
    {
        "id": "roast",
        "name": "怼人傲娇",
        "tags": ["怼人", "傲娇", "打死你", "闭嘴", "威胁", "拒绝", "记仇", "生气", "滚"],
    },
    {
        "id": "speechless",
        "name": "嫌弃无语",
        "tags": ["嫌弃", "无语", "问号", "装傻", "宕机", "沉默", "鄙视", "离谱", "发呆"],
    },
    {
        "id": "meme",
        "name": "抽象沙雕",
        "tags": ["抽象", "沙雕", "玩梗", "发癫", "魔性", "熊猫头", "Doro", "动物梗", "名场面"],
    },
    {
        "id": "happy",
        "name": "开心吃瓜",
        "tags": ["开心", "大笑", "吃瓜", "围观", "捧场", "鼓掌", "收到", "点赞", "哈哈"],
    },
    {
        "id": "daily",
        "name": "摆烂日常",
        "tags": ["摆烂", "摸鱼", "犯困", "加班", "哭穷", "干饭", "饿了", "蹭饭", "日常"],
    },
    {
        "id": "misc",
        "name": "杂项",
        "tags": ["杂项", "待清理", "长图", "重复", "非表情"],
    },
]
_CATALOG_LOCK = threading.Lock()
DEFAULT_API_BASE = "https://your-worker.your-subdomain.workers.dev"
INSTANCE_KEY = "AIXIN_SingleInstance_v4"

PREFERRED_PORTS = [18473, 18474, 18475, 18476, 0]

DEFAULT_WIDTH = 416
DEFAULT_HEIGHT = 820
MIN_WIDTH = 344
MIN_HEIGHT = 540

EDGE_MAP = {
    "n": Qt.Edge.TopEdge,
    "s": Qt.Edge.BottomEdge,
    "e": Qt.Edge.RightEdge,
    "w": Qt.Edge.LeftEdge,
    "ne": Qt.Edge.TopEdge | Qt.Edge.RightEdge,
    "nw": Qt.Edge.TopEdge | Qt.Edge.LeftEdge,
    "se": Qt.Edge.BottomEdge | Qt.Edge.RightEdge,
    "sw": Qt.Edge.BottomEdge | Qt.Edge.LeftEdge,
}

APP_ICON_SVG = """
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#2a1c28"/>
      <stop offset="100%" stop-color="#130f15"/>
    </linearGradient>
  </defs>
  <rect x="4" y="4" width="56" height="56" rx="18" fill="url(#g)" stroke="#d88a9a" stroke-width="2.5"/>
  <path d="M32 46.5c-8.2-5.8-14.5-11.6-14.5-18.8a8.5 8.5 0 0 1 14.5-6 8.5 8.5 0 0 1 14.5 6c0 7.2-6.3 13-14.5 18.8z"
        fill="none" stroke="#e49ead" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
""".strip()


def apply_win11_dwm_frame(hwnd: int) -> None:
    """启用 Windows 11 原生 DWM 圆角与系统真实阴影，彻底避免透明外框伪影。"""
    if sys.platform != "win32" or not hwnd:
        return
    try:
        dwmapi = ctypes.windll.dwmapi
        # DWMWA_WINDOW_CORNER_PREFERENCE = 33, DWMWCP_ROUND = 2
        corner_pref = ctypes.c_int(2)
        dwmapi.DwmSetWindowAttribute(
            ctypes.wintypes.HWND(hwnd),
            ctypes.c_uint(33),
            ctypes.byref(corner_pref),
            ctypes.sizeof(corner_pref),
        )
        # DWMWA_USE_IMMERSIVE_DARK_MODE = 20
        dark_mode = ctypes.c_int(1)
        dwmapi.DwmSetWindowAttribute(
            ctypes.wintypes.HWND(hwnd),
            ctypes.c_uint(20),
            ctypes.byref(dark_mode),
            ctypes.sizeof(dark_mode),
        )

        class MARGINS(ctypes.Structure):
            _fields_ = [
                ("cxLeftWidth", ctypes.c_int),
                ("cxRightWidth", ctypes.c_int),
                ("cyTopHeight", ctypes.c_int),
                ("cyBottomHeight", ctypes.c_int),
            ]

        margins = MARGINS(1, 1, 1, 1)
        dwmapi.DwmExtendFrameIntoClientArea(
            ctypes.wintypes.HWND(hwnd), ctypes.byref(margins)
        )
    except Exception:
        pass


def _default_catalog() -> dict:
    return {
        "version": 1,
        "categories": [
            {"id": c["id"], "name": c["name"], "tags": list(c["tags"])}
            for c in DEFAULT_STICKER_CATEGORIES
        ],
        "items": {},
    }


def _load_sticker_catalog() -> dict:
    with _CATALOG_LOCK:
        if STICKER_CATALOG_FILE.exists():
            try:
                data = json.loads(STICKER_CATALOG_FILE.read_text(encoding="utf-8-sig"))
                if isinstance(data, dict) and isinstance(data.get("categories"), list):
                    if not isinstance(data.get("items"), dict):
                        data["items"] = {}
                    return data
            except Exception:
                pass
        cat = _default_catalog()
        _save_sticker_catalog_unlocked(cat)
        return cat


def _save_sticker_catalog_unlocked(data: dict) -> None:
    PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data, ensure_ascii=False, indent=2)
    tmp = STICKER_CATALOG_FILE.with_suffix(".json.tmp")
    bak = STICKER_CATALOG_FILE.with_suffix(".json.bak")
    tmp.write_text(raw, encoding="utf-8")
    if STICKER_CATALOG_FILE.exists():
        try:
            bak.write_bytes(STICKER_CATALOG_FILE.read_bytes())
        except Exception:
            pass
    tmp.replace(STICKER_CATALOG_FILE)


def _save_sticker_catalog(data: dict) -> None:
    with _CATALOG_LOCK:
        _save_sticker_catalog_unlocked(data)


def _clean_tags(raw_tags) -> list[str]:
    if isinstance(raw_tags, str):
        parts = [t.strip() for t in raw_tags.replace("，", ",").replace(" ", ",").split(",")]
    elif isinstance(raw_tags, list):
        parts = [str(t).strip() for t in raw_tags]
    else:
        return []
    out: list[str] = []
    seen = set()
    for t in parts:
        t = t[:16]
        if t and t not in seen:
            seen.add(t)
            out.append(t)
    return out[:12]


def _list_sticker_dir(folder: Path, prefix: str, catalog_items: dict) -> list[dict]:
    if not folder.exists() or not folder.is_dir():
        return []
    rows = []
    try:
        entries = list(folder.iterdir())
        entries.sort(key=lambda p: p.stat().st_mtime if p.is_file() else 0, reverse=True)
        for p in entries:
            if not p.is_file():
                continue
            ext = p.suffix.lower()
            if ext not in STICKER_EXTS:
                continue
            quoted = urllib.parse.quote(p.name)
            sid = f"{prefix}:{p.name}"
            meta = catalog_items.get(sid) if isinstance(catalog_items, dict) else None
            if not isinstance(meta, dict):
                meta = {}
            rows.append(
                {
                    "id": sid,
                    "name": p.name,
                    "label": str(meta.get("label") or p.stem[:20]),
                    "url": f"/local-stickers/{prefix}/{quoted}",
                    "isGif": ext == ".gif",
                    "source": prefix,
                    "category": str(meta.get("category") or ""),
                    "tags": _clean_tags(meta.get("tags") or []),
                }
            )
    except Exception:
        pass
    return rows


def _build_local_stickers_payload() -> dict:
    CUSTOM_STICKERS_DIR.mkdir(parents=True, exist_ok=True)
    catalog = _load_sticker_catalog()
    categories = catalog.get("categories") or []
    cat_items_meta = catalog.get("items") or {}
    valid_cat_ids = {c["id"] for c in categories if isinstance(c, dict) and c.get("id")}

    custom_items = _list_sticker_dir(CUSTOM_STICKERS_DIR, "custom", cat_items_meta)
    qq_items = _list_sticker_dir(QQ_STICKERS_DIR, "qq", cat_items_meta) if QQ_STICKERS_DIR.exists() else []
    all_items = custom_items + qq_items

    by_cat: dict[str, list[dict]] = {cid: [] for cid in valid_cat_ids}
    unclassified: list[dict] = []
    for item in all_items:
        cid = item.get("category") or ""
        if cid in by_cat:
            by_cat[cid].append(item)
        else:
            unclassified.append(item)

    groups = [
        {
            "id": "custom",
            "name": "我的收藏",
            "deletable": True,
            "isCategory": False,
            "tags": [],
            "items": custom_items,
        }
    ]
    for c in categories:
        cid = c.get("id")
        if not cid:
            continue
        groups.append(
            {
                "id": cid,
                "name": str(c.get("name") or cid),
                "deletable": False,
                "isCategory": True,
                "tags": _clean_tags(c.get("tags") or []),
                "items": by_cat.get(cid, []),
            }
        )
    if unclassified:
        groups.append(
            {
                "id": "unclassified",
                "name": "未分类",
                "deletable": False,
                "isCategory": False,
                "tags": [],
                "items": unclassified,
            }
        )
    groups.append(
        {
            "id": "all",
            "name": "全部",
            "deletable": False,
            "isCategory": False,
            "tags": [],
            "items": all_items,
        }
    )
    return {
        "ok": True,
        "categories": categories,
        "groups": groups,
        "total": len(all_items),
    }


class _SilentStaticHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _send_json(self, code: int, obj: dict):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def _serve_local_file(self, base_dir: Path, raw_name: str):
        fname = Path(urllib.parse.unquote(raw_name)).name
        target = (base_dir / fname).resolve()
        if not target.is_file() or base_dir.resolve() not in target.parents:
            self.send_error(404)
            return
        mime, _ = mimetypes.guess_type(str(target))
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=86400")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        p = parsed.path
        if p == "/api/local-stickers":
            self._send_json(200, _build_local_stickers_payload())
            return

        if p.startswith("/local-stickers/custom/"):
            self._serve_local_file(CUSTOM_STICKERS_DIR, p[len("/local-stickers/custom/"):])
            return

        if p.startswith("/local-stickers/qq/"):
            self._serve_local_file(QQ_STICKERS_DIR, p[len("/local-stickers/qq/"):])
            return

        super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        p = parsed.path
        try:
            body = self._read_json_body()
        except Exception as e:
            self._send_json(400, {"ok": False, "error": f"请求格式错误: {e}"})
            return

        if p == "/api/local-stickers/save":
            try:
                CUSTOM_STICKERS_DIR.mkdir(parents=True, exist_ok=True)
                raw_bytes = b""
                ext = ".png"
                base_name = "".join(
                    c for c in str(body.get("label") or "sticker")
                    if c.isalnum() or c in "_-一二三四五六七八九十" or "\u4e00" <= c <= "\u9fff"
                )[:18] or "sticker"

                if body.get("data_base64"):
                    b64 = str(body["data_base64"])
                    if "," in b64 and b64.startswith("data:"):
                        head, b64 = b64.split(",", 1)
                        if "gif" in head:
                            ext = ".gif"
                        elif "webp" in head:
                            ext = ".webp"
                        elif "jpeg" in head or "jpg" in head:
                            ext = ".jpg"
                    raw_bytes = base64.b64decode(b64)
                elif body.get("source_url"):
                    src = str(body["source_url"])
                    req = urllib.request.Request(src, headers={"User-Agent": "Mozilla/5.0"})
                    with urllib.request.urlopen(req, timeout=15) as resp:
                        ctype = (resp.headers.get("Content-Type") or "").lower()
                        if "gif" in ctype:
                            ext = ".gif"
                        elif "webp" in ctype:
                            ext = ".webp"
                        elif "jpeg" in ctype or "jpg" in ctype:
                            ext = ".jpg"
                        raw_bytes = resp.read()
                else:
                    self._send_json(400, {"ok": False, "error": "缺少图片数据"})
                    return

                fname = f"{int(time.time() * 1000)}_{base_name}{ext}"
                target = CUSTOM_STICKERS_DIR / fname
                target.write_bytes(raw_bytes)
                sid = f"custom:{fname}"
                cat_id = str(body.get("category") or "").strip()
                tags = _clean_tags(body.get("tags") or [])
                if cat_id or tags:
                    catalog = _load_sticker_catalog()
                    catalog.setdefault("items", {})[sid] = {
                        "category": cat_id,
                        "tags": tags,
                        "label": base_name,
                    }
                    _save_sticker_catalog(catalog)

                quoted = urllib.parse.quote(fname)
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "item": {
                            "id": sid,
                            "name": fname,
                            "label": base_name,
                            "url": f"/local-stickers/custom/{quoted}",
                            "isGif": ext == ".gif",
                            "source": "custom",
                            "category": cat_id,
                            "tags": tags,
                        },
                    },
                )
            except Exception as e:
                self._send_json(500, {"ok": False, "error": str(e)})
            return

        if p == "/api/local-stickers/category/create":
            name = str(body.get("name") or "").strip()[:14]
            if not name:
                self._send_json(400, {"ok": False, "error": "分组名称不能为空"})
                return
            tags = _clean_tags(body.get("tags") or [name])
            catalog = _load_sticker_catalog()
            cats = catalog.setdefault("categories", [])
            if any(c.get("name") == name for c in cats):
                self._send_json(400, {"ok": False, "error": "分组名称已存在"})
                return
            cid = f"cat_{int(time.time() * 1000)}"
            new_cat = {"id": cid, "name": name, "tags": tags}
            cats.append(new_cat)
            _save_sticker_catalog(catalog)
            self._send_json(200, {"ok": True, "category": new_cat})
            return

        if p == "/api/local-stickers/category/update":
            cid = str(body.get("id") or "").strip()
            name = str(body.get("name") or "").strip()[:14]
            if not cid or not name:
                self._send_json(400, {"ok": False, "error": "缺少分组标识或名称"})
                return
            catalog = _load_sticker_catalog()
            cats = catalog.get("categories") or []
            found = None
            for c in cats:
                if c.get("id") == cid:
                    c["name"] = name
                    if "tags" in body:
                        c["tags"] = _clean_tags(body.get("tags"))
                    found = c
                    break
            if not found:
                self._send_json(404, {"ok": False, "error": "分组不存在"})
                return
            _save_sticker_catalog(catalog)
            self._send_json(200, {"ok": True, "category": found})
            return

        if p == "/api/local-stickers/category/delete":
            cid = str(body.get("id") or "").strip()
            if not cid:
                self._send_json(400, {"ok": False, "error": "缺少分组标识"})
                return
            catalog = _load_sticker_catalog()
            cats = catalog.get("categories") or []
            if len(cats) <= 1:
                self._send_json(400, {"ok": False, "error": "至少保留一个分组"})
                return
            new_cats = [c for c in cats if c.get("id") != cid]
            if len(new_cats) == len(cats):
                self._send_json(404, {"ok": False, "error": "分组不存在"})
                return
            catalog["categories"] = new_cats
            fallback = "misc" if any(c.get("id") == "misc" for c in new_cats) else new_cats[-1]["id"]
            items_meta = catalog.setdefault("items", {})
            for sid, meta in items_meta.items():
                if isinstance(meta, dict) and meta.get("category") == cid:
                    meta["category"] = fallback
            _save_sticker_catalog(catalog)
            self._send_json(200, {"ok": True})
            return

        if p == "/api/local-stickers/category/reorder":
            order = body.get("order")
            if not isinstance(order, list):
                self._send_json(400, {"ok": False, "error": "排序参数错误"})
                return
            catalog = _load_sticker_catalog()
            cats = catalog.get("categories") or []
            by_id = {c["id"]: c for c in cats if c.get("id")}
            reordered = [by_id[cid] for cid in order if cid in by_id]
            for c in cats:
                if c.get("id") not in order:
                    reordered.append(c)
            catalog["categories"] = reordered
            _save_sticker_catalog(catalog)
            self._send_json(200, {"ok": True})
            return

        if p == "/api/local-stickers/item/update":
            ids = body.get("ids")
            if isinstance(ids, list) and ids:
                target_ids = [str(x).strip() for x in ids if str(x).strip()]
            else:
                sid = str(body.get("id") or "").strip()
                target_ids = [sid] if sid else []
            if not target_ids:
                self._send_json(400, {"ok": False, "error": "缺少表情标识"})
                return
            catalog = _load_sticker_catalog()
            items_meta = catalog.setdefault("items", {})
            for sid in target_ids:
                cur = items_meta.get(sid) if isinstance(items_meta.get(sid), dict) else {}
                if "category" in body:
                    cur["category"] = str(body.get("category") or "").strip()
                if "tags" in body:
                    cur["tags"] = _clean_tags(body.get("tags"))
                if "label" in body and len(target_ids) == 1:
                    lbl = str(body.get("label") or "").strip()[:24]
                    if lbl:
                        cur["label"] = lbl
                items_meta[sid] = cur
            _save_sticker_catalog(catalog)
            self._send_json(200, {"ok": True, "updated": len(target_ids)})
            return

        self.send_error(404)

    def do_DELETE(self):
        parsed = urllib.parse.urlsplit(self.path)
        prefix = "/api/local-stickers/custom/"
        if not parsed.path.startswith(prefix):
            self.send_error(404)
            return
        fname = Path(urllib.parse.unquote(parsed.path[len(prefix):])).name
        target = (CUSTOM_STICKERS_DIR / fname).resolve()
        if target.is_file() and CUSTOM_STICKERS_DIR.resolve() in target.parents:
            try:
                target.unlink()
                catalog = _load_sticker_catalog()
                if f"custom:{fname}" in catalog.get("items", {}):
                    del catalog["items"][f"custom:{fname}"]
                    _save_sticker_catalog(catalog)
                self._send_json(200, {"ok": True})
                return
            except Exception as e:
                self._send_json(500, {"ok": False, "error": str(e)})
                return
        self._send_json(404, {"ok": False, "error": "文件不存在"})

    def end_headers(self):
        if not self.path.startswith("/local-stickers/"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()


class LocalStaticServer:
    """轻量级进程内回环 HTTP 服务，仅监听 127.0.0.1，为前端提供 Secure Context。"""

    def __init__(self, root_dir: Path):
        self.root_dir = root_dir
        self.server: http.server.ThreadingHTTPServer | None = None
        self.port: int = 0

    def start(self) -> str:
        handler = functools.partial(_SilentStaticHandler, directory=str(self.root_dir))
        last_err = None
        for port in PREFERRED_PORTS:
            try:
                srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
                srv.daemon_threads = True
                self.server = srv
                self.port = srv.server_address[1]
                break
            except OSError as e:
                last_err = e
        if self.server is None:
            raise RuntimeError(f"无法启动本地静态服务: {last_err}")

        t = threading.Thread(target=self.server.serve_forever, daemon=True)
        t.start()
        return f"http://127.0.0.1:{self.port}/index.html"

    def stop(self) -> None:
        if self.server is not None:
            try:
                self.server.shutdown()
                self.server.server_close()
            except Exception:
                pass
            self.server = None


def build_app_icon() -> QIcon:
    renderer = QSvgRenderer(QByteArray(APP_ICON_SVG.encode("utf-8")))
    pm = QPixmap(64, 64)
    pm.fill(QColor(0, 0, 0, 0))
    painter = QPainter(pm)
    renderer.render(painter)
    painter.end()
    return QIcon(pm)


def load_default_owner_token() -> str:
    if not SECRETS_FILE.exists():
        return ""
    try:
        data = json.loads(SECRETS_FILE.read_text(encoding="utf-8-sig"))
        return (data.get("OWNER_TOKEN") or "").strip()
    except Exception:
        return ""


def load_qwebchannel_js() -> str:
    qf = QFile(":/qtwebchannel/qwebchannel.js")
    if qf.open(QIODevice.OpenModeFlag.ReadOnly | QIODevice.OpenModeFlag.Text):
        raw = bytes(qf.readAll()).decode("utf-8", errors="ignore")
        qf.close()
        return raw
    return ""


def try_wake_existing_instance() -> bool:
    sock = QLocalSocket()
    sock.connectToServer(INSTANCE_KEY)
    if sock.waitForConnected(250):
        sock.write(b"SHOW")
        sock.flush()
        sock.waitForBytesWritten(250)
        sock.disconnectFromServer()
        return True
    return False


class DesktopBridge(QObject):
    def __init__(self, window: "AixinDesktopWindow"):
        super().__init__()
        self._window = window
        self._on_top = False

    @Slot()
    def startMove(self) -> None:
        handle = self._window.windowHandle()
        if handle is not None:
            handle.startSystemMove()

    @Slot(str)
    def startResize(self, edge: str) -> None:
        qt_edge = EDGE_MAP.get((edge or "").lower())
        handle = self._window.windowHandle()
        if qt_edge is not None and handle is not None:
            handle.startSystemResize(qt_edge)

    @Slot()
    def minimizeWindow(self) -> None:
        self._window.showMinimized()

    @Slot()
    def closeWindow(self) -> None:
        self._window.save_window_state()
        QApplication.quit()

    @Slot(result=bool)
    def toggleOnTop(self) -> bool:
        self._on_top = not self._on_top
        geo = self._window.geometry()
        flags = self._window.windowFlags()
        if self._on_top:
            self._window.setWindowFlags(flags | Qt.WindowType.WindowStaysOnTopHint)
        else:
            self._window.setWindowFlags(flags & ~Qt.WindowType.WindowStaysOnTopHint)
        self._window.setGeometry(geo)
        self._window.show()
        apply_win11_dwm_frame(int(self._window.winId()))
        self._window.raise_()
        self._window.activateWindow()
        return self._on_top


class AixinWebPage(QWebEnginePage):
    def __init__(self, profile: QWebEngineProfile, parent=None):
        super().__init__(profile, parent)
        self.setBackgroundColor(QColor("#130f15"))
        self.featurePermissionRequested.connect(self._on_feature_permission)

    def _on_feature_permission(self, origin, feature):
        if feature in (
            QWebEnginePage.Feature.MediaAudioCapture,
            QWebEnginePage.Feature.MediaAudioVideoCapture,
        ):
            self.setFeaturePermission(
                origin,
                feature,
                QWebEnginePage.PermissionPolicy.PermissionGrantedByUser,
            )
        else:
            self.setFeaturePermission(
                origin,
                feature,
                QWebEnginePage.PermissionPolicy.PermissionDeniedByUser,
            )


class AixinDesktopWindow(QMainWindow):
    def __init__(self, app_icon: QIcon, start_url: str):
        super().__init__()
        self.setWindowTitle("AIXIN")
        self.setWindowIcon(app_icon)
        self.setWindowFlags(Qt.WindowType.Window | Qt.WindowType.FramelessWindowHint)
        self.setStyleSheet("QMainWindow { background-color: #130f15; }")
        self.setMinimumSize(MIN_WIDTH, MIN_HEIGHT)

        PROFILE_DIR.mkdir(parents=True, exist_ok=True)
        self._restore_window_state()

        self._save_timer = QTimer(self)
        self._save_timer.setSingleShot(True)
        self._save_timer.setInterval(450)
        self._save_timer.timeout.connect(self.save_window_state)

        self.profile = QWebEngineProfile("AIXINCommunity", self)
        self.profile.setPersistentStoragePath(str(PROFILE_DIR / "storage"))
        self.profile.setCachePath(str(PROFILE_DIR / "cache"))
        self.profile.setPersistentCookiesPolicy(
            QWebEngineProfile.PersistentCookiesPolicy.ForcePersistentCookies
        )
        self.profile.downloadRequested.connect(self._on_download_requested)

        self.page = AixinWebPage(self.profile, self)
        settings = self.page.settings()
        settings.setAttribute(QWebEngineSettings.WebAttribute.LocalStorageEnabled, True)
        settings.setAttribute(
            QWebEngineSettings.WebAttribute.LocalContentCanAccessRemoteUrls, True
        )
        settings.setAttribute(
            QWebEngineSettings.WebAttribute.JavascriptCanAccessClipboard, True
        )
        settings.setAttribute(
            QWebEngineSettings.WebAttribute.PlaybackRequiresUserGesture, False
        )

        self.channel = QWebChannel(self.page)
        self.bridge = DesktopBridge(self)
        self.channel.registerObject("aixinDesktop", self.bridge)
        self.page.setWebChannel(self.channel)

        self._inject_bootstrap_scripts()

        self.view = QWebEngineView(self)
        self.view.setPage(self.page)
        self.view.setStyleSheet("background-color: #130f15; border: none;")
        self.view.setContextMenuPolicy(Qt.ContextMenuPolicy.NoContextMenu)
        self.setCentralWidget(self.view)

        self._init_tray(app_icon)
        self.view.load(QUrl(start_url))

    def showEvent(self, event):
        super().showEvent(event)
        apply_win11_dwm_frame(int(self.winId()))

    def _init_tray(self, app_icon: QIcon):
        self.tray = QSystemTrayIcon(app_icon, self)
        self.tray.setToolTip("AIXIN")
        menu = QMenu()
        menu.setStyleSheet(
            """
            QMenu {
                background-color: #1c1520;
                color: #f5eeec;
                border: 1px solid rgba(246, 216, 222, 0.16);
                border-radius: 10px;
                padding: 5px;
            }
            QMenu::item {
                padding: 6px 18px;
                border-radius: 6px;
            }
            QMenu::item:selected {
                background-color: rgba(216, 138, 154, 0.22);
                color: #fffaf8;
            }
            """
        )
        act_show = QAction("打开 AIXIN", self)
        act_show.triggered.connect(self.bring_to_front)
        act_quit = QAction("退出", self)
        act_quit.triggered.connect(self.bridge.closeWindow)
        menu.addAction(act_show)
        menu.addAction(act_quit)
        self.tray.setContextMenu(menu)
        self.tray.activated.connect(self._on_tray_activated)
        self.tray.show()

    def _on_tray_activated(self, reason):
        if reason in (
            QSystemTrayIcon.ActivationReason.Trigger,
            QSystemTrayIcon.ActivationReason.DoubleClick,
        ):
            self.bring_to_front()

    def bring_to_front(self):
        if self.isMinimized():
            self.showNormal()
        else:
            self.show()
        apply_win11_dwm_frame(int(self.winId()))
        self.raise_()
        self.activateWindow()

    def _restore_window_state(self):
        screen = QGuiApplication.primaryScreen()
        avail = screen.availableGeometry() if screen else None
        w, h = DEFAULT_WIDTH, DEFAULT_HEIGHT
        x, y = None, None

        if WINDOW_STATE_FILE.exists():
            try:
                st = json.loads(WINDOW_STATE_FILE.read_text(encoding="utf-8"))
                w = max(MIN_WIDTH, int(st.get("w", DEFAULT_WIDTH)))
                h = max(MIN_HEIGHT, int(st.get("h", DEFAULT_HEIGHT)))
                if "x" in st and "y" in st:
                    x, y = int(st["x"]), int(st["y"])
            except Exception:
                pass

        if avail is not None:
            w = min(w, avail.width())
            h = min(h, avail.height())
            if x is None or y is None:
                x = avail.right() - w - 36
                y = avail.top() + max(24, (avail.height() - h) // 2)
            else:
                x = max(avail.left() - w + 80, min(x, avail.right() - 80))
                y = max(avail.top(), min(y, avail.bottom() - 80))
            self.setGeometry(x, y, w, h)
        else:
            self.resize(w, h)

    def save_window_state(self):
        try:
            geo = self.geometry()
            payload = json.dumps(
                {"x": geo.x(), "y": geo.y(), "w": geo.width(), "h": geo.height()},
                ensure_ascii=False,
            )
            tmp = WINDOW_STATE_FILE.with_suffix(".tmp")
            tmp.write_text(payload, encoding="utf-8")
            tmp.replace(WINDOW_STATE_FILE)
        except Exception:
            pass

    def resizeEvent(self, event):
        super().resizeEvent(event)
        if hasattr(self, "_save_timer"):
            self._save_timer.start()

    def moveEvent(self, event):
        super().moveEvent(event)
        if hasattr(self, "_save_timer"):
            self._save_timer.start()

    def closeEvent(self, event):
        self.save_window_state()
        if hasattr(self, "tray"):
            self.tray.hide()
        super().closeEvent(event)

    def _inject_bootstrap_scripts(self):
        token = load_default_owner_token()
        bootstrap_payload = json.dumps(
            {"apiBase": DEFAULT_API_BASE, "token": token, "isDesktop": True},
            ensure_ascii=False,
        )

        cfg_script = QWebEngineScript()
        cfg_script.setName("aixin_live_bootstrap")
        cfg_script.setInjectionPoint(QWebEngineScript.InjectionPoint.DocumentCreation)
        cfg_script.setWorldId(QWebEngineScript.ScriptWorldId.MainWorld)
        cfg_script.setSourceCode(f"window.__AIXIN_BOOTSTRAP__ = {bootstrap_payload};")
        self.profile.scripts().insert(cfg_script)

        qwc_lib = load_qwebchannel_js()
        qwc_init = """
        (function() {
          function bindChannel() {
            if (typeof QWebChannel === "undefined" || !window.qt || !window.qt.webChannelTransport) {
              setTimeout(bindChannel, 60);
              return;
            }
            new QWebChannel(window.qt.webChannelTransport, function(channel) {
              var bridge = channel.objects.aixinDesktop;
              if (!bridge) return;
              window.aixinDesktop = {
                startMove: function() { bridge.startMove(); },
                startResize: function(edge) { bridge.startResize(edge); },
                minimize: function() { bridge.minimizeWindow(); },
                close: function() { bridge.closeWindow(); },
                toggleOnTop: function() {
                  return new Promise(function(resolve) {
                    bridge.toggleOnTop(function(res) { resolve(!!res); });
                  });
                }
              };
              window.dispatchEvent(new Event("aixindesktopready"));
            });
          }
          bindChannel();
        })();
        """

        qwc_script = QWebEngineScript()
        qwc_script.setName("qt_webchannel_bridge")
        qwc_script.setInjectionPoint(QWebEngineScript.InjectionPoint.DocumentCreation)
        qwc_script.setWorldId(QWebEngineScript.ScriptWorldId.MainWorld)
        qwc_script.setSourceCode(qwc_lib + "\n" + qwc_init)
        self.profile.scripts().insert(qwc_script)

    def _on_download_requested(self, download):
        suggested = download.downloadFileName() or "aixin-download"
        target_path, _ = QFileDialog.getSaveFileName(
            self, "保存文件", str(Path.home() / "Downloads" / suggested)
        )
        if not target_path:
            download.cancel()
            return
        p = Path(target_path)
        download.setDownloadDirectory(str(p.parent))
        download.setDownloadFileName(p.name)
        download.accept()


def main():
    app = QApplication(sys.argv)
    app.setApplicationName("AIXIN")

    if try_wake_existing_instance():
        sys.exit(0)

    QLocalServer.removeServer(INSTANCE_KEY)
    ipc_server = QLocalServer()
    ipc_server.listen(INSTANCE_KEY)

    static_server = LocalStaticServer(FRONTEND_DIST_DIR)
    start_url = static_server.start()

    app_icon = build_app_icon()
    app.setWindowIcon(app_icon)
    win = AixinDesktopWindow(app_icon, start_url)

    def on_new_connection():
        client = ipc_server.nextPendingConnection()
        if client:
            client.waitForReadyRead(100)
            client.close()
        win.bring_to_front()

    ipc_server.newConnection.connect(on_new_connection)
    app.aboutToQuit.connect(static_server.stop)
    win.bring_to_front()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
