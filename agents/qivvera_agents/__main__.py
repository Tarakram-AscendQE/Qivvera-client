"""python -m qivvera_agents: starts the service. Listens on 127.0.0.1 unless QIVVERA_AGENTS_HOST says otherwise
(the container sets 0.0.0.0 and publishes the port on 127.0.0.1 only)."""
import os
import sys

import uvicorn

from .app import create_app
from .config import ConfigError, load_settings


def main() -> int:
    try:
        settings = load_settings(os.environ)
    except ConfigError as error:
        print(str(error), file=sys.stderr)
        return 2
    port = int(os.environ.get('QIVVERA_AGENTS_PORT', '8700'))
    uvicorn.run(create_app(settings), host=os.environ.get('QIVVERA_AGENTS_HOST', '127.0.0.1'), port=port,
                access_log=False, server_header=False, proxy_headers=False)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
