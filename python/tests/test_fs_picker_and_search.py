"""服务端目录选择器 + 文件页全库搜索的回归测试。

- /api/fs/list：只列子目录、可上溯、可限制浏览边界
- /api/files?deep=true&search=：在整棵子树里找目录与文件（含非音频）
"""

import pytest


def _seed_nested(root):
    (root / "ArtistA" / "AlbumX").mkdir(parents=True)
    (root / "ArtistA" / "AlbumX" / "01. Song.mp3").write_bytes(b"x")
    (root / "ArtistA" / "AlbumX" / "cover.jpg").write_bytes(b"x")
    (root / "ArtistA" / "AlbumX" / "01. Song.ttml").write_text("<tt/>", encoding="utf-8")
    (root / "ArtistB").mkdir()
    (root / "ArtistB" / "02. Other.flac").write_bytes(b"x")


# ── 目录选择器 ───────────────────────────────────────────


def test_fs_list_returns_only_subdirs(client, library, tmp_music_root):
    (tmp_music_root / "ArtistA").mkdir()
    (tmp_music_root / "ArtistB").mkdir()
    (tmp_music_root / "ArtistA" / "Album").mkdir()
    (tmp_music_root / "loose.mp3").write_bytes(b"x")

    body = client.get("/api/fs/list", query_string={"path": str(tmp_music_root)}).get_json()
    assert body["ok"] is True
    assert [d["name"] for d in body["dirs"]] == ["ArtistA", "ArtistB"]
    assert body["path"] == str(tmp_music_root.resolve())
    assert body["parent"]
    assert "loose.mp3" not in [d["name"] for d in body["dirs"]], "目录选择器不应列出文件"


def test_fs_list_rejects_file_and_missing_path(client, tmp_path):
    target = tmp_path / "x.mp3"
    target.write_bytes(b"x")
    assert client.get("/api/fs/list", query_string={"path": str(target)}).status_code == 400
    missing = client.get("/api/fs/list", query_string={"path": str(tmp_path / "nope")})
    assert missing.status_code == 404
    assert missing.get_json()["error"] == "not_found"


def test_fs_list_default_start_is_a_directory(client):
    body = client.get("/api/fs/list").get_json()
    assert body["ok"] is True
    assert body["path"]


def test_fs_list_respects_browse_root(client, tmp_path, monkeypatch):
    root = tmp_path / "browse"
    (root / "sub").mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    monkeypatch.setenv("MUSIC_BROWSE_ROOT", str(root))

    assert client.get("/api/fs/list", query_string={"path": str(root)}).status_code == 200
    denied = client.get("/api/fs/list", query_string={"path": str(outside)})
    assert denied.status_code == 403
    assert denied.get_json()["error"] == "out_of_root"


# ── 全库搜索 ────────────────────────────────────────────


def test_deep_search_finds_nested_files(client, library, tmp_music_root):
    _seed_nested(tmp_music_root)
    body = client.get(
        "/api/files", query_string={"deep": "true", "search": "song"}
    ).get_json()

    assert body["deep"] is True
    assert body["truncated"] is False
    names = {i["name"] for i in body["items"]}
    assert {"01. Song.mp3", "01. Song.ttml"} <= names
    assert any(i["path"] == "ArtistA/AlbumX/01. Song.mp3" for i in body["items"])


def test_deep_search_is_case_insensitive(client, library, tmp_music_root):
    _seed_nested(tmp_music_root)
    body = client.get(
        "/api/files", query_string={"deep": "true", "search": "SONG"}
    ).get_json()
    assert body["total"] == 2


def test_deep_search_includes_directories(client, library, tmp_music_root):
    _seed_nested(tmp_music_root)
    body = client.get(
        "/api/files", query_string={"deep": "true", "search": "artist"}
    ).get_json()
    assert [i["name"] for i in body["items"] if i["is_dir"]] == ["ArtistA", "ArtistB"]


def test_deep_search_finds_non_audio_files(client, library, tmp_music_root):
    _seed_nested(tmp_music_root)
    body = client.get(
        "/api/files", query_string={"deep": "true", "search": "cover"}
    ).get_json()
    assert [i["name"] for i in body["items"]] == ["cover.jpg"]
    assert body["items"][0]["is_audio"] is False


def test_shallow_search_unchanged(client, library, tmp_music_root):
    """不带 deep 时行为不变：只在当前目录里过滤（这是 batch-scrape 依赖的语义）。"""
    _seed_nested(tmp_music_root)
    body = client.get("/api/files", query_string={"search": "song"}).get_json()
    assert body["total"] == 0
    root_items = client.get("/api/files").get_json()["items"]
    assert {i["name"] for i in root_items} == {"ArtistA", "ArtistB"}
