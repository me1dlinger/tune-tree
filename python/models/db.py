"""
数据库模块
"""

import os
import sqlite3
import logging
import threading
from flask import g
from config import DB_PATH

logger = logging.getLogger("tunetree")

_local = threading.local()


def _apply_pragmas(db: sqlite3.Connection):
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA synchronous=NORMAL")
    db.execute("PRAGMA cache_size=-64000")
    db.execute("PRAGMA busy_timeout=5000")


def _create_db_connection() -> sqlite3.Connection:
    db = sqlite3.connect(DB_PATH, detect_types=sqlite3.PARSE_DECLTYPES)
    db.row_factory = sqlite3.Row
    _apply_pragmas(db)
    return db


def get_db() -> sqlite3.Connection:
    if "db" not in g:
        g.db = _create_db_connection()
    return g.db


def get_db_background() -> sqlite3.Connection:
    """Get DB connection for background threads (scheduler, scan workers).

    Uses thread-local storage instead of Flask ``g`` so it works outside
    request / app contexts.
    """
    if not hasattr(_local, "db") or _local.db is None:
        _local.db = _create_db_connection()
    return _local.db


def close_db(exc=None):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def close_db_background():
    """Close the background-thread connection, if one exists."""
    db = getattr(_local, "db", None)
    if db is not None:
        try:
            db.close()
        except Exception:
            pass
        _local.db = None


def init_db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    db = sqlite3.connect(DB_PATH)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS artists (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            name            TEXT NOT NULL,
            name_normalized TEXT NOT NULL,
            dir_name        TEXT NOT NULL,
            cover_path      TEXT,
            library_id      INTEGER,
            created_at      REAL NOT NULL,
            updated_at      REAL NOT NULL,
            -- 头像刮削跳过标记（可逆）：cover_skip=1 表示不再自动获取头像
            cover_skip            INTEGER DEFAULT 0,
            cover_skip_reason     TEXT,   -- 目前只有 "user"（用户手动标记）
            cover_fetch_attempts  INTEGER DEFAULT 0,
            cover_fetch_failed_at REAL,
            cover_last_source     TEXT    -- netease/qq/upload/url
        );
        CREATE TABLE IF NOT EXISTS albums (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            title             TEXT NOT NULL,
            title_normalized  TEXT NOT NULL,
            artist_id         INTEGER NOT NULL,
            dir_name          TEXT NOT NULL,
            cover_path        TEXT,
            year              TEXT,
            library_id      INTEGER,
            created_at        REAL NOT NULL,
            updated_at        REAL NOT NULL
        );
        
        CREATE TABLE IF NOT EXISTS tracks (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            path        TEXT UNIQUE NOT NULL,
            filename    TEXT NOT NULL,
            ext         TEXT NOT NULL,
            size        INTEGER,
            mtime       REAL,
            ctime       REAL,
            title       TEXT,
            artist      TEXT,
            album       TEXT,
            album_artist TEXT,
            artist_id   INTEGER,
            album_id    INTEGER,
            library_id      INTEGER,
            track_artist TEXT,
            year        TEXT,
            track_num   INTEGER,
            disc_num    INTEGER,
            duration    REAL,
            sample_rate INTEGER,
            bitrate     INTEGER,
            has_cover   INTEGER DEFAULT 0,
            has_lyrics  INTEGER DEFAULT 0,
            organized   INTEGER DEFAULT 0,
            pending     INTEGER DEFAULT 0,
            missing_tags TEXT,
            scanned_at  REAL,
            scrape_failed INTEGER DEFAULT 0

        );

        CREATE TABLE IF NOT EXISTS scan_meta (
            key   TEXT PRIMARY KEY,
            value TEXT
        );
        CREATE TABLE IF NOT EXISTS op_log (
            id        INTEGER PRIMARY KEY AUTOINCREMENT,
            ts        TEXT NOT NULL,
            op_type   TEXT NOT NULL,
            message   TEXT,
            library_id INTEGER
        );
        CREATE TABLE IF NOT EXISTS track_cooldown (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            track_id    INTEGER NOT NULL,
            cooldown_until REAL NOT NULL,
            reason      TEXT NOT NULL,
            created_at  REAL NOT NULL
        );

        -- 相似艺术家反馈（A2）：记录「不是同一人 / 是同一人」的人工判断，
        -- 让后续检测不再重复报同一对。artist_a_id 恒为较小的 id（规范有序对）。
        CREATE TABLE IF NOT EXISTS artist_similarity_feedback (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            artist_a_id INTEGER NOT NULL,
            artist_b_id INTEGER NOT NULL,
            verdict     TEXT NOT NULL,
            reason      TEXT,
            created_at  REAL NOT NULL,
            updated_at  REAL NOT NULL,
            UNIQUE (artist_a_id, artist_b_id)
        );

        -- 通用键值设置（TTML 服务地址、token 等）
        CREATE TABLE IF NOT EXISTS app_settings (
            key        TEXT PRIMARY KEY,
            value      TEXT,
            updated_at REAL
        );

        CREATE TABLE IF NOT EXISTS task_config (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            scrape_enabled  INTEGER DEFAULT 0,
            organize_enabled INTEGER DEFAULT 0,
            interval_minutes INTEGER DEFAULT 60,
            created_at      REAL NOT NULL,
            updated_at      REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS task_status (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            task_type       TEXT NOT NULL,
            status          TEXT NOT NULL,
            last_run_at     REAL,
            last_success_at REAL,
            last_failure_at REAL,
            next_run_at     REAL,
            error_message   TEXT,
            run_count       INTEGER DEFAULT 0,
            success_count   INTEGER DEFAULT 0,
            failure_count   INTEGER DEFAULT 0,
            is_manual       INTEGER DEFAULT 0,
            updated_at      REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS music_libraries (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            name        TEXT NOT NULL,
            path        TEXT NOT NULL,
            is_default  INTEGER DEFAULT 0,
            needs_config INTEGER DEFAULT 0,
            created_at  REAL NOT NULL,
            updated_at  REAL NOT NULL
        );
    """)
    for alter_sql in [
        "ALTER TABLE tracks ADD COLUMN scrape_failed INTEGER DEFAULT 0;",
        "ALTER TABLE tracks ADD COLUMN artist_id INTEGER;",
        "ALTER TABLE tracks ADD COLUMN album_id INTEGER;",
        "ALTER TABLE tracks ADD COLUMN track_artist TEXT;",
        "ALTER TABLE tracks ADD COLUMN library_id INTEGER;",
        "ALTER TABLE tracks ADD COLUMN has_ttml INTEGER DEFAULT 0;",
        "ALTER TABLE artists ADD COLUMN library_id INTEGER;",
        "ALTER TABLE albums ADD COLUMN library_id INTEGER;",
        "ALTER TABLE op_log ADD COLUMN library_id INTEGER;",
        "ALTER TABLE artists ADD COLUMN cover_skip INTEGER DEFAULT 0;",
        "ALTER TABLE artists ADD COLUMN cover_skip_reason TEXT;",
        "ALTER TABLE artists ADD COLUMN cover_fetch_attempts INTEGER DEFAULT 0;",
        "ALTER TABLE artists ADD COLUMN cover_fetch_failed_at REAL;",
        "ALTER TABLE artists ADD COLUMN cover_last_source TEXT;",
    ]:
        try:
            db.execute(alter_sql)
        except sqlite3.OperationalError:
            pass

    # 必须先清理 artists 的历史唯一约束，再重建索引（见函数说明）
    _migrate_artists_drop_legacy_unique(db)

    for idx_sql in [
        "CREATE INDEX IF NOT EXISTS idx_artist ON tracks(artist);",
        "CREATE INDEX IF NOT EXISTS idx_artists_library_id ON artists(library_id);",
        "CREATE INDEX IF NOT EXISTS idx_artists_dir_name_lib ON artists(dir_name, library_id);",
        "CREATE INDEX IF NOT EXISTS idx_artists_name_norm_lib ON artists(name_normalized, library_id);",
        "CREATE INDEX IF NOT EXISTS idx_albums_artist_id ON albums(artist_id);",
        "CREATE INDEX IF NOT EXISTS idx_albums_library_id ON albums(library_id);",
        "CREATE INDEX IF NOT EXISTS idx_album  ON tracks(album);",
        "CREATE INDEX IF NOT EXISTS idx_tracks_artist_id ON tracks(artist_id);",
        "CREATE INDEX IF NOT EXISTS idx_tracks_album_id ON tracks(album_id);",
        "CREATE INDEX IF NOT EXISTS idx_tracks_library_id ON tracks(library_id);",
        "CREATE INDEX IF NOT EXISTS idx_cooldown_track ON track_cooldown(track_id);",
        "CREATE INDEX IF NOT EXISTS idx_asf_pair ON artist_similarity_feedback(artist_a_id, artist_b_id);",
        "CREATE INDEX IF NOT EXISTS idx_asf_verdict ON artist_similarity_feedback(verdict);",
        "CREATE INDEX IF NOT EXISTS idx_cooldown_until ON track_cooldown(cooldown_until);",
        "CREATE INDEX IF NOT EXISTS idx_log_library_id ON op_log(library_id);",
    ]:
        try:
            db.execute(idx_sql)
        except sqlite3.OperationalError:
            pass

    _migrate_music_libraries(db)
    _migrate_library_id_to_tracks_albums(db)

    db.commit()
    db.close()


def _migrate_artists_drop_legacy_unique(db):
    """移除 artists 表的历史唯一约束，兼容多音乐库同名艺术家。

    早期 schema 在 artists 上建立了单列唯一索引
    ``idx_artists_name_norm(name_normalized)`` / ``idx_artists_dir_name(dir_name)``，
    以及列级 ``dir_name ... UNIQUE``（生成 ``sqlite_autoindex_artists_*``）。
    多音乐库下不同库允许存在同名艺术家，这些唯一约束会导致
    ``UNIQUE constraint failed: artists.name_normalized``。

    处理方式：
    - 存在列级 UNIQUE 产生的 autoindex 时必须重建表；
    - 其余命名唯一索引直接 DROP，随后 init_db 会重建为非唯一索引。

    ⚠️ 重建分支的列清单是硬编码的：artists 新增列时，
    ``CREATE TABLE artists_new`` 与 ``INSERT INTO artists_new ... SELECT``
    必须同步补上，否则老库升级会在重建表时静默丢列。
    """
    has_auto = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='index' AND name LIKE 'sqlite_autoindex_artists_%'"
    ).fetchone()
    if has_auto:
        db.executescript(
            """
            DROP TABLE IF EXISTS artists_new;
            CREATE TABLE artists_new (
                id              INTEGER PRIMARY KEY AUTOINCREMENT,
                name            TEXT NOT NULL,
                name_normalized TEXT NOT NULL,
                dir_name        TEXT NOT NULL,
                cover_path      TEXT,
                library_id      INTEGER,
                created_at      REAL NOT NULL,
                updated_at      REAL NOT NULL,
                cover_skip            INTEGER DEFAULT 0,
                cover_skip_reason     TEXT,
                cover_fetch_attempts  INTEGER DEFAULT 0,
                cover_fetch_failed_at REAL,
                cover_last_source     TEXT
            );
            INSERT INTO artists_new
                (id, name, name_normalized, dir_name, cover_path, library_id, created_at, updated_at,
                 cover_skip, cover_skip_reason, cover_fetch_attempts, cover_fetch_failed_at, cover_last_source)
            SELECT id, name, name_normalized, dir_name, cover_path, library_id, created_at, updated_at,
                 cover_skip, cover_skip_reason, cover_fetch_attempts, cover_fetch_failed_at, cover_last_source
            FROM artists;
            DROP TABLE artists;
            ALTER TABLE artists_new RENAME TO artists;
            """
        )
        logger.info("已重建 artists 表以移除列级唯一约束")

    for row in db.execute("PRAGMA index_list('artists')").fetchall():
        name = row[1]
        is_unique = row[2]
        if not is_unique or name.startswith("sqlite_autoindex_"):
            continue
        db.execute(f'DROP INDEX IF EXISTS "{name}"')
        logger.info(f"已移除去重艺术家唯一索引: {name}")


def _migrate_music_libraries(db):
    import time

    has_libraries = db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='music_libraries'"
    ).fetchone()
    if not has_libraries:
        return

    existing_libs = db.execute("SELECT COUNT(*) FROM music_libraries").fetchone()[0]
    if existing_libs > 0:
        return

    now = time.time()
    artist_count = db.execute("SELECT COUNT(*) FROM artists").fetchone()[0]
    music_root = None
    music_root = os.environ.get("MUSIC_ROOT", None)
    logger.info(f"当前音乐库路径: {music_root}")
    if music_root and os.path.isdir(music_root):
        cursor = db.execute(
            "INSERT INTO music_libraries (name, path, is_default, needs_config, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)",
            ("默认音乐库", music_root, now, now),
        )
        default_lib_id = cursor.lastrowid
        db.execute(
            "UPDATE artists SET library_id=? WHERE library_id IS NULL",
            (default_lib_id,),
        )
        logger.info(f"创建默认音乐库: {music_root} (id={default_lib_id})")
    elif artist_count > 0:
        cursor = db.execute(
            "INSERT INTO music_libraries (name, path, is_default, needs_config, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)",
            ("待配置音乐库", "", now, now),
        )
        default_lib_id = cursor.lastrowid
        db.execute(
            "UPDATE artists SET library_id=? WHERE library_id IS NULL",
            (default_lib_id,),
        )
        logger.info(f"创建待配置音乐库 (id={default_lib_id})，需用户手动配置路径")


def _migrate_library_id_to_tracks_albums(db):
    has_col = db.execute(
        "SELECT COUNT(*) FROM pragma_table_info('tracks') WHERE name='library_id'"
    ).fetchone()[0]
    if not has_col:
        return

    unbackfilled_tracks = db.execute(
        "SELECT COUNT(*) FROM tracks WHERE library_id IS NULL"
    ).fetchone()[0]
    if unbackfilled_tracks > 0:
        db.execute(
            "UPDATE tracks SET library_id=(SELECT a.library_id FROM artists a WHERE a.id=tracks.artist_id) WHERE library_id IS NULL AND artist_id IS NOT NULL"
        )
        logger.info(f"回填 tracks.library_id: {unbackfilled_tracks} 条记录")

    unbackfilled_albums = db.execute(
        "SELECT COUNT(*) FROM albums WHERE library_id IS NULL"
    ).fetchone()[0]
    if unbackfilled_albums > 0:
        db.execute(
            "UPDATE albums SET library_id=(SELECT a.library_id FROM artists a WHERE a.id=albums.artist_id) WHERE library_id IS NULL AND artist_id IS NOT NULL"
        )
        logger.info(f"回填 albums.library_id: {unbackfilled_albums} 条记录")
