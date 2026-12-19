import { getClientDeviceId, getClientTabId } from './saveCoordinator';

const TOKEN_KEY = 'tehkota_auth_token';

export function getStoredAuthToken(): string | null {
  if (typeof localStorage === 'undefined') return null;
  return localStorage.getItem(TOKEN_KEY);
}

export function getAuthHeaders(extraHeaders?: Record<string, string>): Record<string, string> {
  const token = getStoredAuthToken();
  const headers: Record<string, string> = {
    ...(extraHeaders || {}),
  };
  if (typeof window !== 'undefined') {
    if (!headers['X-Client-Id'] && !headers['x-client-id']) {
      headers['X-Client-Id'] = getClientTabId();
    }
    if (!headers['X-Device-Id'] && !headers['x-device-id']) {
      headers['X-Device-Id'] = getClientDeviceId();
    }
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const existingHeaders = (init.headers as Record<string, string>) || {};
  const mergedHeaders = getAuthHeaders(existingHeaders);

  const res = await fetch(input, {
    ...init,
    cache: init.cache || 'no-store',
    headers: mergedHeaders,
  });

  if (res.status === 401 && typeof window !== 'undefined' && getStoredAuthToken()) {
    window.dispatchEvent(new CustomEvent('tehkota:session-expired'));
  }

  return res;
}
