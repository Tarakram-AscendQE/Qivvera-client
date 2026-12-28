"""The agents service's HTTP surface (internal only; the backend is its only caller).

- Every /v1 route needs the service token (Authorization: Bearer). Compared in constant time; missing or wrong is
  401. The service does not start without a token (config.py), so it can never run open.
- No OpenAPI or docs pages. Request bodies over 1 MB are refused. Validation errors name the fields, never echo
  their values (a body may carry credentials).
"""
from __future__ import annotations

import hashlib
import hmac
import logging

from fastapi import APIRouter, Depends, FastAPI, Header, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import logs
from .config import Settings

MAX_BODY = 1_048_576
log = logging.getLogger('qivvera_agents')


class ServiceError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code = status, code


def _digest(value: bytes) -> bytes:
    return hashlib.sha256(value).digest()


def create_app(settings: Settings, *, index_executor=None, index_job=None, run_executor=None, run_job=None, mapping_executor=None,
               mapping_job=None, coverage_executor=None, coverage_job=None, comparison_job=None,
               start_steps_executor=None, start_steps_job=None, embedder=None) -> FastAPI:
    """The executors, jobs and embedder replace the background pools, the real work and the provider in tests only."""
    app = FastAPI(title='Qivvera agents', docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = settings
    app.state.secret_filter = logs.configure(settings.secret_values())
    expected = _digest(settings.service_token.encode())

    def require_service(authorization: str | None = Header(default=None)) -> None:
        supplied = authorization[7:].encode() if authorization and authorization.startswith('Bearer ') else b''
        # Digests of equal length, so the comparison time says nothing about the token.
        if not supplied or not hmac.compare_digest(_digest(supplied), expected):
            raise ServiceError(401, 'SERVICE_TOKEN_REQUIRED', 'A valid service token is required.')

    @app.middleware('http')
    async def limit_body(request: Request, call_next):
        if request.method in ('POST', 'PUT', 'PATCH'):
            length = request.headers.get('content-length')
            if length is None or not length.isdigit():
                return _error(411, 'LENGTH_REQUIRED', 'Send a Content-Length.')
            if int(length) > MAX_BODY:
                return _error(413, 'BODY_TOO_LARGE', 'The request body is larger than 1 MB.')
        return await call_next(request)

    @app.exception_handler(ServiceError)
    async def service_error(_request: Request, error: ServiceError):
        return _error(error.status, error.code, str(error))

    @app.exception_handler(RequestValidationError)
    async def invalid(_request: Request, error: RequestValidationError):
        fields = sorted({'.'.join(str(p) for p in e.get('loc', ()) if p != 'body') for e in error.errors()})
        return JSONResponse({'error': 'INVALID_REQUEST', 'message': 'Some fields are missing or not valid.', 'fields': fields}, status_code=400)

    @app.exception_handler(StarletteHTTPException)
    async def http_error(_request: Request, error: StarletteHTTPException):
        return _error(error.status_code, 'NOT_FOUND' if error.status_code == 404 else 'HTTP_ERROR', 'Not found.' if error.status_code == 404 else 'Request refused.')

    @app.exception_handler(Exception)
    async def unexpected(_request: Request, error: Exception):
        log.error('Unexpected error: %s', type(error).__name__)
        return _error(500, 'INTERNAL_ERROR', 'The agents service failed. The details are in its log.')

    @app.get('/health')
    def health() -> dict:
        return {'status': 'ok'}

    api = APIRouter(prefix='/v1', dependencies=[Depends(require_service)])

    @api.get('/ping')
    def ping() -> dict:
        return {'status': 'ok', 'embeddingsEnabled': settings.embeddings_enabled}

    app.include_router(api)
    from .index_api import index_router
    app.include_router(index_router(settings, app.state.secret_filter, Depends(require_service), executor=index_executor, job=index_job))
    from .embed_api import embed_router
    app.include_router(embed_router(settings, Depends(require_service), embedder=embedder))
    from .run_api import run_router
    app.include_router(run_router(settings, app.state.secret_filter, Depends(require_service), executor=run_executor, job=run_job))
    from .mapping_api import mapping_router
    app.include_router(mapping_router(settings, app.state.secret_filter, Depends(require_service), executor=mapping_executor, job=mapping_job))
    from .coverage_api import coverage_router
    app.include_router(coverage_router(settings, app.state.secret_filter, Depends(require_service), executor=coverage_executor, job=coverage_job,
                                       comparison_job=comparison_job))
    from .start_steps_api import start_steps_router
    app.include_router(start_steps_router(settings, app.state.secret_filter, Depends(require_service), executor=start_steps_executor, job=start_steps_job))
    app.state.api = api
    return app


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse({'error': code, 'message': message}, status_code=status)
