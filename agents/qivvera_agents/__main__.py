"""python -m qivvera_agents: starts the service. Listens on 127.0.0.1 unless QIVVERA_AGENTS_HOST says otherwise
(the container sets 0.0.0.0 and publishes the port on 127.0.0.1 only).

Local development only: QIVVERA_AGENTS_RELOAD=true (set by `npm run agents:dev`) restarts the service whenever a .py
file in this package changes. uvicorn can only reload an app it builds itself, so it then imports `app_from_env`,
which reads the settings again in each restarted process. Any other value keeps the deployed behaviour."""
import os
import sys
from pathlib import Path

import uvicorn

from .app import create_app
from .config import ConfigError, load_settings


def app_from_env():
    """The app, built from the environment: the factory uvicorn's reloader calls after every restart."""
    return create_app(load_settings(os.environ))


def main() -> int:
    try:
        settings = load_settings(os.environ)
    except ConfigError as error:
        print(str(error), file=sys.stderr)
        return 2
    options = dict(host=os.environ.get('QIVVERA_AGENTS_HOST', '127.0.0.1'), port=int(os.environ.get('QIVVERA_AGENTS_PORT', '8700')),
                   access_log=False, server_header=False, proxy_headers=False)
    if os.environ.get('QIVVERA_AGENTS_RELOAD') == 'true':
        uvicorn.run('qivvera_agents.__main__:app_from_env', factory=True, reload=True,
                    reload_dirs=[str(Path(__file__).parent)], **options)
    else:
        uvicorn.run(create_app(settings), **options)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
