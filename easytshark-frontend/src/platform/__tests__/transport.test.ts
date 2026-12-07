import {
  buildApiUrl,
  getTransportConfig,
  isRemoteTelemetryEnabled,
  resolveApiBase,
  resolveRemoteApiBase
} from '../transport';

describe('platform/transport', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.REACT_APP_API_BASE;
    delete process.env.REACT_APP_BASE_HOST;
    delete process.env.REACT_APP_ENABLE_REMOTE;
    delete process.env.REACT_APP_REMOTE_API_BASE;
    delete window.__EASYTSHARK_API_BASE__;
    delete window.__EASYTSHARK_ENABLE_REMOTE__;
    delete window.__EASYTSHARK_REMOTE_API_BASE__;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('defaults apiBase to /api and disables remote telemetry by default', () => {
    expect(resolveApiBase()).toBe('/api');
    expect(isRemoteTelemetryEnabled()).toBe(false);
    expect(resolveRemoteApiBase()).toBe('');
    expect(getTransportConfig()).toEqual({
      apiBase: '/api',
      remoteEnabled: false,
      remoteApiBase: ''
    });
  });

  it('prefers window.__EASYTSHARK_API_BASE__ over env vars and trims trailing slash', () => {
    process.env.REACT_APP_API_BASE = 'http://localhost:8080/';
    window.__EASYTSHARK_API_BASE__ = 'http://127.0.0.1:9999/';
    expect(resolveApiBase()).toBe('http://127.0.0.1:9999');
  });

  it('uses REACT_APP_API_BASE when window override is absent', () => {
    process.env.REACT_APP_API_BASE = 'https://local.example/proxy/';
    expect(resolveApiBase()).toBe('https://local.example/proxy');
  });

  it('normalizes /api prefix without double-prefixing /api/api', () => {
    expect(buildApiUrl('/api/getWorkStatus', '/api')).toBe('/api/getWorkStatus');
    expect(buildApiUrl('/api/getWorkStatus', 'https://host/api')).toBe('https://host/api/getWorkStatus');
    expect(buildApiUrl('/api/getWorkStatus', 'http://127.0.0.1:9122')).toBe(
      'http://127.0.0.1:9122/api/getWorkStatus'
    );
    expect(buildApiUrl('api/getWorkStatus', '')).toBe('/api/getWorkStatus');
  });

  it('enables remote telemetry only when explicitly opted in', () => {
    window.__EASYTSHARK_ENABLE_REMOTE__ = true;
    expect(isRemoteTelemetryEnabled()).toBe(true);
    expect(resolveRemoteApiBase()).toBe('https://www.easytshark.com');

    window.__EASYTSHARK_REMOTE_API_BASE__ = 'https://telemetry.internal/';
    expect(resolveRemoteApiBase()).toBe('https://telemetry.internal');
  });
});
