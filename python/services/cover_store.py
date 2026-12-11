"""封面文件的落盘位置。

目标：不再按「标签名推导出的路径」在音乐库里造目录，避免出现只剩 cover.jpg 的文件夹。

- 专辑封面：优先放到专辑首曲的真实目录；若曲目直接散在音乐库根目录（没有专属目录），
  退到 ``DB_ROOT/covers/albums/<id>.jpg`` 缓存。
- 艺术家封面：只有 ``root/<artist.dir_name>`` 真实存在、且目录里确实有音频时才写进去；
  打散的单曲没有艺术家目录，退到 ``DB_ROOT/covers/artists/<id>.jpg``。
- 读取时兼容旧版本写在「标签推导目录」里的封面，避免升级后已有封面“消失”。
"""

from __future__ import annotations

from pathlib import Path

from config import DB_ROOT
from models.db import get_db
from repository.library_repository import get_library_root

COVER_FILENAME = "cover.jpg"
CACHE_ROOT = Path(DB_ROOT) / "covers"


def _safe_is_file(path) -> bool:
    try:
        return Path(path).is_file()
    except OSError:
        return False


def _safe_is_dir(path) -> bool:
    try:
        return Path(path).is_dir()
    except OSError:
        return False


def _root() -> Path | None:
    try:
        return get_library_root()
    except Exception:
        return None


def _audio_suffixes() -> tuple[str, ...]:
    # 延迟导入，避免与 scan_service 形成循环依赖
    from services.scan_service import AUDIO_EXTS

    return tuple(AUDIO_EXTS)


def has_audio(directory: Path) -> bool:
    """目录（递归）里是否存在音频文件。"""
    try:
        for entry in Path(directory).rglob("*"):
            if entry.is_file() and entry.suffix.lower() in _audio_suffixes():
                return True
    except OSError:
        return False
    return False


def _first_track_path(album_id: int) -> Path | None:
    row = (
        get_db()
        .execute(
            "SELECT path FROM tracks WHERE album_id=? "
            "ORDER BY disc_num, track_num, id LIMIT 1",
            (album_id,),
        )
        .fetchone()
    )
    if not row or not row["path"]:
        return None
    # 这里不能做 exists()/stat()：曲目可能位于无权限目录，stat 会抛 PermissionError。
    # 后续用 parent.is_dir() 判断即可（is_dir 会吞掉 OSError）。
    return Path(row["path"])


def _is_library_root(path: Path) -> bool:
    root = _root()
    if root is None:
        return False
    try:
        return Path(path).resolve() == Path(root).resolve()
    except OSError:
        return False


def album_track_dir(album_id: int) -> Path | None:
    """专辑首曲所在目录；散在库根时返回 None（不往库根写专辑封面）。"""
    path = _first_track_path(album_id)
    if path is None:
        return None
    parent = path.parent
    if _is_library_root(parent):
        return None
    return parent if _safe_is_dir(parent) else None


def legacy_album_dir(album_id: int) -> Path | None:
    """旧版本使用的「标签名推导目录」（root/<artist.dir_name>/<album.dir_name>）。"""
    row = (
        get_db()
        .execute(
            "SELECT albums.dir_name AS album_dir, artists.dir_name AS artist_dir "
            "FROM albums LEFT JOIN artists ON artists.id = albums.artist_id "
            "WHERE albums.id=?",
            (album_id,),
        )
        .fetchone()
    )
    root = _root()
    if not row or root is None or not row["artist_dir"] or not row["album_dir"]:
        return None
    return Path(root) / row["artist_dir"] / row["album_dir"]


def album_cover_write_path(album_id: int) -> Path:
    """新写／提取封面的目标位置。"""
    track_dir = album_track_dir(album_id)
    if track_dir is not None:
        return track_dir / COVER_FILENAME
    return CACHE_ROOT / "albums" / f"{album_id}.jpg"


def album_cover_existing(album_id: int) -> Path | None:
    """已经存在的专辑封面文件（优先新位置，其次旧位置，最后缓存）。"""
    track_dir = album_track_dir(album_id)
    candidates: list[Path] = []
    if track_dir is not None:
        candidates.append(track_dir / COVER_FILENAME)
    legacy = legacy_album_dir(album_id)
    if legacy is not None:
        candidates.append(legacy / COVER_FILENAME)
    candidates.append(CACHE_ROOT / "albums" / f"{album_id}.jpg")
    for path in candidates:
        if _safe_is_file(path):
            return path
    return None


def _artist_dir_name(artist_id: int) -> str | None:
    row = get_db().execute("SELECT dir_name FROM artists WHERE id=?", (artist_id,)).fetchone()
    return row["dir_name"] if row and row["dir_name"] else None


def artist_dir(artist_id: int) -> Path | None:
    """真实存在且含音频的艺术家目录；否则 None。"""
    root = _root()
    dir_name = _artist_dir_name(artist_id)
    if root is None or not dir_name:
        return None
    candidate = Path(root) / dir_name
    if not _safe_is_dir(candidate) or _is_library_root(candidate):
        return None
    return candidate if has_audio(candidate) else None


def artist_cover_write_path(artist_id: int) -> Path:
    """新写艺术家封面的目标位置。"""
    directory = artist_dir(artist_id)
    if directory is not None:
        return directory / COVER_FILENAME
    return CACHE_ROOT / "artists" / f"{artist_id}.jpg"


def artist_cover_existing(artist_id: int) -> Path | None:
    """已经存在的艺术家封面文件（DB 记录的旧路径优先，兼容升级前的封面）。"""
    row = get_db().execute("SELECT cover_path FROM artists WHERE id=?", (artist_id,)).fetchone()
    candidates: list[Path] = []
    if row and row["cover_path"]:
        candidates.append(Path(row["cover_path"]))
    directory = artist_dir(artist_id)
    if directory is not None:
        candidates.append(directory / COVER_FILENAME)
    root = _root()
    dir_name = _artist_dir_name(artist_id)
    if root is not None and dir_name:
        candidates.append(Path(root) / dir_name / COVER_FILENAME)
    candidates.append(CACHE_ROOT / "artists" / f"{artist_id}.jpg")
    for path in candidates:
        if _safe_is_file(path):
            return path
    return None


def ensure_parent(path: Path) -> Path:
    """确保封面文件的父目录存在（缓存目录需要创建；曲目目录本来就存在）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    return path
