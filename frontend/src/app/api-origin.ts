/**
 * Where the API is (P-33). Empty: this page's own origin, as when one server serves both the app and the API (the
 * default, and on Vercel). Otherwise the separate backend's exact origin, fixed when the app is built
 * (VITE_QIVVERA_API_ORIGIN; frontend/vite.config.ts refuses the build for anything but http(s)://host[:port]).
 */
export function apiOrigin(value: unknown): string {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || !/^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(value))
    throw new Error('VITE_QIVVERA_API_ORIGIN must be an origin only: http(s)://host[:port].');
  return value;
}

export const API_ORIGIN = apiOrigin(import.meta.env.VITE_QIVVERA_API_ORIGIN);

/** An API path (/api/...) as the browser must request it: for fetch and for download links. */
export const apiUrl = (path: string): string => API_ORIGIN + path;

/** Cookies go with API calls on the page's own origin, and to the separate backend only when one is configured. */
export const apiCredentials: RequestCredentials = API_ORIGIN ? 'include' : 'same-origin';
