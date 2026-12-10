"""OGG / OGA / OPUS 支持回归测试。

夹具（python/tests/data/）是用 ffmpeg 生成的 0.6s 正弦波，已写入标题/艺术家/
专辑/歌词与内嵌封面。覆盖：读标签、读封面/歌词、写封面/歌词、导出封面，
以及扫描白名单与播放 MIME —— 这些是 Ogg 家族接入时最容易漏掉的点。

注意：.ogg/.oga 只是容器名，可能是 Vorbis、Opus 或 OggFLAC，实现按 mutagen
类型判断；这里三种都覆盖。
"""

import base64
import shutil
from pathlib import Path

import pytest

from services import scan_service
from utils import metadata

DATA_DIR = Path(__file__).resolve().parent / "data"
SAMPLES = ["sample.ogg", "sample.opus", "sample.oga"]


@pytest.fixture()
def sample(tmp_path):
    def _copy(name):
        target = tmp_path / name
        shutil.copy(DATA_DIR / name, target)
        return str(target)

    return _copy


# ── 读 ───────────────────────────────────────────────────


@pytest.mark.parametrize("name", SAMPLES)
def test_read_metadata(sample, name):
    meta = metadata.read_metadata(sample(name))
    assert meta["title"] == "測試曲"
    assert meta["artist"] == "測試藝人"
    assert meta["album"] == "測試專輯"
    assert meta["year"] == "2024"
    assert meta["track_num"] == 1
    assert meta["duration"] and meta["duration"] > 0
    assert meta["has_cover"] == 1, "Ogg 封面（METADATA_BLOCK_PICTURE）应被识别"
    assert meta["has_lyrics"] == 1, "Ogg 歌词（Vorbis Comment lyrics）应被识别"


def test_opus_sample_rate_fallback(sample):
    """OggOpus 没有 sample_rate 字段，入库时按 48kHz 兜底。"""
    meta = metadata.read_metadata(sample("sample.opus"))
    assert meta["sample_rate"] == 48000


@pytest.mark.parametrize("name", SAMPLES)
def test_get_cover_and_lyrics(sample, name):
    path = sample(name)
    cover = metadata.get_cover_b64(path)
    assert cover and cover.startswith("data:image/jpeg;base64,")
    assert len(base64.b64decode(cover.split(",", 1)[1])) > 100
    assert "テスト歌詞" in (metadata.get_lyrics(path) or "")


# ── 写 ───────────────────────────────────────────────────


@pytest.mark.parametrize("name", SAMPLES)
def test_write_cover_roundtrip(sample, name):
    path = sample(name)
    # 用夹具里已有的封面作为新封面数据，验证替换后能读回
    old = base64.b64decode(metadata.get_cover_b64(path).split(",", 1)[1])
    metadata.write_cover(path, old, "image/jpeg")
    again = metadata.get_cover_b64(path)
    assert again and base64.b64decode(again.split(",", 1)[1]) == old


@pytest.mark.parametrize("name", SAMPLES)
def test_write_lyrics_roundtrip(sample, name):
    path = sample(name)
    metadata.write_lyrics(path, "[00:05.00]新的歌词")
    assert metadata.get_lyrics(path) == "[00:05.00]新的歌词"
    metadata.write_lyrics(path, "")
    assert metadata.get_lyrics(path) is None


@pytest.mark.parametrize("name", SAMPLES)
def test_extract_cover_to_file(sample, name, tmp_path):
    out = tmp_path / "cover.jpg"
    assert metadata.extract_cover_to_file(sample(name), str(out)) is True
    assert out.exists() and out.stat().st_size > 100


# ── 接入点 ───────────────────────────────────────────────


def test_scan_accepts_ogg_family():
    assert {".ogg", ".oga", ".opus"} <= scan_service.AUDIO_EXTS


def test_audio_mime_for_ogg_family():
    from api.routes import AUDIO_MIME

    assert AUDIO_MIME[".ogg"] == "audio/ogg"
    assert AUDIO_MIME[".oga"] == "audio/ogg"
    assert AUDIO_MIME[".opus"] == "audio/ogg"


def test_upload_accepts_ogg_family():
    from api.routes import ALLOWED_UPLOAD_EXTS

    assert {"ogg", "oga", "opus"} <= ALLOWED_UPLOAD_EXTS
