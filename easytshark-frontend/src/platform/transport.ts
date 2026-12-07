export interface TransportConfig {
  /** Base URL for local/sidecar tshark_server API calls (e.g. '' or '/api' or 'http://127.0.0.1:9122'). */
  apiBase: string;
  /** Whether optional outbound remote telemetry/API calls (easytshark.com) are explicitly enabled. */
  remoteEnabled: boolean;
  /** Base URL for optional remote API when remoteEnabled is true. */
  remoteApiBase: string;
}

const DEFAULT_REMOTE_API_BASE = 'https://www.easytshark.com';

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/**
 * Resolves the runtime API base URL.
 *
 * Priority:
 * 1. `window.__EASYTSHARK_API_BASE__` (runtime injection by Kunkun/host/dev harness)
 * 2. `process.env.REACT_APP_API_BASE` or `process.env.REACT_APP_BASE_HOST` (build-time override)
 * 3. `'/api'` (relative web / Kunkun sidecar mode; normalized so `/api/...` paths do not double-prefix)
 */
export function resolveApiBase(): string {
  if (typeof window !== 'undefined' && typeof window.__EASYTSHARK_API_BASE__ === 'string') {
    const injected = window.__EASYTSHARK_API_BASE__.trim();
    if (injected.length > 0) {
      return trimTrailingSlash(injected);
    }
  }

  const envBase =
    (typeof process !== 'undefined' && process.env && (process.env.REACT_APP_API_BASE || process.env.REACT_APP_BASE_HOST)) ||
    '';
  if (typeof envBase === 'string' && envBase.trim().length > 0) {
    return trimTrailingSlash(envBase.trim());
  }

  return '/api';
}

/**
 * Resolves whether external remote telemetry/API calls are enabled.
 * Disabled by default to guarantee zero unexpected outbound network traffic.
 */
export function isRemoteTelemetryEnabled(): boolean {
  if (typeof window !== 'undefined' && typeof window.__EASYTSHARK_ENABLE_REMOTE__ === 'boolean') {
    return window.__EASYTSHARK_ENABLE_REMOTE__;
  }
  if (typeof process !== 'undefined' && process.env && process.env.REACT_APP_ENABLE_REMOTE === 'true') {
    return true;
  }
  return false;
}

export function resolveRemoteApiBase(): string {
  if (!isRemoteTelemetryEnabled()) {
    return '';
  }
  if (typeof window !== 'undefined' && typeof window.__EASYTSHARK_REMOTE_API_BASE__ === 'string') {
    const injected = window.__EASYTSHARK_REMOTE_API_BASE__.trim();
    if (injected.length > 0) {
      return trimTrailingSlash(injected);
    }
  }
  if (typeof process !== 'undefined' && process.env && process.env.REACT_APP_REMOTE_API_BASE) {
    const envRemote = process.env.REACT_APP_REMOTE_API_BASE.trim();
    if (envRemote.length > 0) {
      return trimTrailingSlash(envRemote);
    }
  }
  return DEFAULT_REMOTE_API_BASE;
}

export function getTransportConfig(): TransportConfig {
  return {
    apiBase: resolveApiBase(),
    remoteEnabled: isRemoteTelemetryEnabled(),
    remoteApiBase: resolveRemoteApiBase()
  };
}

/**
 * Joins `apiBase` and `path` cleanly without double-prefixing `/api` when `apiBase` is `'/api'`
 * (or ends with `'/api'`) and `path` already starts with `'/api/'`.
 */
export function buildApiUrl(path: string, apiBase: string = resolveApiBase()): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const normalizedBase = trimTrailingSlash(apiBase);

  if (!normalizedBase) {
    return normalizedPath;
  }

  if (normalizedBase === '/api' || normalizedBase.endsWith('/api')) {
    if (normalizedPath === '/api') {
      return normalizedBase;
    }
    if (normalizedPath.startsWith('/api/')) {
      return `${normalizedBase}${normalizedPath.slice('/api'.length)}`;
    }
  }

  return `${normalizedBase}${normalizedPath}`;
}
