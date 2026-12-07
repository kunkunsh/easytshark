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

export interface SaveFileResult {
  saved: boolean;
  error?: string;
}

const PCAP_ACCEPT = '.pcap,.pcapng,.cap';
const ALLOWED_CAPTURE_EXTENSIONS = ['.pcap', '.pcapng', '.cap'];
const EXTERNAL_URL_PATTERN = /^https?:\/\//i;
const BROWSER_SAVE_UNSUPPORTED_MSG =
  '浏览器模式暂不支持无路径保存，请使用导出/下载端点或桌面保存桥接';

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
  if (!EXTERNAL_URL_PATTERN.test(url)) {
    throw new Error(`Unsupported external URL scheme: ${url}`);
  }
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

async function readBlobText(blob: Blob): Promise<string | null> {
  if (typeof blob.text === 'function') {
    try {
      return await blob.text();
    } catch {
      return null;
    }
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsText(blob);
    });
  }
  return null;
}

function decodeBinaryText(buffer: ArrayBuffer | ArrayBufferView): string | null {
  if (typeof TextDecoder === 'undefined') {
    return null;
  }
  try {
    const view = ArrayBuffer.isView(buffer)
      ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      : new Uint8Array(buffer);
    return new TextDecoder('utf-8').decode(view);
  } catch {
    return null;
  }
}

function extractJsonSaveError(text: string | null): string | null {
  if (!text) {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      const msg = typeof parsed.msg === 'string' ? parsed.msg.trim() : '';
      return msg || BROWSER_SAVE_UNSUPPORTED_MSG;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Saves packets or binary data via host bridge if available, or falls back to
 * a browser download. Returns `{ saved: true }` if a save/export action was completed,
 * or `{ saved: false, error }` when rejected/unsupported.
 */
export async function saveFile(options: SaveFileOptions = {}): Promise<SaveFileResult> {
  const suggestedName = options.suggestedName || 'capture.pcapng';

  if (typeof window !== 'undefined' && window.__EASYTSHARK_SHELL__?.saveFile) {
    const targetPath = await window.__EASYTSHARK_SHELL__.saveFile({
      suggestedName,
      filter: options.filter
    });
    if (!targetPath) {
      return { saved: false };
    }
    if (options.savePacketPayload) {
      await apiPost('/api/savePacket', {
        ...options.savePacketPayload,
        savePath: targetPath,
        filePath: targetPath
      });
    }
    return { saved: true };
  }

  if (typeof window !== 'undefined' && window.electronAPI?.showSavePath) {
    const targetPath = await window.electronAPI.showSavePath();
    if (!targetPath) {
      return { saved: false };
    }
    if (options.savePacketPayload) {
      await apiPost('/api/savePacket', {
        ...options.savePacketPayload,
        savePath: targetPath,
        filePath: targetPath
      });
    }
    return { saved: true };
  }

  if (options.data !== undefined && typeof document !== 'undefined') {
    const blob =
      options.data instanceof Blob
        ? options.data
        : new Blob([options.data], { type: 'application/octet-stream' });
    triggerBrowserDownload(blob, suggestedName);
    return { saved: true };
  }

  if (options.savePacketPayload && typeof document !== 'undefined') {
    let response: Blob | ArrayBuffer | Record<string, any>;
    try {
      response = await apiPost<Blob | ArrayBuffer | Record<string, any>>(
        '/api/savePacket',
        options.savePacketPayload,
        { responseType: 'blob', silentError: true }
      );
    } catch (error: any) {
      const errData = error?.response?.data;
      if (errData instanceof Blob) {
        const text = await readBlobText(errData);
        const jsonError = extractJsonSaveError(text);
        return { saved: false, error: jsonError || BROWSER_SAVE_UNSUPPORTED_MSG };
      }
      if (errData && typeof errData === 'object' && typeof errData.msg === 'string') {
        return { saved: false, error: errData.msg.trim() || BROWSER_SAVE_UNSUPPORTED_MSG };
      }
      return { saved: false, error: error?.message || BROWSER_SAVE_UNSUPPORTED_MSG };
    }

    if (response instanceof Blob) {
      const contentType = (response.type || '').toLowerCase();
      const isJsonType = contentType.includes('application/json') || contentType.includes('text/json');
      const text = isJsonType || response.size <= 64 * 1024 ? await readBlobText(response) : null;
      const jsonError = extractJsonSaveError(text);
      if (jsonError || isJsonType) {
        return { saved: false, error: jsonError || BROWSER_SAVE_UNSUPPORTED_MSG };
      }
      triggerBrowserDownload(response, suggestedName);
      return { saved: true };
    }

    if (response instanceof ArrayBuffer || ArrayBuffer.isView(response)) {
      const jsonError = extractJsonSaveError(decodeBinaryText(response));
      if (jsonError) {
        return { saved: false, error: jsonError };
      }
      const binaryPart = ArrayBuffer.isView(response)
        ? new Uint8Array(response.buffer, response.byteOffset, response.byteLength)
        : response;
      triggerBrowserDownload(new Blob([binaryPart], { type: 'application/octet-stream' }), suggestedName);
      return { saved: true };
    }

    if (response && typeof response === 'object') {
      const msg = typeof (response as any).msg === 'string' ? (response as any).msg.trim() : '';
      return { saved: false, error: msg || BROWSER_SAVE_UNSUPPORTED_MSG };
    }

    return { saved: false, error: BROWSER_SAVE_UNSUPPORTED_MSG };
  }

  return { saved: false };
}

/**
 * Opens session details in-app via an event-driven drawer/modal,
 * persisting the record to localStorage only when falling back to `window.open`.
 */
export function openSessionDetails(target: SessionDetailsTarget): void {
  const sessionId = String(target.sessionId);
  const listenerCount = (emitter as any)?.all?.get?.('openSessionDetails')?.length ?? 0;
  if (listenerCount > 0) {
    emitter.emit('openSessionDetails', {
      sessionId,
      record: target.record,
      windowIndex: target.windowIndex ?? sessionId
    });
    return;
  }

  if (typeof window !== 'undefined' && target.record) {
    try {
      localStorage.setItem(`row${sessionId}`, JSON.stringify(target.record));
    } catch {
      // Ignore storage quota errors in restricted webviews.
    }
  }

  if (typeof window !== 'undefined') {
    const windowIndex = target.windowIndex ?? sessionId;
    window.open(
      `/#/details?sessionId=${encodeURIComponent(sessionId)}&windowIndex=${encodeURIComponent(String(windowIndex))}`,
      '_blank',
      'noopener,noreferrer'
    );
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

export function isSupportedCaptureFilename(filename: string): boolean {
  const trimmed = (filename || '').trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  return ALLOWED_CAPTURE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export async function uploadCaptureFile(
  file: File,
  onProgress?: (percent: number) => void
): Promise<void> {
  if (!file) {
    throw new Error('请选择要上传的抓包文件');
  }
  if (!isSupportedCaptureFilename(file.name)) {
    throw new Error('仅支持上传 .pcap、.pcapng、.cap 格式的抓包文件');
  }

  const formData = new FormData();
  formData.append('file', file);

  try {
    await apiPost('/api/uploadAndAnalysis', formData, {
      timeout: 120000,
      silentError: true,
      onUploadProgress: (progressEvent: any) => {
        if (!onProgress) {
          return;
        }
        const total = progressEvent?.total;
        const loaded = progressEvent?.loaded;
        if (typeof total === 'number' && total > 0 && typeof loaded === 'number') {
          const percent = Math.min(100, Math.max(0, Math.round((loaded / total) * 100)));
          onProgress(percent);
        }
      }
    });
  } catch (error: any) {
    const serverMsg = error?.response?.data?.msg;
    if (typeof serverMsg === 'string' && serverMsg.trim()) {
      throw new Error(serverMsg.trim());
    }
    if (typeof error === 'string' && error.trim()) {
      throw new Error(error.trim());
    }
    throw new Error(error?.message || '文件上传或分析失败');
  }
}
