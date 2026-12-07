import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * A separate backend (P-33): its exact origin, built into the app. Such a build goes to frontend/dist (git-ignored),
 * never into frontend/public, which is committed and served by the one-server setup and Vercel.
 */
const API_ORIGIN = process.env.VITE_QIVVERA_API_ORIGIN ?? '';
if (API_ORIGIN && !/^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(API_ORIGIN))
  throw new Error('VITE_QIVVERA_API_ORIGIN must be an origin only: http(s)://host[:port].');
/** The backend's security headers (backend/api/common/security.ts), for the separate frontend's own server. */
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    `connect-src 'self'${API_ORIGIN ? ' ' + API_ORIGIN : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};

/**
 * The browser app: one ES module, /app.js, which index.html loads.
 *
 * - The name is not hashed: the Node server serves a fixed list of file names from frontend/public.
 * - Output is plain static JavaScript with no eval and no inline script or style, so the strict
 *   Content-Security-Policy (script-src 'self'; style-src 'self') still holds.
 * - frontend/public is rebuilt from scratch: Vite empties it, then `npm run build` copies the static
 *   files (index.html, CSS, logo) in (scripts/sync-assets.mjs). No stale output can remain.
 */
export default defineConfig({
  root: here('.'),
  publicDir: false,
  plugins: [react()],
  build: {
    outDir: here(API_ORIGIN ? 'dist' : 'public'),
    // npm run dev:frontend rebuilds into the same folder on every change, keeping the static files copied in.
    emptyOutDir: process.env.QIVVERA_FRONTEND_WATCH !== 'true',
    copyPublicDir: false,
    target: 'es2022',
    sourcemap: false,
    modulePreload: false,
    rolldownOptions: {
      input: { app: here('src/app/main.tsx') },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: '[name].js',
        assetFileNames: '[name][extname]'
      }
    }
  },
  // The separate frontend's server (npm run dev:frontend): the built app on 127.0.0.1, with the strict headers.
  preview: {
    host: '127.0.0.1',
    port: Number(process.env.QIVVERA_FRONTEND_PORT ?? 3000),
    strictPort: true,
    headers: SECURITY_HEADERS
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test-setup.ts']
  }
});
