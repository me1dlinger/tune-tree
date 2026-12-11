"""TTML 歌词 API 路由。

搜索与取词由独立服务 **lain-ttml-api** 提供，这里只做鉴权、代理与本地缓存；
所有接口都要求 ``X-Token``，复用主路由的 ``require_auth``。
"""

from __future__ import annotations

import urllib.parse

from flask import Blueprint, jsonify, request

from api.routes import require_auth
from repository.settings_repository import get_setting, set_setting
from repository.track_repository import get_track_by_id, update_track_metadata
from services import ttml_service
from services.ttml_service import TtmlApiError
from utils.metadata import get_lyrics, write_lyrics

ttml_bp = Blueprint("ttml", __name__)


SAVE_MODES = ("sidecar", "embed", "both")


def _save_mode() -> str:
    """TTML 保存方式：sidecar=只写 .ttml 文件，embed=只写内嵌歌词，both=都写。"""
    mode = (get_setting("ttml_save_mode", "sidecar") or "sidecar").strip().lower()
    return mode if mode in SAVE_MODES else "sidecar"


def _write_embedded_ttml(track_path: str, text: str) -> bool:
    """写入/清除内嵌 TTML 歌词，返回是否发生了改动。

    清除时只动 TTML：如果内嵌本来是 LRC/纯文本，不能因为用户切了保存方式就删掉。
    """
    if text:
        write_lyrics(track_path, text)
        return True
    current = get_lyrics(track_path) or ""
    if current and ttml_service.detect_format(current)["format"] == "ttml":
        write_lyrics(track_path, "")
        return True
    return False


def _track(track_id: int):
    row = get_track_by_id(track_id)
    if not row:
        return None, (jsonify({"ok": False, "error": "track_not_found"}), 404)
    return row, None


def _api_error(exc: TtmlApiError):
    """把上游错误翻译成前端能理解的状态码。"""
    if exc.msg == "not_configured":
        return jsonify({
            "ok": False,
            "error": "ttml_not_configured",
            "message": "尚未配置 TTML 歌词服务",
        }), 400
    code = 502
    if exc.code in (400, 403, 404, 429, 503):
        code = 502 if exc.code == 403 else exc.code
    return jsonify({
        "ok": False,
        "error": "ttml_api_error",
        "message": exc.msg,
        "upstream_code": exc.code,
    }), code


# ═══════════════════════════════════════════════════════════
# 服务地址配置（页面设置里在线修改）
# ═══════════════════════════════════════════════════════════

def _validate_base(value: str) -> str | None:
    if not value:
        return None
    try:
        parsed = urllib.parse.urlparse(value)
    except ValueError:
        return "地址格式不正确"
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return "需要填写 http(s):// 开头的完整地址"
    return None


def _config_payload(check: bool = True) -> dict:
    cfg = ttml_service.resolve_config()
    payload = {
        "ok": True,
        "base": cfg["base"],
        "source": cfg["source"],
        "configured": bool(cfg["base"]),
        "token_set": bool(cfg["token"]),
        "save_mode": get_setting("ttml_save_mode", "sidecar") or "sidecar",
    }
    if check and cfg["base"]:
        payload["service"] = ttml_service.health()
    return payload


@ttml_bp.route("/api/ttml/config", methods=["GET"])
@require_auth
def api_ttml_get_config():
    return jsonify(_config_payload())


@ttml_bp.route("/api/ttml/config", methods=["PUT"])
@require_auth
def api_ttml_set_config():
    data = request.get_json(force=True, silent=True) or {}
    base = str(data.get("base", "")).strip()
    err = _validate_base(base)
    if err:
        return jsonify({"ok": False, "error": "invalid_base", "message": err}), 400

    set_setting("ttml_api_base", base)
    if "token" in data:
        set_setting("ttml_api_token", str(data.get("token") or "").strip())
    if "save_mode" in data:
        mode = str(data.get("save_mode") or "").strip().lower()
        if mode not in SAVE_MODES:
            return jsonify({"ok": False, "error": "invalid_save_mode",
                            "message": "保存方式只能是 sidecar / embed / both"}), 400
        set_setting("ttml_save_mode", mode)

    payload = _config_payload(check=False)
    if payload["configured"]:
        payload["service"] = ttml_service.health()
    return jsonify(payload)


@ttml_bp.route("/api/ttml/test", methods=["POST"])
@require_auth
def api_ttml_test():
    data = request.get_json(force=True, silent=True) or {}
    base = str(data.get("base", "")).strip()
    if base:
        err = _validate_base(base)
        if err:
            return jsonify({"ok": False, "error": "invalid_base", "message": err}), 400
    token = data.get("token")
    info = ttml_service.health(base=base or None, token=str(token) if token else None)
    return jsonify({"ok": bool(info.get("ok")), "service": info})


# ═══════════════════════════════════════════════════════════
# 服务状态
# ═══════════════════════════════════════════════════════════


@ttml_bp.route("/api/ttml/status", methods=["GET"])
@require_auth
def api_ttml_status():
    cfg = ttml_service.resolve_config()
    info = ttml_service.health()
    return jsonify({
        "ok": bool(info.get("ok")),
        "configured": {"base": cfg["base"], "source": cfg["source"],
                       "auth": bool(cfg["token"])},
        "service": info,
    })


@ttml_bp.route("/api/ttml/refresh", methods=["POST"])
@require_auth
def api_ttml_refresh():
    # 索引由 lain-ttml-api 自行维护，这里只是触发一次健康检查（用于前端重试）
    return jsonify({"ok": True, "service": ttml_service.health()})


# ═══════════════════════════════════════════════════════════
# 搜索
# ═══════════════════════════════════════════════════════════


@ttml_bp.route("/api/ttml/search", methods=["GET"])
@require_auth
def api_ttml_search():
    track_id = request.args.get("track_id", type=int)
    title = (request.args.get("title") or "").strip()
    artist = (request.args.get("artist") or "").strip()
    album = (request.args.get("album") or "").strip()
    keyword = (request.args.get("q") or "").strip()
    limit = request.args.get("limit", type=int) or 20

    if track_id:
        row = get_track_by_id(track_id)
        if not row:
            return jsonify({"ok": False, "error": "track_not_found"}), 404
        title = title or (row["title"] or "")
        artist = artist or (row["artist"] or "")
        album = album or (row["album"] or "")

    if not (title or artist or album or keyword):
        return jsonify({"ok": False, "error": "empty_query"}), 400

    try:
        data = ttml_service.search(title, artist, album, keyword, limit)
    except TtmlApiError as exc:
        return _api_error(exc)

    return jsonify({
        "ok": True,
        "query": data["query"],
        "total": data["total"],
        "results": data["items"],
        "service": {"base": ttml_service.resolve_config()["base"]},
    })


# ═══════════════════════════════════════════════════════════
# 取词
# ═══════════════════════════════════════════════════════════


@ttml_bp.route("/api/ttml/fetch", methods=["GET"])
@require_auth
def api_ttml_fetch():
    source = (request.args.get("source") or "").strip()
    ident = (request.args.get("id") or "").strip()
    if not source or not ident:
        return jsonify({"ok": False, "error": "missing_params"}), 400

    res = ttml_service.fetch_ttml(source, ident)
    if not res.get("ok"):
        if res.get("error") == "not_configured":
            return jsonify({"ok": False, "error": "ttml_not_configured",
                            "message": "尚未配置 TTML 歌词服务"}), 400
        if res.get("code") == 504:
            return jsonify({"ok": False, "error": "upstream_timeout",
                            "message": res.get("message", "拉取 TTML 超时，请稍后重试"),
                            "source": source, "id": ident}), 504
        if res.get("code") == 502:
            return jsonify({"ok": False, "error": "upstream_unreachable",
                            "message": res.get("message", "无法连接 TTML 服务"),
                            "source": source, "id": ident}), 502
        code = 404 if res.get("code") == 404 else 502
        return jsonify({"ok": False, "error": res.get("error", "fetch_failed"),
                        "message": res.get("message", ""),
                        "source": source, "id": ident}), code

    return jsonify({
        "ok": True,
        "ttml": res["ttml"],
        "source": source,
        "id": ident,
        "cached": res.get("cached", False),
        "format": ttml_service.detect_format(res["ttml"]),
        "summary": ttml_service.summarize_ttml(res["ttml"]),
    })


# ═══════════════════════════════════════════════════════════
# 歌曲本地歌词状态 / 读写
# ═══════════════════════════════════════════════════════════


@ttml_bp.route("/api/tracks/<int:track_id>/lyrics-state", methods=["GET"])
@require_auth
def api_track_lyrics_state(track_id: int):
    row, err = _track(track_id)
    if err:
        return err
    embedded = get_lyrics(row["path"]) if row["has_lyrics"] else None
    state = ttml_service.track_lyrics_state(row["path"], embedded)
    return jsonify({"ok": True, "track": dict(row), "state": state, "lyrics_text": embedded})


@ttml_bp.route("/api/tracks/<int:track_id>/ttml", methods=["GET"])
@require_auth
def api_track_get_ttml(track_id: int):
    row, err = _track(track_id)
    if err:
        return err
    text = ttml_service.read_sidecar(row["path"])
    source = "sidecar"
    if text is None:
        # 没有边车文件时，内嵌歌词本身可能是 TTML（保存方式设为 embed 的情况）
        embedded = get_lyrics(row["path"]) or ""
        if ttml_service.detect_format(embedded)["format"] == "ttml":
            text = embedded
            source = "tag"
        else:
            return jsonify({"ok": False, "error": "no_ttml"}), 404
    return jsonify({
        "ok": True,
        "ttml": text,
        "path": str(ttml_service.sidecar_path(row["path"])) if source == "sidecar" else "",
        "source": source,
        "format": ttml_service.detect_format(text),
        "summary": ttml_service.summarize_ttml(text),
    })


@ttml_bp.route("/api/tracks/<int:track_id>/ttml", methods=["PUT"])
@require_auth
def api_track_save_ttml(track_id: int):
    row, err = _track(track_id)
    if err:
        return err
    data = request.get_json(force=True, silent=True) or {}
    text = data.get("ttml", "")
    if text and ttml_service.detect_format(text)["format"] != "ttml":
        return jsonify({"ok": False, "error": "not_ttml"}), 400
    mode = _save_mode()
    path = None
    embedded_changed = False
    try:
        if mode in ("sidecar", "both"):
            path = ttml_service.write_sidecar(row["path"], text) if text else None
            if not text:
                ttml_service.write_sidecar(row["path"], "")
        elif mode == "embed":
            # 只写内嵌：清掉旧边车，避免它继续优先生效（用户不想留文件）
            ttml_service.write_sidecar(row["path"], "")
        if mode in ("embed", "both"):
            embedded_changed = _write_embedded_ttml(row["path"], text)
    except OSError as exc:
        return jsonify({"ok": False, "error": f"write_failed: {exc}"}), 500

    updates = {"has_ttml": 1 if (path or text) else 0}
    if embedded_changed:
        updates["has_lyrics"] = 1 if text else 0
    update_track_metadata(track_id, updates)
    return jsonify({
        "ok": True,
        "path": path,
        "save_mode": mode,
        "format": ttml_service.detect_format(text),
    })


@ttml_bp.route("/api/tracks/<int:track_id>/ttml", methods=["DELETE"])
@require_auth
def api_track_delete_ttml(track_id: int):
    row, err = _track(track_id)
    if err:
        return err
    ttml_service.write_sidecar(row["path"], "")
    cleared = _write_embedded_ttml(row["path"], "")
    updates = {"has_ttml": 0}
    if cleared:
        updates["has_lyrics"] = 0
    update_track_metadata(track_id, updates)
    return jsonify({"ok": True})


# ═══════════════════════════════════════════════════════════
# 工具：格式识别
# ═══════════════════════════════════════════════════════════


@ttml_bp.route("/api/ttml/detect", methods=["POST"])
@require_auth
def api_ttml_detect():
    data = request.get_json(force=True, silent=True) or {}
    return jsonify({"ok": True, "format": ttml_service.detect_format(data.get("text", ""))})
