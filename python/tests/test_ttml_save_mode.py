"""TTML 保存方式（sidecar / embed / both）的回归测试。

背景：默认保存会在歌曲旁边写一个 .ttml 边车；有些用户只需要写进歌曲内嵌歌词，
不要额外文件。设置项 `ttml_save_mode` 控制：sidecar（默认）/ embed / both。
"""

import time

import pytest

from repository.settings_repository import set_setting
from services import ttml_service
from utils.metadata import get_lyrics

SAMPLE_TTML = """<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml"><body><div>
  <p begin="00:00.000" end="00:03.000"><span begin="00:00.000" end="00:03.000">テ</span></p>
</div></body></tt>"""


def _insert_mp3(app_ctx, library, path) -> int:
    from models.db import get_db

    db = get_db()
    now = time.time()
    db.execute(
        """INSERT INTO tracks (path, filename, ext, size, mtime, ctime, title, artist, album,
               has_cover, has_lyrics, has_ttml, pending, scanned_at, library_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (str(path), path.name, "mp3", path.stat().st_size, now, now,
         "t", "a", "al", 0, 0, 0, 0, now, library["id"]),
    )
    db.commit()
    return db.execute("SELECT id FROM tracks WHERE path=?", (str(path),)).fetchone()["id"]


@pytest.fixture()
def mp3_track(app_ctx, library, tmp_path, mp3_data):
    path = tmp_path / "01. Song.mp3"
    path.write_bytes(mp3_data)
    return _insert_mp3(app_ctx, library, path), path


def _set_mode(app_ctx, mode):
    set_setting("ttml_save_mode", mode)


def test_default_mode_is_sidecar(client, app_ctx):
    body = client.get("/api/ttml/config").get_json()
    assert body["save_mode"] == "sidecar"


def test_sidecar_mode_writes_file_only(client, app_ctx, mp3_track):
    track_id, path = mp3_track
    _set_mode(app_ctx, "sidecar")

    resp = client.put(f"/api/tracks/{track_id}/ttml", json={"ttml": SAMPLE_TTML})
    assert resp.status_code == 200
    assert ttml_service.sidecar_path(str(path)).exists(), "应写 .ttml 边车"
    assert get_lyrics(str(path)) is None, "sidecar 模式不应改动内嵌歌词"


def test_embed_mode_writes_embedded_only(client, app_ctx, mp3_track):
    track_id, path = mp3_track
    _set_mode(app_ctx, "embed")

    resp = client.put(f"/api/tracks/{track_id}/ttml", json={"ttml": SAMPLE_TTML})
    assert resp.status_code == 200
    assert not ttml_service.sidecar_path(str(path)).exists(), "不应留下 .ttml 文件"
    embedded = get_lyrics(str(path)) or ""
    assert "<tt" in embedded

    state = client.get(f"/api/tracks/{track_id}/lyrics-state").get_json()["state"]
    assert state["format"] == "ttml" and state["ttml"], "内嵌 TTML 应能被识别并带回文本"

    got = client.get(f"/api/tracks/{track_id}/ttml").get_json()
    assert got["ok"] is True and got["source"] == "tag"


def test_both_mode_writes_file_and_embedded(client, app_ctx, mp3_track):
    track_id, path = mp3_track
    _set_mode(app_ctx, "both")

    client.put(f"/api/tracks/{track_id}/ttml", json={"ttml": SAMPLE_TTML})
    assert ttml_service.sidecar_path(str(path)).exists()
    assert "<tt" in (get_lyrics(str(path)) or "")


def test_embed_mode_clears_only_ttml_lyrics(client, app_ctx, mp3_track):
    track_id, path = mp3_track
    _set_mode(app_ctx, "embed")
    client.put(f"/api/tracks/{track_id}/ttml", json={"ttml": SAMPLE_TTML})
    assert "<tt" in (get_lyrics(str(path)) or "")

    client.put(f"/api/tracks/{track_id}/ttml", json={"ttml": ""})
    assert get_lyrics(str(path)) is None


def test_embed_mode_does_not_delete_plain_lyrics(client, app_ctx, mp3_track):
    from utils.metadata import write_lyrics

    track_id, path = mp3_track
    write_lyrics(str(path), "[00:00.00]普通 LRC 歌词")
    _set_mode(app_ctx, "embed")

    client.put(f"/api/tracks/{track_id}/ttml", json={"ttml": ""})
    assert "普通 LRC 歌词" in (get_lyrics(str(path)) or ""), "不能误删非 TTML 歌词"


def test_delete_ttml_clears_sidecar_and_embedded(client, app_ctx, mp3_track):
    track_id, path = mp3_track
    _set_mode(app_ctx, "both")
    client.put(f"/api/tracks/{track_id}/ttml", json={"ttml": SAMPLE_TTML})
    assert ttml_service.sidecar_path(str(path)).exists()

    client.delete(f"/api/tracks/{track_id}/ttml")
    assert not ttml_service.sidecar_path(str(path)).exists()
    assert get_lyrics(str(path)) is None


def test_config_roundtrip_save_mode(client, app_ctx):
    resp = client.put(
        "/api/ttml/config",
        json={"base": "http://127.0.0.1:18384", "save_mode": "embed"},
    )
    assert resp.status_code == 200
    assert client.get("/api/ttml/config").get_json()["save_mode"] == "embed"

    bad = client.put("/api/ttml/config", json={"base": "", "save_mode": "nonsense"})
    assert bad.status_code == 400
