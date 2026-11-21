"""模型和插件共用的凭据文件。更新一个条目时保留其他配置。"""

import json
import os
import threading
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

_lock = threading.Lock()


def secrets_path(db_path: str | Path | None = None) -> Path:
    if os.environ.get("PCA_SECRETS"):
        return Path(os.environ["PCA_SECRETS"])
    db = str(db_path or os.environ.get("PCA_DB") or "data/console.db")
    return (Path("data") if db == ":memory:" else Path(db).parent) / "secrets.json"


def read_secrets(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def set_secret(path: Path, section: str, key: str, value: Any) -> None:
    with _lock:
        data = read_secrets(path)
        entries = data.setdefault(section, {})
        if value:
            entries[key] = value
        else:
            entries.pop(key, None)
        path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as tmp:
            temp_path = Path(tmp.name)
            try:
                json.dump(data, tmp, ensure_ascii=False, indent=2)
                tmp.close()
                temp_path.replace(path)
            finally:
                temp_path.unlink(missing_ok=True)
