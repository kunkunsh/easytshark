import {
  getEnvironmentStatus,
  isDesktopShell,
  openFileDialog,
  openSessionDetails,
  saveFile
} from '../shell';
import emitter from '@/utils/emitter';
import { apiGet, apiPost } from '@/services/api';

jest.mock('@/services/api', () => ({
  apiGet: jest.fn(),
  apiPost: jest.fn()
}));

describe('platform/shell', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    delete window.__TAURI__;
    delete window.__TAURI_INTERNALS__;
    delete window.electronAPI;
    delete window.__EASYTSHARK_SHELL__;
  });

  it('detects desktop shell only when Tauri, Electron, or host override is present', () => {
    expect(isDesktopShell()).toBe(false);

    window.__TAURI__ = {};
    expect(isDesktopShell()).toBe(true);
    delete window.__TAURI__;

    window.electronAPI = {};
    expect(isDesktopShell()).toBe(true);
    delete window.electronAPI;

    window.__EASYTSHARK_SHELL__ = { isDesktopShell: () => false };
    expect(isDesktopShell()).toBe(false);
  });

  it('uses host bridge openFileDialog when provided', async () => {
    const file = new File(['pcap'], 'sample.pcap', { type: 'application/octet-stream' });
    window.__EASYTSHARK_SHELL__ = {
      openFileDialog: jest.fn().mockResolvedValue({ file, name: 'sample.pcap' })
    };

    const selected = await openFileDialog();
    expect(selected).toEqual({ kind: 'file', file, name: 'sample.pcap' });
  });

  it('uses host bridge saveFile and posts /api/savePacket when payload is provided', async () => {
    (apiPost as jest.Mock).mockResolvedValue({ code: 0 });
    window.__EASYTSHARK_SHELL__ = {
      saveFile: jest.fn().mockResolvedValue('/tmp/out.pcapng')
    };

    const ok = await saveFile({
      suggestedName: 'out.pcapng',
      savePacketPayload: { filter: 'tcp' }
    });

    expect(ok).toBe(true);
    expect(apiPost).toHaveBeenCalledWith('/api/savePacket', {
      filter: 'tcp',
      savePath: '/tmp/out.pcapng',
      filePath: '/tmp/out.pcapng'
    });
  });

  it('emits openSessionDetails event and persists record to localStorage', () => {
    const handler = jest.fn();
    emitter.on('openSessionDetails', handler);

    openSessionDetails({
      sessionId: 42,
      record: { sessionId: 42, ip1: '1.1.1.1' }
    });

    expect(JSON.parse(localStorage.getItem('row42') || 'null')).toEqual({
      sessionId: 42,
      ip1: '1.1.1.1'
    });
    expect(handler).toHaveBeenCalledWith({
      sessionId: '42',
      record: { sessionId: 42, ip1: '1.1.1.1' },
      windowIndex: '42'
    });

    emitter.off('openSessionDetails', handler);
  });

  it('returns parsed environment status and gracefully falls back on 404 or network failure', async () => {
    (apiGet as jest.Mock).mockResolvedValueOnce({
      code: 0,
      data: {
        tsharkInstalled: true,
        tsharkVersion: '4.2.5',
        canLiveCapture: false,
        captureCapabilityReason: 'No ChmodBPF permission',
        mode: 'offline-only'
      }
    });

    await expect(getEnvironmentStatus()).resolves.toEqual({
      tsharkInstalled: true,
      tsharkVersion: '4.2.5',
      tsharkPath: undefined,
      canLiveCapture: false,
      captureCapabilityReason: 'No ChmodBPF permission',
      mode: 'offline-only'
    });

    (apiGet as jest.Mock).mockRejectedValueOnce({ response: { status: 404 } });
    const fallback404 = await getEnvironmentStatus();
    expect(fallback404.tsharkInstalled).toBe(true);
    expect(fallback404.canLiveCapture).toBe(false);
    expect(fallback404.mode).toBe('offline-only');

    (apiGet as jest.Mock).mockRejectedValueOnce(new Error('Network Error'));
    const fallbackErr = await getEnvironmentStatus();
    expect(fallbackErr.tsharkInstalled).toBe(false);
    expect(fallbackErr.canLiveCapture).toBe(false);
    expect(fallbackErr.mode).toBe('unavailable');
  });
});
