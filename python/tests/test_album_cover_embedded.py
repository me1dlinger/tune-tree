"""专辑封面存在性必须与 GET /cover 的兜底口径一致。

回归背景：上传无标签的歌 → 刮削写入内嵌封面（此时磁盘上还没有 cover.jpg），
专辑卡片却显示占位图，点开侧栏又能看到封面。原因是 `/cover/exists` 只判断
`cover.jpg` 是否存在，而 GET `/cover` 会临时从曲目内嵌封面提取落盘。
"""

import io
from pathlib import Path

import pytest


def _set_has_cover(track_id: int, value: int = 1) -> None:
    from models.db import get_db

    db = get_db()
    db.execute("UPDATE tracks SET has_cover=? WHERE id=?", (value, track_id))
    db.commit()


def _mp3_with_cover(mp3_data: bytes, tmp_path) -> bytes:
    """给最小 MP3 塞一张真 JPEG 封面（ID3 APIC）。"""
    from mutagen.id3 import APIC, ID3
    from PIL import Image

    img = Image.new("RGB", (64, 64), (30, 90, 200))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=80)

    path = tmp_path / "cover-src.mp3"
    path.write_bytes(mp3_data)
    tags = ID3(str(path))
    tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="Cover", data=buf.getvalue()))
    tags.save(str(path))
    data = path.read_bytes()
    path.unlink()
    return data


def test_album_cover_exists_true_with_embedded_cover(client, library, make_track):
    track = make_track(name="01. Song.mp3")
    _set_has_cover(track["id"], 1)

    cover_file = Path(library["path"]) / track["artist"] / track["album"] / "cover.jpg"
    assert not cover_file.exists(), "前提：磁盘上还没有 cover.jpg"

    body = client.get(f"/api/albums/{track['album_id']}/cover/exists").get_json()
    assert body["exists"] is True, "曲目有内嵌封面时，exists 也应为 true"


def test_album_cover_exists_false_when_no_cover_anywhere(client, library, make_track):
    track = make_track(name="02. Song.mp3", album="无封面专辑")
    body = client.get(f"/api/albums/{track['album_id']}/cover/exists").get_json()
    assert body["exists"] is False


def test_covers_batch_reports_embedded_cover(client, library, make_track):
    with_cover = make_track(name="a.mp3", album="专辑A")
    without = make_track(name="b.mp3", album="专辑B")
    _set_has_cover(with_cover["id"], 1)

    body = client.post(
        "/api/covers/batch",
        json={"album_ids": [with_cover["album_id"], without["album_id"]]},
    ).get_json()
    assert body["albums"][str(with_cover["album_id"])] is True
    assert body["albums"][str(without["album_id"])] is False


def test_album_cover_get_extracts_embedded_cover(client, library, make_track, mp3_data, tmp_path):
    data = _mp3_with_cover(mp3_data, tmp_path)
    track = make_track(name="03. Song.mp3", album="提取封面", data=data)
    _set_has_cover(track["id"], 1)

    resp = client.get(f"/api/albums/{track['album_id']}/cover")
    assert resp.status_code == 200
    assert resp.mimetype == "image/jpeg"
    assert len(resp.data) > 100

    cover_file = Path(library["path"]) / track["artist"] / track["album"] / "cover.jpg"
    assert cover_file.exists(), "GET 应把内嵌封面提取落盘，供后续请求复用"


def test_album_cover_get_404_without_any_cover(client, library, make_track):
    track = make_track(name="04. Song.mp3", album="完全无封面")
    resp = client.get(f"/api/albums/{track['album_id']}/cover")
    assert resp.status_code == 404
