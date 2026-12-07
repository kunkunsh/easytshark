import {
  getEnvironmentStatus,
  isDesktopShell,
  isSupportedCaptureFilename,
  openExternalUrl,
  openFileDialog,
  openSessionDetails,
  saveFile,
  uploadCaptureFile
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

    const result = await saveFile({
      suggestedName: 'out.pcapng',
      savePacketPayload: { filter: 'tcp' }
    });

    expect(result).toEqual({ saved: true });
    expect(apiPost).toHaveBeenCalledWith('/api/savePacket', {
      filter: 'tcp',
      savePath: '/tmp/out.pcapng',
      filePath: '/tmp/out.pcapng'
    });
  });

  it('rejects JSON error payload from /api/savePacket in browser mode without triggering download', async () => {
    const createObjectURLSpy = jest.fn(() => 'blob:mock-url');
    const revokeObjectURLSpy = jest.fn();
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURLSpy;
    URL.revokeObjectURL = revokeObjectURLSpy;

    try {
      const jsonBlob = new Blob([JSON.stringify({ code: 1001, msg: 'savePath不能为空' })], {
        type: 'application/json'
      });
      (apiPost as jest.Mock).mockResolvedValueOnce(jsonBlob);

      const result = await saveFile({
        suggestedName: 'out.pcapng',
        savePacketPayload: { filter: 'tcp' }
      });

      expect(result).toEqual({ saved: false, error: 'savePath不能为空' });
      expect(createObjectURLSpy).not.toHaveBeenCalled();

      const fallbackBlob = new Blob([JSON.stringify({ code: 1001 })], {
        type: 'application/octet-stream'
      });
      (apiPost as jest.Mock).mockResolvedValueOnce(fallbackBlob);

      const fallbackResult = await saveFile({
        suggestedName: 'out.pcapng',
        savePacketPayload: { filter: 'tcp' }
      });

      expect(fallbackResult).toEqual({
        saved: false,
        error: '浏览器模式暂不支持无路径保存，请使用导出/下载端点或桌面保存桥接'
      });
      expect(createObjectURLSpy).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it('downloads genuine binary stream from /api/savePacket in browser mode', async () => {
    const createObjectURLSpy = jest.fn(() => 'blob:mock-binary');
    const revokeObjectURLSpy = jest.fn();
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURLSpy;
    URL.revokeObjectURL = revokeObjectURLSpy;

    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    try {
      const binaryBlob = new Blob([new Uint8Array([0x0a, 0x0d, 0x0d, 0x0a])], {
        type: 'application/octet-stream'
      });
      (apiPost as jest.Mock).mockResolvedValueOnce(binaryBlob);

      const result = await saveFile({
        suggestedName: 'out.pcapng',
        savePacketPayload: { filter: 'tcp' }
      });

      expect(result).toEqual({ saved: true });
      expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it('emits openSessionDetails event without touching localStorage when an in-app listener exists', () => {
    const handler = jest.fn();
    emitter.on('openSessionDetails', handler);

    openSessionDetails({
      sessionId: 42,
      record: { sessionId: 42, ip1: '1.1.1.1' }
    });

    expect(localStorage.getItem('row42')).toBeNull();
    expect(handler).toHaveBeenCalledWith({
      sessionId: '42',
      record: { sessionId: 42, ip1: '1.1.1.1' },
      windowIndex: '42'
    });

    emitter.off('openSessionDetails', handler);
  });

  it('persists record to localStorage and passes noopener,noreferrer when falling back to window.open', () => {
    const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);

    try {
      openSessionDetails({
        sessionId: 42,
        record: { sessionId: 42, ip1: '1.1.1.1' }
      });

      expect(JSON.parse(localStorage.getItem('row42') || 'null')).toEqual({
        sessionId: 42,
        ip1: '1.1.1.1'
      });
      expect(openSpy).toHaveBeenCalledWith(
        '/#/details?sessionId=42&windowIndex=42',
        '_blank',
        'noopener,noreferrer'
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('validates http(s) scheme in openExternalUrl and rejects unsafe schemes', async () => {
    const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);

    try {
      await expect(openExternalUrl('javascript:alert(1)')).rejects.toThrow(/Unsupported external URL scheme/);
      await expect(openExternalUrl('data:text/html,<h1>x</h1>')).rejects.toThrow(/Unsupported external URL scheme/);
      await expect(openExternalUrl('file:///etc/passwd')).rejects.toThrow(/Unsupported external URL scheme/);
      expect(openSpy).not.toHaveBeenCalled();

      await openExternalUrl('https://www.wireshark.org/download.html');
      expect(openSpy).toHaveBeenCalledWith(
        'https://www.wireshark.org/download.html',
        '_blank',
        'noopener,noreferrer'
      );
    } finally {
      openSpy.mockRestore();
    }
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

  it('validates capture extensions and uploads multipart FormData with progress', async () => {
    expect(isSupportedCaptureFilename('sample.pcap')).toBe(true);
    expect(isSupportedCaptureFilename('trace.PCAPNG')).toBe(true);
    expect(isSupportedCaptureFilename('dump.cap')).toBe(true);
    expect(isSupportedCaptureFilename('malware.exe')).toBe(false);
    expect(isSupportedCaptureFilename('../../evil.pcap')).toBe(false);
    expect(isSupportedCaptureFilename('dir/evil.pcap')).toBe(false);
    expect(isSupportedCaptureFilename('dir\\evil.pcap')).toBe(false);

    const badFile = new File(['bad'], 'malware.exe', { type: 'application/octet-stream' });
    await expect(uploadCaptureFile(badFile)).rejects.toThrow(/仅支持上传/);
    expect(apiPost).not.toHaveBeenCalled();

    const goodFile = new File([new Uint8Array([0xd4, 0xc3, 0xb2, 0xa1])], 'sample.pcap', {
      type: 'application/octet-stream'
    });
    (apiPost as jest.Mock).mockImplementationOnce(async (_url, _body, config) => {
      config?.onUploadProgress?.({ loaded: 50, total: 100 });
      config?.onUploadProgress?.({ loaded: 100, total: 100 });
      return { code: 0 };
    });

    const progressValues: number[] = [];
    await uploadCaptureFile(goodFile, (p) => progressValues.push(p));

    expect(progressValues).toEqual([50, 100]);
    expect(apiPost).toHaveBeenCalledWith(
      '/api/uploadAndAnalysis',
      expect.any(FormData),
      expect.objectContaining({ timeout: 120000, silentError: true })
    );

    (apiPost as jest.Mock).mockRejectedValueOnce({
      response: { data: { code: 1001, msg: '无效的 PCAP/PCAPNG 文件头' } }
    });
    await expect(uploadCaptureFile(goodFile)).rejects.toThrow('无效的 PCAP/PCAPNG 文件头');
  });

  it('extracts JSON error from rejected HTTP error blob in saveFile browser mode', async () => {
    const errorBlob = new Blob([JSON.stringify({ code: 1008, msg: '文件保存失败' })], {
      type: 'application/json'
    });
    (apiPost as jest.Mock).mockRejectedValueOnce({
      response: { status: 400, data: errorBlob }
    });

    const result = await saveFile({
      suggestedName: 'out.pcapng',
      savePacketPayload: { filter: 'tcp' }
    });

    expect(result).toEqual({ saved: false, error: '文件保存失败' });
  });
});
