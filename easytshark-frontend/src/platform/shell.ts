import emitter from '@/utils/emitter';
import { apiGet, apiPost } from '@/services/api';

export type SelectedFileResult =
  | { kind: 'path'; path: string; name?: string }
  | { kind: 'file'; file: File; name: string };

export interface EnvironmentStatus {
  tsharkInstalled: boolean;
  tsharkVersion?: string;
  tsharkPath?: string;
  canLiveCapture: boolean;
  captureCapabilityReason?: string;
  mode: 'full' | 'offline-only' | 'unavailable';
}

export interface SessionDetailsTarget {
  sessionId: string | number;
  record?: Record<string, any>;
  windowIndex?: string | number;
}

export interface SaveFileOptions {
  suggestedName?: string;
  filter?: string;
  data?: Blob | ArrayBuffer | string;
  savePacketPayload?: Record<string, any>;
}

const PCAP_ACCEPT = '.pcap,.pcapng,.cap';

/**
 * Returns true only when running inside a native desktop shell (Tauri or Electron)
 * that owns custom window controls (minimize/maximize/close/drag).
 */
export function isDesktopShell(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  if (window.__EASYTSHARK_SHELL__?.isDesktopShell) {
    return Boolean(window.__EASYTSHARK_SHELL__.isDesktopShell());
  }
  return '__TAURI__' in window || '__TAURI_INTERNALS__' in window || Boolean(window.electronAPI);
}

/**
 * Returns true when running inside Kunkun or an injected host bridge.
 */
export function isKunkunShell(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  if (window.__KUNKUN_BRIDGE__ || window.__EASYTSHARK_SHELL__) {
    return true;
  }
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
}

export function getPlatformName(): 'linux' | 'macos' | 'windows' | 'unknown' {
  if (typeof navigator === 'undefined') {
    return 'unknown';
  }
  const source = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
  if (source.includes('linux') && !source.includes('android')) {
    return 'linux';
  }
  if (source.includes('mac')) {
    return 'macos';
  }
  if (source.includes('win')) {
    return 'windows';
  }
  return 'unknown';
}

export async function openExternalUrl(url: string): Promise<void> {
  if (typeof window === 'undefined') {
    return;
  }
  if (window.__EASYTSHARK_SHELL__?.openExternalUrl) {
    await window.__EASYTSHARK_SHELL__.openExternalUrl(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function operationWindow(windowName: string, actionType: string): Promise<void> {
  if (typeof window === 'undefined') {
    return;
  }
  if (window.__EASYTSHARK_SHELL__?.operationWindow) {
    await window.__EASYTSHARK_SHELL__.operationWindow(windowName, actionType);
    return;
  }
  if (window.electronAPI?.operationWindow) {
    await window.electronAPI.operationWindow(windowName, actionType);
  }
}

export async function openDevtools(): Promise<void> {
  if (typeof window === 'undefined') {
    return;
  }
  if (window.__EASYTSHARK_SHELL__?.openDevtools) {
    await window.__EASYTSHARK_SHELL__.openDevtools();
  }
}

/**
 * Picks a `.pcap`/`.pcapng`/`.cap` file using a host bridge if present,
 * otherwise falling back to a browser `<input type="file">` picker.
 */
export async function openFileDialog(accept: string = PCAP_ACCEPT): Promise<SelectedFileResult | null> {
  if (typeof window === 'undefined') {
    return null;
  }

  if (window.__EASYTSHARK_SHELL__?.openFileDialog) {
    const bridged = await window.__EASYTSHARK_SHELL__.openFileDialog();
    if (!bridged) {
      return null;
    }
    if (typeof bridged === 'string') {
      return { kind: 'path', path: bridged };
    }
    if (bridged.file) {
      return { kind: 'file', file: bridged.file, name: bridged.name || bridged.file.name };
    }
    if (bridged.path) {
      return { kind: 'path', path: bridged.path, name: bridged.name };
    }
  }

  if (window.electronAPI?.openFileDialog) {
    const selectedPath = await window.electronAPI.openFileDialog();
    return selectedPath ? { kind: 'path', path: selectedPath } : null;
  }

  if (typeof document === 'undefined') {
    return null;
  }

  return new Promise<SelectedFileResult | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.display = 'none';

    let settled = false;
    const cleanup = () => {
      window.removeEventListener('focus', handleWindowFocus);
      if (input.parentNode) {
        input.parentNode.removeChild(input);
      }
    };

    const finish = (result: SelectedFileResult | null) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const handleWindowFocus = () => {
      // If user cancels the native file dialog, `change` does not fire.
      setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) {
          finish(null);
        }
      }, 300);
    };

    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      if (file) {
        finish({ kind: 'file', file, name: file.name });
      } else {
        finish(null);
      }
    });

    window.addEventListener('focus', handleWindowFocus);
    document.body.appendChild(input);
    input.click();
  });
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Saves packets or binary data via host bridge if available, or falls back to
 * a browser download. Returns true if a save/export action was completed.
 */
export async function saveFile(options: SaveFileOptions = {}): Promise<boolean> {
  const suggestedName = options.suggestedName || 'capture.pcapng';

  if (typeof window !== 'undefined' && window.__EASYTSHARK_SHELL__?.saveFile) {
    const targetPath = await window.__EASYTSHARK_SHELL__.saveFile({
      suggestedName,
      filter: options.filter
    });
    if (!targetPath) {
      return false;
    }
    if (options.savePacketPayload) {
      await apiPost('/api/savePacket', {
        ...options.savePacketPayload,
        savePath: targetPath,
        filePath: targetPath
      });
    }
    return true;
  }

  if (typeof window !== 'undefined' && window.electronAPI?.showSavePath) {
    const targetPath = await window.electronAPI.showSavePath();
    if (!targetPath) {
      return false;
    }
    if (options.savePacketPayload) {
      await apiPost('/api/savePacket', {
        ...options.savePacketPayload,
        savePath: targetPath,
        filePath: targetPath
      });
    }
    return true;
  }

  if (options.data !== undefined && typeof document !== 'undefined') {
    const blob =
      options.data instanceof Blob
        ? options.data
        : new Blob([options.data], { type: 'application/octet-stream' });
    triggerBrowserDownload(blob, suggestedName);
    return true;
  }

  if (options.savePacketPayload && typeof document !== 'undefined') {
    const response = await apiPost<Blob | ArrayBuffer>('/api/savePacket', options.savePacketPayload, {
      responseType: 'blob'
    });
    const blob =
      response instanceof Blob
        ? response
        : new Blob([response], { type: 'application/octet-stream' });
    triggerBrowserDownload(blob, suggestedName);
    return true;
  }

  return false;
}

/**
 * Opens session details in-app via an event-driven drawer/modal,
 * persisting the record to localStorage so `/#/details` remains compatible.
 */
export function openSessionDetails(target: SessionDetailsTarget): void {
  const sessionId = String(target.sessionId);
  if (typeof window !== 'undefined' && target.record) {
    try {
      localStorage.setItem(`row${sessionId}`, JSON.stringify(target.record));
    } catch {
      // Ignore storage quota errors in restricted webviews.
    }
  }

  const listenerCount = (emitter as any)?.all?.get?.('openSessionDetails')?.length ?? 0;
  if (listenerCount > 0) {
    emitter.emit('openSessionDetails', {
      sessionId,
      record: target.record,
      windowIndex: target.windowIndex ?? sessionId
    });
    return;
  }

  if (typeof window !== 'undefined') {
    const windowIndex = target.windowIndex ?? sessionId;
    window.open(`/#/details?sessionId=${encodeURIComponent(sessionId)}&windowIndex=${encodeURIComponent(String(windowIndex))}`, '_blank', 'noopener');
  }
}

/**
 * Queries `GET /api/getEnvironmentStatus` with graceful offline fallback
 * when the backend is unreachable or does not yet expose the endpoint.
 */
export async function getEnvironmentStatus(): Promise<EnvironmentStatus> {
  try {
    const res: any = await apiGet('/api/getEnvironmentStatus', undefined, {
      timeout: 3000,
      silentError: true
    } as any);
    const data = res?.data ?? res ?? {};
    const tsharkInstalled = Boolean(data.tsharkInstalled ?? true);
    const canLiveCapture = Boolean(data.canLiveCapture ?? false);
    const mode: EnvironmentStatus['mode'] =
      data.mode === 'full' || data.mode === 'offline-only' || data.mode === 'unavailable'
        ? data.mode
        : tsharkInstalled
        ? canLiveCapture
          ? 'full'
          : 'offline-only'
        : 'unavailable';

    return {
      tsharkInstalled,
      tsharkVersion: data.tsharkVersion,
      tsharkPath: data.tsharkPath,
      canLiveCapture,
      captureCapabilityReason: data.captureCapabilityReason,
      mode
    };
  } catch (error: any) {
    const statusCode = error?.response?.status;
    if (statusCode === 404) {
      return {
        tsharkInstalled: true,
        canLiveCapture: false,
        captureCapabilityReason:
          '当前后端未提供抓包权限探测接口，仅支持离线 PCAP/PCAPNG 文件分析。',
        mode: 'offline-only'
      };
    }

    return {
      tsharkInstalled: false,
      canLiveCapture: false,
      captureCapabilityReason:
        '无法连接到后端服务或 tshark 环境未就绪，请检查服务状态；离线 PCAP 分析将在后端就绪后可用。',
      mode: 'unavailable'
    };
  }
}
