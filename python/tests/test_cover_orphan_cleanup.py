"""封面落盘位置 + 无音频目录清理 + TTML 边车跟随整理。

背景：用户刮削后改名（A→A2 / 大小写变化），旧目录会留下只有 cover.jpg 的文件夹；
要避免的根源是"按标签名推导目录并创建"。这里验证新的落盘规则与清理逻辑。
"""

import io
import time
from pathlib import Path

import pytest

from models.db import get_db
from repository.album_repository import ensure_album
from repository.artist_repository import ensure_artist
from services import cover_store, format_service, scan_service


def _insert_track(app_ctx, library, path: Path, artist: str, album: str) -> dict:
    artist_id = ensure_artist(artist, library_id=library["id"])
    album_id = ensure_album(album, artist_id, library_id=library["id"])
    now = time.time()
    db = get_db()
    cur = db.execute(
        """INSERT INTO tracks (path, filename, ext, size, mtime, ctime, title, artist, album,
               artist_id, album_id, has_cover, has_lyrics, pending, scanned_at, library_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (str(path), path.name, path.suffix.lstrip("."), path.stat().st_size,
         now, now, path.stem, artist, album, artist_id, album_id, 0, 0, 0, now,
         library["id"]),
    )
    db.commit()
    return {"id": cur.lastrowid, "artist_id": artist_id, "album_id": album_id}


@pytest.fixture()
def organized_track(app_ctx, library, make_track):
    return make_track(name="01. Song.mp3")


@pytest.fixture()
def scattered_track(app_ctx, library, tmp_path, mp3_data):
    path = Path(library["path"]) / "A - Song.mp3"
    path.write_bytes(mp3_data)
    return _insert_track(app_ctx, library, path, "A", "B")


# ── 封面落盘位置 ────────────────────────────────────────


def test_album_cover_target_uses_track_dir(organized_track, app_ctx):
    target = cover_store.album_cover_write_path(organized_track["album_id"])
    track_dir = Path(organized_track["path"]).parent
    assert target == track_dir / "cover.jpg"


def test_album_cover_target_falls_back_to_cache_for_scattered(scattered_track, app_ctx):
    target = cover_store.album_cover_write_path(scattered_track["album_id"])
    assert target.parent == cover_store.CACHE_ROOT / "albums"


def test_artist_cover_target_uses_artist_dir_only_when_audio_exists(organized_track, app_ctx):
    target = cover_store.artist_cover_write_path(organized_track["artist_id"])
    artist_dir = Path(organized_track["path"]).parent.parent
    assert target == artist_dir / "cover.jpg"


def test_artist_cover_target_cache_when_scattered(scattered_track, app_ctx):
    target = cover_store.artist_cover_write_path(scattered_track["artist_id"])
    assert target.parent.name == "artists"


def test_album_cover_existing_finds_legacy_location(scattered_track, library):
    legacy = (
        Path(library["path"])
        / "A"
        / "B"
        / "cover.jpg"
    )
    legacy.parent.mkdir(parents=True, exist_ok=True)
    legacy.write_bytes(b"legacy")
    assert cover_store.album_cover_existing(scattered_track["album_id"]) == legacy


# ── 上传封面不创建孤儿目录 ────────────────────────────────


def test_artist_cover_upload_goes_to_cache_without_creating_dir(client, scattered_track, library):
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (40, 40), (10, 120, 200)).save(buf, "JPEG", quality=80)

    resp = client.post(
        f"/api/artists/{scattered_track['artist_id']}/cover",
        data={"cover": (io.BytesIO(buf.getvalue()), "cover.jpg")},
        content_type="multipart/form-data",
    )
    assert resp.status_code == 200
    assert "covers" in resp.get_json()["path"]
    assert not (Path(library["path"]) / "A").exists(), "不应为了封面创建艺术家目录"


# ── 清理无音频目录 ──────────────────────────────────────


def test_cleanup_removes_only_orphan_system_dirs(app_ctx, library, tmp_path):
    root = Path(library["path"])
    (root / "A").mkdir()
    (root / "A" / "cover.jpg").write_bytes(b"x")
    (root / "A" / "B").mkdir()
    (root / "A" / "B" / "cover.jpg").write_bytes(b"x")
    (root / "A" / "B" / "song.ttml").write_text("<tt/>", encoding="utf-8")
    (root / "C").mkdir()
    (root / "C" / "song.mp3").write_bytes(b"x")
    (root / "D").mkdir()
    (root / "D" / "cover.jpg").write_bytes(b"x")
    (root / "D" / "notes.txt").write_text("keep me", encoding="utf-8")

    removed = scan_service._cleanup_orphan_cover_dirs(str(root))
    assert removed == 2, "A 与 A/B 应被清理"
    assert not (root / "A").exists()
    assert (root / "C" / "song.mp3").exists(), "含音频的目录必须保留"
    assert (root / "D" / "notes.txt").exists(), "含用户文件的目录必须保留"


def test_cleanup_can_be_disabled(app_ctx, library, tmp_path):
    from repository.settings_repository import set_setting

    root = Path(library["path"])
    (root / "A").mkdir()
    (root / "A" / "cover.jpg").write_bytes(b"x")

    set_setting("cleanup_orphan_dirs", "0")
    try:
        assert scan_service._cleanup_orphan_cover_dirs(str(root)) == 0
        assert (root / "A" / "cover.jpg").exists()
    finally:
        set_setting("cleanup_orphan_dirs", "")


# ── 整理时 TTML 边车跟随 ─────────────────────────────────


def test_format_moves_ttml_sidecar(tmp_path):
    src = tmp_path / "old" / "01. Song.mp3"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"x")
    sidecar = src.with_suffix(".ttml")
    sidecar.write_text("<tt/>", encoding="utf-8")

    dst = tmp_path / "new" / "01. Song.mp3"
    dst.parent.mkdir(parents=True)
    src.rename(dst)
    format_service.move_sidecar(src, dst)

    assert not sidecar.exists()
    assert dst.with_suffix(".ttml").exists()
