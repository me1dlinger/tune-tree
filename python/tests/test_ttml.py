"""TTML 歌词服务与 API 的回归测试。

只测纯逻辑 + 用假数据替换网络，避免测试依赖 GitHub / 镜像可用性。
"""

import json
import time

import pytest

from services import ttml_service

SAMPLE_TTML = """<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
    xmlns:amll="http://www.example.com/ns/amll" xmlns:itunes="http://music.apple.com/lyric-ttml-internal"
    itunes:timing="Word" xml:lang="ja">
  <head><metadata>
    <ttm:agent type="person" xml:id="v1"/>
    <amll:meta key="musicName" value="春泥棒"/>
    <amll:meta key="artists" value="ヨルシカ"/>
  </metadata></head>
  <body><div begin="1.000" end="3.500">
    <p begin="1.000" end="2.000" itunes:key="L1" ttm:agent="v1">
      <span begin="1.000" end="1.400">高</span><span begin="1.400" end="2.000">架</span>
      <span ttm:role="x-translation" xml:lang="zh-CN">高架</span>
    </p>
    <p begin="2.500" end="3.500" itunes:key="L2" ttm:agent="v1">
      <span begin="2.500" end="3.500">橋</span>
    </p>
  </div></body>
</tt>
"""


# ═══════════════════════════════════════════════════════════
# 格式识别
# ═══════════════════════════════════════════════════════════


def test_detect_format_ttml():
    got = ttml_service.detect_format(SAMPLE_TTML)
    assert got["format"] == "ttml"
    assert got["lines"] == 2
    assert got["translations"] == 1
    assert got["title"] == "春泥棒"


def test_detect_format_lrc_and_enhanced():
    lrc = "[00:01.00]hello\n[00:03.50]world"
    assert ttml_service.detect_format(lrc)["format"] == "lrc"
    enhanced = "[00:01.00]<00:01.00>he<00:01.50>llo"
    assert ttml_service.detect_format(enhanced)["format"] == "lrc-enhanced"


def test_detect_format_plain_and_empty():
    assert ttml_service.detect_format("just some words")["format"] == "plain"
    assert ttml_service.detect_format("   ")["format"] == "empty"
    assert ttml_service.detect_format(None)["format"] == "empty"


# ═══════════════════════════════════════════════════════════
# 摘要 / 边车文件
# ═══════════════════════════════════════════════════════════


def test_summarize_ttml_counts():
    info = ttml_service.summarize_ttml(SAMPLE_TTML)
    assert info["lines"] == 2
    assert info["chars"] == 3
    assert info["translations"] == 1
    assert info["lang"] == "ja"


def test_sidecar_roundtrip(tmp_path):
    audio = tmp_path / "01. test.flac"
    audio.write_bytes(b"fake")
    assert ttml_service.read_sidecar(str(audio)) is None

    path = ttml_service.write_sidecar(str(audio), SAMPLE_TTML)
    assert path.endswith(".ttml")
    assert "<tt " in ttml_service.read_sidecar(str(audio))

    ttml_service.write_sidecar(str(audio), "")
    assert ttml_service.read_sidecar(str(audio)) is None
    assert not (tmp_path / "01. test.ttml").exists()


def test_track_lyrics_state_prefers_sidecar(tmp_path):
    audio = tmp_path / "x.flac"
    audio.write_bytes(b"fake")
    state = ttml_service.track_lyrics_state(str(audio), "[00:01.00]lrc")
    assert state["source"] == "tag"
    assert state["format"] == "lrc"

    ttml_service.write_sidecar(str(audio), SAMPLE_TTML)
    state = ttml_service.track_lyrics_state(str(audio), "[00:01.00]lrc")
    assert state["source"] == "ttml-sidecar"
    assert state["format"] == "ttml"
    assert state["embedded_format"] == "lrc"


# ═══════════════════════════════════════════════════════════
# 检索 / 取词（假 API，不触网）
# ═══════════════════════════════════════════════════════════

FAKE_ITEMS = [
    {
        "ttmlId": "1810759765", "source": "ncm", "sourceLabel": "NetEase Cloud Music",
        "title": "春泥棒", "artists": ["ヨルシカ"], "album": "春泥棒",
        "ttmlPath": "ncm-lyrics/1810759765.ttml",
        "ids": {"ncm": "1810759765", "qq": "293055026"}, "score": 160.0,
        "match": "title-exact+artist-exact",
    },
    {
        "ttmlId": "1545098596", "source": "am", "sourceLabel": "Apple Music",
        "title": "春泥棒", "artists": ["ヨルシカ"], "album": "春泥棒",
        "ttmlPath": "am-lyrics/1545098596.ttml",
        "ids": {"am": "1545098596", "ncm": "1810759765"}, "score": 160.0,
        "match": "title-exact+artist-exact",
    },
    {
        "ttmlId": "299", "source": "qq", "sourceLabel": "QQ Music",
        "title": "ただ君に晴れ", "artists": ["ヨルシカ"], "album": "負け犬",
        "ttmlPath": "qq-lyrics/299.ttml", "ids": {"qq": "299"}, "score": 120.0,
        "match": "title-exact",
    },
]


def test_map_and_dedupe_merges_sources(monkeypatch):
    monkeypatch.setattr(ttml_service, "_api_get", lambda *a, **k: {
        "total": len(FAKE_ITEMS), "limit": 20, "offset": 0, "items": FAKE_ITEMS,
    })
    data = ttml_service.search("春泥棒", "ヨルシカ")
    assert data["total"] == len(FAKE_ITEMS)
    # am / ncm 两篇同名同艺人 → 合并为一条，源都保留
    assert len(data["items"]) == 2
    first = data["items"][0]
    assert first["title"] == "春泥棒"
    assert {s["source"] for s in first["sources"]} == {"ncm", "am"}


def test_search_params_passthrough(monkeypatch):
    captured = {}

    def fake(path, params=None, timeout=None):
        captured["path"] = path
        captured["params"] = params
        return {"total": 0, "items": []}

    monkeypatch.setattr(ttml_service, "_api_get", fake)
    ttml_service.search("春泥棒", "", "春泥棒", limit=7)
    assert captured["path"] == "/api/search"
    assert captured["params"]["title"] == "春泥棒"
    assert captured["params"]["limit"] == 7
    assert captured["params"]["artist"] == ""


def test_search_propagates_api_error(monkeypatch):
    def boom(*a, **k):
        raise ttml_service.TtmlApiError(503, "index warming")

    monkeypatch.setattr(ttml_service, "_api_get", boom)
    with pytest.raises(ttml_service.TtmlApiError) as exc:
        ttml_service.search("x")
    assert exc.value.code == 503


def test_fetch_ttml_caches(monkeypatch, tmp_path):
    calls = []

    def fake(path, params=None, timeout=None):
        calls.append(path)
        return {"ttml": SAMPLE_TTML, "cached": False}

    monkeypatch.setattr(ttml_service, "_api_get", fake)
    monkeypatch.setattr(ttml_service, "FILE_DIR", tmp_path / "files")
    (tmp_path / "files").mkdir()

    first = ttml_service.fetch_ttml("ncm", "999")
    assert first["ok"] and first["cached"] is False
    assert calls == ["/api/lyric/ncm/999"]

    second = ttml_service.fetch_ttml("ncm", "999")
    assert second["ok"] and second["cached"] is True
    assert len(calls) == 1


def test_fetch_ttml_not_found(monkeypatch):
    def boom(*a, **k):
        raise ttml_service.TtmlApiError(404, "not found")

    monkeypatch.setattr(ttml_service, "_api_get", boom)
    got = ttml_service.fetch_ttml("ncm", "0")
    assert got["ok"] is False and got["code"] == 404


def test_health_unreachable(monkeypatch):
    monkeypatch.setattr(ttml_service, "TTML_API_BASE", "http://127.0.0.1:8383")

    def boom(*a, **k):
        raise ttml_service.TtmlApiError(0, "connection refused")

    monkeypatch.setattr(ttml_service, "_api_get", boom)
    info = ttml_service.health()
    assert info["ok"] is False
    assert "refused" in info["error"]


def test_health_not_configured(monkeypatch):
    monkeypatch.setattr(ttml_service, "TTML_API_BASE", "")
    info = ttml_service.health()
    assert info["ok"] is False and info["error"] == "not_configured"


def test_search_not_configured(monkeypatch):
    monkeypatch.setattr(ttml_service, "TTML_API_BASE", "")
    with pytest.raises(ttml_service.TtmlApiError) as exc:
        ttml_service.search("x")
    assert exc.value.msg == "not_configured"


def test_api_ttml_config_roundtrip(client, monkeypatch):
    monkeypatch.setattr(ttml_service, "TTML_API_BASE", "")
    r = client.get("/api/ttml/config")
    body = r.get_json()
    assert r.status_code == 200 and body["configured"] is False

    r = client.put("/api/ttml/config", json={"base": "ftp://bad"})
    assert r.status_code == 400

    r = client.put("/api/ttml/config", json={"base": "http://127.0.0.1:9"})
    assert r.status_code == 200
    assert r.get_json()["configured"] is True

    r = client.get("/api/ttml/config")
    assert r.get_json()["base"] == "http://127.0.0.1:9"


def test_normalize_strips_punct_and_width():
    assert ttml_service.normalize("春 泥棒！") == ttml_service.normalize("春泥棒")
    assert ttml_service.normalize("ＡＢＣ") == "abc"


# ═══════════════════════════════════════════════════════════
# API
# ═══════════════════════════════════════════════════════════


def _insert_track(app_ctx, library, path):
    from models.db import get_db

    db = get_db()
    now = time.time()
    db.execute(
        """INSERT INTO tracks (path, filename, ext, size, mtime, ctime, title, artist, album,
               has_cover, has_lyrics, pending, scanned_at, library_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (str(path), path.name, ".flac", 123, now, now, "春泥棒", "ヨルシカ", "春泥棒",
         0, 0, 0, now, library["id"]),
    )
    db.commit()
    return db.execute("SELECT id FROM tracks WHERE path=?", (str(path),)).fetchone()["id"]


def test_api_detect(client):
    r = client.post("/api/ttml/detect", json={"text": SAMPLE_TTML})
    assert r.status_code == 200
    assert r.get_json()["format"]["format"] == "ttml"


def test_api_track_ttml_crud(client, app_ctx, library, tmp_path):
    audio = tmp_path / "01. 春泥棒.flac"
    audio.write_bytes(b"fake")
    track_id = _insert_track(app_ctx, library, audio)

    r = client.put(f"/api/tracks/{track_id}/ttml", json={"ttml": SAMPLE_TTML})
    assert r.status_code == 200, r.get_json()
    assert r.get_json()["ok"] is True

    r = client.get(f"/api/tracks/{track_id}/ttml")
    assert r.status_code == 200
    assert "ttm:agent" in r.get_json()["ttml"]

    r = client.get(f"/api/tracks/{track_id}/lyrics-state")
    assert r.get_json()["state"]["format"] == "ttml"

    r = client.delete(f"/api/tracks/{track_id}/ttml")
    assert r.get_json()["ok"] is True
    assert client.get(f"/api/tracks/{track_id}/ttml").status_code == 404


def test_api_save_rejects_non_ttml(client, app_ctx, library, tmp_path):
    audio = tmp_path / "02.flac"
    audio.write_bytes(b"fake")
    track_id = _insert_track(app_ctx, library, audio)
    r = client.put(f"/api/tracks/{track_id}/ttml", json={"ttml": "[00:01.00]not ttml"})
    assert r.status_code == 400


def test_api_search(client, monkeypatch):
    monkeypatch.setattr(ttml_service, "search", lambda *a, **k: {
        "items": [{"title": "春泥棒", "artists": ["ヨルシカ"], "album": "",
                   "sources": [{"source": "ncm", "id": "1", "available": True, "label": "网易云"}],
                   "score": 160.0, "origin": "lain", "match": "title-exact", "ids": {}}],
        "total": 1, "query": {"title": "春泥棒", "artist": "ヨルシカ", "album": "", "q": ""},
    })
    r = client.get("/api/ttml/search?title=春泥棒&artist=ヨルシカ")
    body = r.get_json()
    assert r.status_code == 200
    assert body["results"][0]["title"] == "春泥棒"


def test_api_search_upstream_down(client, monkeypatch):
    def boom(*a, **k):
        raise ttml_service.TtmlApiError(503, "warming")

    monkeypatch.setattr(ttml_service, "search", boom)
    r = client.get("/api/ttml/search?title=x")
    assert r.status_code == 503
    assert r.get_json()["error"] == "ttml_api_error"


# ═══════════════════════════════════════════════════════════
# 取词超时（用户反馈：能搜到结果，点进去 502 "连接 TTML 服务超时"）
# ═══════════════════════════════════════════════════════════


def test_fetch_timeout_uses_longer_timeout(monkeypatch, tmp_path):
    """取词必须用独立的长超时（上游首次下载常 10s+），不能沿用搜索的 8s。"""
    seen = {}

    def fake(path, params=None, timeout=None):
        seen["timeout"] = timeout
        raise ttml_service.TtmlApiError(0, "连接 TTML 服务超时", kind="timeout")

    monkeypatch.setattr(ttml_service, "_api_get", fake)
    monkeypatch.setattr(ttml_service, "FILE_DIR", tmp_path / "files")
    (tmp_path / "files").mkdir()

    ttml_service.fetch_ttml("am", "1545098596")
    assert seen["timeout"] == ttml_service.TTML_FETCH_TIMEOUT
    assert ttml_service.TTML_FETCH_TIMEOUT > ttml_service.TTML_API_TIMEOUT


def test_fetch_timeout_maps_to_504(monkeypatch, tmp_path):
    def boom(*a, **k):
        raise ttml_service.TtmlApiError(0, "连接 TTML 服务超时", kind="timeout")

    monkeypatch.setattr(ttml_service, "_api_get", boom)
    monkeypatch.setattr(ttml_service, "FILE_DIR", tmp_path / "files")
    (tmp_path / "files").mkdir()

    got = ttml_service.fetch_ttml("am", "1545098596")
    assert got["ok"] is False
    assert got["code"] == 504 and got["error"] == "upstream_timeout"
    assert "重试" in got["message"]


def test_fetch_unreachable_maps_to_502(monkeypatch, tmp_path):
    def boom(*a, **k):
        raise ttml_service.TtmlApiError(0, "无法连接", kind="unreachable")

    monkeypatch.setattr(ttml_service, "_api_get", boom)
    monkeypatch.setattr(ttml_service, "FILE_DIR", tmp_path / "files")
    (tmp_path / "files").mkdir()

    got = ttml_service.fetch_ttml("am", "1")
    assert got["ok"] is False
    assert got["code"] == 502 and got["error"] == "upstream_unreachable"


def test_api_fetch_timeout_returns_504(client, monkeypatch):
    monkeypatch.setattr(ttml_service, "fetch_ttml", lambda *a, **k: {
        "ok": False, "error": "upstream_timeout", "code": 504,
        "message": "拉取 TTML 超时（服务端 30s 未返回）。首次下载通常较慢，请稍后重试，或换一个音源。",
        "source": "am", "id": "1545098596",
    })
    r = client.get("/api/ttml/fetch?source=am&id=1545098596")
    assert r.status_code == 504
    body = r.get_json()
    assert body["ok"] is False and body["error"] == "upstream_timeout"
    assert "重试" in body["message"]


def test_api_fetch_unreachable_returns_502(client, monkeypatch):
    monkeypatch.setattr(ttml_service, "fetch_ttml", lambda *a, **k: {
        "ok": False, "error": "upstream_unreachable", "code": 502,
        "message": "无法连接 TTML 服务，请检查服务地址与端口。", "source": "am", "id": "1",
    })
    r = client.get("/api/ttml/fetch?source=am&id=1")
    assert r.status_code == 502
    assert r.get_json()["error"] == "upstream_unreachable"
