import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { WorkspaceAuth } from '../../../backend/server/workspace-auth.mjs';
import { refuse } from './errors.js';

const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/**
 * First in the chain. Gives the request its reference (X-Request-ID, also used in error bodies), sets
 * the security headers every response carries, and normalises the URL once.
 *
 * The URL is resolved against a fixed internal base, as it always was: client-controlled Host and
 * forwarded headers are never used for routing or origin trust, and `..` segments are resolved before
 * routes are matched.
 */
export function securityHeaders(secureCookies: boolean): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Request-ID', requestId);
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const url = new URL(req.url, 'http://internal');
    res.locals.url = url;
    req.url = url.pathname + url.search;
    next();
  };
}

/** Every request other than GET must come from the configured workspace origin (403 ORIGIN_REJECTED). */
export function requireSameOrigin(publicOrigin: string): RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'GET' && req.headers.origin !== publicOrigin) {
      return refuse(res, 403, 'ORIGIN_REJECTED', 'This request did not originate from the configured workspace.');
    }
    next();
  };
}

/**
 * A separate frontend (P-33): the app is served from PUBLIC_ORIGIN, another origin than this API, and calls /api/*
 * across origins with its cookie. Only that exact origin gets CORS headers, with credentials; `*` is never used and no
 * other Origin is ever reflected. Preflights (OPTIONS) for /api/* are answered here, before routing: from that origin,
 * for the methods and headers the app uses, 204; from anywhere else 403 ORIGIN_REJECTED with no CORS headers. Other
 * paths (internal routes, webhooks) get no CORS handling at all. Writes still need the same-origin check and the CSRF
 * token below; the session cookie stays HttpOnly and SameSite=Strict, so the two origins must be one site.
 */
export function allowFrontendOrigin(frontendOrigin: string): RequestHandler {
  return (req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    res.vary('Origin');
    const allowed = req.headers.origin === frontendOrigin;
    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', frontendOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-ID, Content-Disposition');
    }
    if (req.method !== 'OPTIONS') return next();
    const method = String(req.headers['access-control-request-method'] ?? '');
    if (!allowed || !PREFLIGHT_METHODS.includes(method)) {
      res.removeHeader('Access-Control-Allow-Origin');
      res.removeHeader('Access-Control-Allow-Credentials');
      res.removeHeader('Access-Control-Expose-Headers');
      return refuse(res, 403, 'ORIGIN_REJECTED', 'This request did not originate from the configured workspace.');
    }
    res.setHeader('Access-Control-Allow-Methods', PREFLIGHT_METHODS.join(', '));
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token');
    res.setHeader('Access-Control-Max-Age', '600');
    res.status(204).end();
  };
}
const PREFLIGHT_METHODS = ['GET', 'POST', 'PATCH', 'DELETE'];

/** Every request other than GET must carry the session's CSRF token (403 CSRF_REJECTED). Runs after requireSession. */
export function requireCsrf(auth: WorkspaceAuth): RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'GET' && !auth.validCsrf(req, res.locals.session)) {
      return refuse(res, 403, 'CSRF_REJECTED', 'Reload the page before submitting this request.');
    }
    next();
  };
}
