"""通用键值设置仓库。

只存少量运行期可改的配置（如 TTML 服务地址），与环境变量形成
「数据库优先、环境变量兜底」的关系。
"""

from __future__ import annotations

import time

from models.db import get_db

DEFAULTS: dict[str, str] = {}


def get_setting(key: str, default: str | None = None) -> str | None:
    db = get_db()
    row = db.execute("SELECT value FROM app_settings WHERE key=?", (key,)).fetchone()
    if row is None:
        return DEFAULTS.get(key, default)
    return row["value"]


def set_setting(key: str, value: str | None) -> None:
    db = get_db()
    now = time.time()
    if value is None or value == "":
        db.execute("DELETE FROM app_settings WHERE key=?", (key,))
    else:
        db.execute(
            """INSERT INTO app_settings (key, value, updated_at) VALUES (?,?,?)
               ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at""",
            (key, value, now),
        )
    db.commit()


def get_settings(prefix: str = "") -> dict[str, str]:
    db = get_db()
    if prefix:
        rows = db.execute(
            "SELECT key, value FROM app_settings WHERE key LIKE ?", (prefix + "%",)
        ).fetchall()
    else:
        rows = db.execute("SELECT key, value FROM app_settings").fetchall()
    return {r["key"]: r["value"] for r in rows}
