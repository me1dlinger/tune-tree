"""TTML 逐字歌词服务。

搜索与取词统一交给独立服务 **lain-ttml-api**（``{code,msg,body}`` 信封），
TuneTree 只负责：HTTP 客户端（token / 超时 / 错误归一化）、结果整形与去重、
TTML 本地缓存、格式识别，以及歌曲同目录 ``.ttml`` 边车的读写。

配置（环境变量，见 config.py）：
- ``TTML_API_BASE``    服务地址（默认空 = 未配置，建议在页面设置里在线填写）
- ``TTML_API_TOKEN``   直接给 token（优先）
- ``TTML_API_USERNAME`` / ``TTML_API_PASSWORD``  按 sha256(user+pass+base) 现场计算
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import socket
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

from config import (
    DB_ROOT,
    TTML_API_BASE,
    TTML_API_PASSWORD,
    TTML_API_TIMEOUT,
    TTML_FETCH_TIMEOUT,
    TTML_API_TOKEN,
    TTML_API_USERNAME,
)

CACHE_ROOT = Path(DB_ROOT) / "ttml_cache"
FILE_DIR = CACHE_ROOT / "files"
FILE_TTL = int(os.environ.get("TTML_FILE_TTL", str(30 * 24 * 3600)))

SOURCE_LABELS = {
    "ncm": "网易云",
    "qq": "QQ 音乐",
    "am": "Apple Music",
    "spotify": "Spotify",
}


class TtmlApiError(Exception):
    """lain-ttml-api 返回的非 200 业务码。"""

    def __init__(self, code: int, msg: str, kind: str | None = None):
        super().__init__(msg or f"http {code}")
        self.code = code
        self.msg = msg or f"http {code}"
        self.kind = kind


# ═══════════════════════════════════════════════════════════
# 客户端
# ═══════════════════════════════════════════════════════════


def _db_setting(key: str) -> str:
    """读取数据库里的在线配置；无 app 上下文（脚本/测试）时静默失败。"""
    try:
        from repository.settings_repository import get_setting

        return (get_setting(key) or "").strip()
    except Exception:  # noqa: BLE001 - 无上下文/未初始化时退回环境变量
        return ""


def resolve_config() -> dict[str, Any]:
    """数据库配置优先，环境变量兜底。

    base 为空表示「未配置」，前端会提示去设置里填写。
    """
    db_base = _db_setting("ttml_api_base")
    db_token = _db_setting("ttml_api_token")
    base = (db_base or TTML_API_BASE or "").rstrip("/")
    token = db_token or TTML_API_TOKEN
    if not token and TTML_API_USERNAME and TTML_API_PASSWORD and base:
        raw = f"{TTML_API_USERNAME}{TTML_API_PASSWORD}{base}"
        token = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    return {"base": base, "token": token, "source": "settings" if db_base else ("env" if base else "none")}


def api_token() -> str:
    return resolve_config()["token"]


def is_configured() -> bool:
    return bool(resolve_config()["base"])


def _api_get(
    path: str,
    params: dict[str, Any] | None = None,
    timeout: float | None = None,
    base: str | None = None,
    token: str | None = None,
) -> Any:
    """调用 lain-ttml-api，返回 envelope.body；失败抛 TtmlApiError。"""
    cfg = resolve_config()
    base = (base if base is not None else cfg["base"]).rstrip("/")
    if not base:
        raise TtmlApiError(0, "not_configured")
    url = base + path
    if params:
        clean = {k: v for k, v in params.items() if v not in (None, "")}
        if clean:
            url += "?" + urllib.parse.urlencode(clean)
    headers = {"Accept": "application/json", "User-Agent": "TuneTree/ttml"}
    token = token if token is not None else cfg["token"]
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    # 内网服务：显式禁用代理，避免被 HTTPS_PROXY 误转发
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout or TTML_API_TIMEOUT) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")
            data = json.loads(body)
            raise TtmlApiError(int(data.get("code", exc.code)), data.get("msg", "")) from exc
        except (ValueError, TypeError):
            raise TtmlApiError(exc.code, body[:200] or exc.reason) from exc
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", None)
        if isinstance(reason, (TimeoutError, socket.timeout)):
            raise TtmlApiError(0, "连接 TTML 服务超时，请检查网络", kind="timeout") from exc
        raise TtmlApiError(0, "无法连接 TTML 服务，请检查地址与端口", kind="unreachable") from exc
    except (TimeoutError, socket.timeout) as exc:
        raise TtmlApiError(0, "连接 TTML 服务超时，请检查网络", kind="timeout") from exc

    code = int(payload.get("code", 200))
    if code != 200:
        raise TtmlApiError(code, payload.get("msg", ""))
    return payload.get("body")


def health(base: str | None = None, token: str | None = None) -> dict[str, Any]:
    """服务状态；不可达时返回 ok=False 而不是抛错。"""
    cfg = resolve_config()
    target = (base if base is not None else cfg["base"]).rstrip("/")
    if not target:
        return {"ok": False, "error": "not_configured", "base": "", "configured": False}
    try:
        body = _api_get("/health", timeout=min(TTML_API_TIMEOUT, 4.0), base=target, token=token)
    except TtmlApiError as exc:
        return {"ok": False, "error": exc.msg, "base": target, "configured": True}
    idx = (body or {}).get("index") or {}
    return {
        "ok": bool(idx.get("ready")),
        "status": (body or {}).get("status"),
        "base": target,
        "configured": True,
        "entries": idx.get("entries", 0),
        "sources": idx.get("sources", {}),
        "built_at": idx.get("builtAt"),
        "state": idx.get("state"),
        "uptime": (body or {}).get("uptimeSeconds"),
        "error": idx.get("error"),
    }


# ═══════════════════════════════════════════════════════════
# 检索
# ═══════════════════════════════════════════════════════════

_PUNCT_RE = re.compile(
    r"[\s\u3000\-_·・,，.。!！?？'\"“”‘’()（）\[\]【】<>《》/\\|~～:：;；+&@#%^*=]+"
)


def _kana(text: str) -> str:
    out = []
    for ch in text:
        code = ord(ch)
        if 0x30A1 <= code <= 0x30F6:
            out.append(chr(code - 0x60))
        else:
            out.append(ch)
    return "".join(out)


def normalize(text: Any) -> str:
    if text is None:
        return ""
    s = unicodedata.normalize("NFKC", str(text)).casefold()
    s = _kana(s)
    s = _PUNCT_RE.sub("", s)
    return s


def _map_item(item: dict[str, Any]) -> dict[str, Any]:
    source = str(item.get("source") or "")
    ttml_id = str(item.get("ttmlId") or "")
    return {
        "title": item.get("title") or "",
        "artists": item.get("artists") or [],
        "album": item.get("album") or "",
        "sources": [
            {
                "source": source,
                "id": ttml_id,
                "available": True,
                "label": item.get("sourceLabel") or SOURCE_LABELS.get(source, source),
            }
        ],
        "score": float(item.get("score") or 0),
        "origin": "lain",
        "match": item.get("match") or "",
        "ids": item.get("ids") or {},
        "ttml_path": item.get("ttmlPath") or "",
    }


def _dedupe(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """同一首歌常以 am/ncm/qq 多份存在：合并成一条，源挂在 sources 上。"""
    merged: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for it in items:
        key = normalize(it.get("title")) + "|" + normalize(",".join(it.get("artists") or []))
        if key not in merged:
            merged[key] = it
            order.append(key)
            continue
        base = merged[key]
        known = {(s["source"], s["id"]) for s in base["sources"]}
        known_sources = {s["source"] for s in base["sources"]}
        for s in it["sources"]:
            # 同一首歌同一音源只留一个入口，避免 6 个 chip 里出现重复项
            if s["source"] in known_sources:
                continue
            if (s["source"], s["id"]) not in known:
                base["sources"].append(s)
                known_sources.add(s["source"])
        if it.get("score", 0) > base.get("score", 0):
            base["score"] = it["score"]
    return [merged[k] for k in order]


def search(
    title: str = "",
    artist: str = "",
    album: str = "",
    keyword: str = "",
    limit: int = 20,
) -> dict[str, Any]:
    """检索 TTML。返回 {items, total, query}，异常抛 TtmlApiError。"""
    params = {
        "title": title,
        "artist": artist,
        "album": album,
        "q": keyword,
        "limit": max(1, min(100, int(limit))),
    }
    body = _api_get("/api/search", params) or {}
    items = [_map_item(it) for it in (body.get("items") or []) if it.get("ttmlId")]
    return {
        "items": _dedupe(items),
        "total": body.get("total", len(items)),
        "query": {"title": title, "artist": artist, "album": album, "q": keyword},
    }


# ═══════════════════════════════════════════════════════════
# 取词 + 本地缓存
# ═══════════════════════════════════════════════════════════


def _file_path(source: str, ident: str) -> Path:
    safe = re.sub(r"[^0-9A-Za-z_.\-]", "_", str(ident))[:120] or "item"
    return FILE_DIR / f"{source}-{safe}.ttml"


def fetch_ttml(source: str, ident: str, max_age: int = FILE_TTL) -> dict[str, Any]:
    """从 lain-ttml-api 取 TTML，落到本地缓存。"""
    source = (source or "").strip()
    ident = (ident or "").strip()
    if source not in SOURCE_LABELS or not ident:
        return {"ok": False, "error": "bad_source"}

    path = _file_path(source, ident)
    if path.exists() and (time.time() - path.stat().st_mtime) < max_age:
        return {
            "ok": True,
            "ttml": path.read_text(encoding="utf-8", errors="replace"),
            "path": str(path),
            "cached": True,
            "source": source,
            "id": ident,
        }

    try:
        body = _api_get(
            f"/api/lyric/{urllib.parse.quote(source)}/{urllib.parse.quote(ident)}",
            timeout=TTML_FETCH_TIMEOUT,
        )
    except TtmlApiError as exc:
        if exc.kind == "timeout":
            return {
                "ok": False,
                "error": "upstream_timeout",
                "code": 504,
                "message": f"拉取 TTML 超时（服务端 {TTML_FETCH_TIMEOUT:g}s 未返回）。"
                           "首次下载通常较慢，请稍后重试，或换一个音源。",
                "source": source,
                "id": ident,
            }
        if exc.kind == "unreachable":
            return {
                "ok": False,
                "error": "upstream_unreachable",
                "code": 502,
                "message": "无法连接 TTML 服务，请检查服务地址与端口。",
                "source": source,
                "id": ident,
            }
        return {"ok": False, "error": exc.msg, "code": exc.code, "source": source, "id": ident}
    text = (body or {}).get("ttml") or ""
    if not text.strip():
        return {"ok": False, "error": "empty_ttml", "source": source, "id": ident}

    CACHE_ROOT.mkdir(parents=True, exist_ok=True)
    FILE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)
    return {
        "ok": True,
        "ttml": text,
        "path": str(path),
        "cached": bool((body or {}).get("cached")),
        "source": source,
        "id": ident,
    }


# ═══════════════════════════════════════════════════════════
# 格式识别 / TTML 概览
# ═══════════════════════════════════════════════════════════

_LRC_TIME_RE = re.compile(r"^\s*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]", re.MULTILINE)
_LRC_TAG_RE = re.compile(r"^\s*\[[a-zA-Z#]+:.*\]\s*$", re.MULTILINE)
_ENHANCED_LRC_RE = re.compile(r"<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>")


def detect_format(text: str | None) -> dict[str, Any]:
    """识别歌词格式，返回 {format, label, lines, has_word_timing, ...}"""
    if not text or not text.strip():
        return {"format": "empty", "label": "无歌词", "lines": 0, "chars": 0}

    head = text.lstrip()[:200]
    if head.startswith("<") and ("<tt" in text[:2000] or "ttml" in head.lower()):
        stats = summarize_ttml(text)
        return {
            "format": "ttml",
            "label": "TTML 逐字",
            "lines": stats.get("lines", 0),
            "chars": stats.get("chars", 0),
            **{k: stats.get(k) for k in ("translations", "romaji", "agents", "lang", "title", "artists")},
        }

    time_tags = _LRC_TIME_RE.findall(text)
    if time_tags:
        enhanced = bool(_ENHANCED_LRC_RE.search(text))
        return {
            "format": "lrc-enhanced" if enhanced else "lrc",
            "label": "增强 LRC 逐字" if enhanced else "LRC 行时间轴",
            "lines": len(time_tags),
            "chars": len(_ENHANCED_LRC_RE.findall(text)) if enhanced else 0,
        }

    lines = [ln for ln in text.splitlines() if ln.strip()]
    tags_only = all(_LRC_TAG_RE.match(ln + "]") or not ln.strip() for ln in lines)
    if tags_only and lines:
        return {"format": "lrc-meta", "label": "LRC（仅元信息）", "lines": 0, "chars": 0}
    return {"format": "plain", "label": "纯文本", "lines": len(lines), "chars": len(text)}


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def summarize_ttml(text: str) -> dict[str, Any]:
    """用 ElementTree 做一次轻量概览，不追求完整语义。"""
    info: dict[str, Any] = {
        "lines": 0,
        "chars": 0,
        "translations": 0,
        "romaji": 0,
        "agents": 0,
        "lang": "",
        "title": "",
        "artists": [],
    }
    try:
        root = ET.fromstring(text.strip())
    except ET.ParseError:
        return info

    info["lang"] = root.attrib.get("{http://www.w3.org/XML/1998/namespace}lang", "")
    for el in root.iter():
        name = _local(el.tag)
        if name == "meta":
            key = el.attrib.get("key", "")
            val = el.attrib.get("value", "")
            if key == "musicName" and not info["title"]:
                info["title"] = val
            elif key == "artists" and val not in info["artists"]:
                info["artists"].append(val)
        elif name == "agent":
            info["agents"] += 1

    body = None
    for el in root.iter():
        if _local(el.tag) == "body":
            body = el
            break
    if body is None:
        return info

    for p in body.iter():
        if _local(p.tag) != "p":
            continue
        info["lines"] += 1
        for span in p.iter():
            if _local(span.tag) != "span":
                continue
            role = span.attrib.get("{http://www.w3.org/ns/ttml#metadata}role", "")
            if role == "x-translation":
                info["translations"] += 1
            elif role in ("x-roman", "x-romanji"):
                info["romaji"] += 1
            elif role not in ("bg", "x-bg"):
                if (span.text or "").strip():
                    info["chars"] += 1
    return info


# ═══════════════════════════════════════════════════════════
# 本地 .ttml 边车文件
# ═══════════════════════════════════════════════════════════


def sidecar_path(track_path: str) -> Path:
    return Path(track_path).with_suffix(".ttml")


def read_sidecar(track_path: str) -> str | None:
    path = sidecar_path(track_path)
    try:
        if path.exists():
            return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    return None


def write_sidecar(track_path: str, text: str) -> str:
    """原子写入 .ttml；text 为空时删除文件。"""
    path = sidecar_path(track_path)
    if not text or not text.strip():
        if path.exists():
            path.unlink()
        return ""
    tmp = path.with_suffix(".ttml.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)
    return str(path)


def track_lyrics_state(track_path: str, embedded: str | None) -> dict[str, Any]:
    """汇总一首歌的歌词形态，供前端决定用哪个编辑器。"""
    sidecar = read_sidecar(track_path)
    if sidecar:
        detected = detect_format(sidecar)
        return {
            "source": "ttml-sidecar",
            "path": str(sidecar_path(track_path)),
            "ttml": sidecar,
            "format": detected["format"],
            "label": detected["label"],
            "embedded_format": detect_format(embedded)["format"] if embedded else "empty",
        }
    detected = detect_format(embedded)
    return {
        "source": "tag" if embedded else "none",
        "path": "",
        # 内嵌歌词本身是 TTML 时要把文本带给前端，否则编辑器只能打开空模型
        "ttml": embedded if detected["format"] == "ttml" else None,
        "format": detected["format"],
        "label": detected["label"],
    }
