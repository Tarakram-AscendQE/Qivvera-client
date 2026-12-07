import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiOrigin } from './api-origin';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('api origin (P-33)', () => {
  it('is empty by default, so one server serves both, and accepts an exact origin only', () => {
    expect(apiOrigin(undefined)).toBe('');
    expect(apiOrigin('')).toBe('');
    expect(apiOrigin('http://127.0.0.1:4000')).toBe('http://127.0.0.1:4000');
    expect(apiOrigin('https://api.qivvera.example')).toBe('https://api.qivvera.example');
    for (const bad of ['http://127.0.0.1:4000/', 'http://127.0.0.1:4000/api', 'javascript:alert(1)', 'http://user:pw@host', '127.0.0.1:4000', 'ftp://host', 7])
      expect(() => apiOrigin(bad), String(bad)).toThrow(/origin only/);
  });

  it('sends API calls and download links to the separate backend, with the cookie, when one is configured', async () => {
    vi.stubEnv('VITE_QIVVERA_API_ORIGIN', 'http://127.0.0.1:4000');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"ok":1}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { apiUrl } = await import('./api-origin');
    const { createApiClient } = await import('./api-client');
    await createApiClient({ session: { csrfToken: 'csrf-1' } }, vi.fn())('/api/workspace');
    expect(fetchMock).toHaveBeenLastCalledWith('http://127.0.0.1:4000/api/workspace', { method: 'GET', credentials: 'include', headers: {} });
    expect(apiUrl('/api/export')).toBe('http://127.0.0.1:4000/api/export');
  });

  it('keeps today\'s same-origin calls when none is configured', async () => {
    const { apiUrl, apiCredentials } = await import('./api-origin');
    expect([apiUrl('/api/export'), apiCredentials]).toEqual(['/api/export', 'same-origin']);
  });
});
