"""Local start: `python3 main.py` from agents/, inside the virtual environment.

The service itself is the qivvera_agents package; its entry point is qivvera_agents/__main__.py (`python -m
qivvera_agents`, which the Docker image uses). This file only adds what local work needs first:
- reads agents/.env.local (KEY=VALUE lines; values already set in the shell win), so no `source` is needed;
- restarts the service whenever a .py file in qivvera_agents changes (QIVVERA_AGENTS_RELOAD=true unless set).
The settings are still checked by qivvera_agents/config.py: a missing token or backend address stops the start.
"""
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw in path.read_text(encoding='utf-8').splitlines():
        line = raw.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        key, value = line.split('=', 1)
        key, value = key.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
            value = value[1:-1]
        os.environ.setdefault(key, value)


if __name__ == '__main__':
    os.chdir(HERE)                       # the package and .env.local are found from here, wherever you start it
    sys.path.insert(0, str(HERE))
    load_env_file(HERE / '.env.local')
    os.environ.setdefault('QIVVERA_AGENTS_RELOAD', 'true')
    from qivvera_agents.__main__ import main
    raise SystemExit(main())
