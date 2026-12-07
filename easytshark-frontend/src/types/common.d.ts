declare global {
  interface Window {
    __TAURI__?: unknown;
    __TAURI_INTERNALS__?: unknown;
    __EASYTSHARK_API_BASE__?: string;
    __EASYTSHARK_ENABLE_REMOTE__?: boolean;
    __EASYTSHARK_REMOTE_API_BASE__?: string;
    __EASYTSHARK_SHELL__?: {
      openFileDialog?: () => Promise<string | { path?: string; file?: File; name?: string } | null>;
      saveFile?: (options?: { suggestedName?: string; filter?: string }) => Promise<string | null>;
      openExternalUrl?: (url: string) => Promise<void> | void;
      isDesktopShell?: () => boolean;
      operationWindow?: (windowName: string, actionType: string) => Promise<void> | void;
      openDevtools?: () => Promise<void> | void;
      log?: (level: 'debug' | 'info' | 'warn' | 'error' | 'trace', message: string, ...args: any[]) => void;
    };
    __KUNKUN_BRIDGE__?: unknown;
    electronAPI?: {
      openFileDialog?: () => Promise<string | null>;
      showSavePath?: () => Promise<string | null>;
      operationWindow?: (windowName: string, actionType: string) => Promise<void> | void;
      [key: string]: any;
    };
  }
}

export {};
