// 前端日志工具（平台无关，可选转发至宿主桥接）
type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'trace';

function forwardToHost(level: LogLevel, message: string, args: any[]) {
  if (typeof window !== 'undefined' && window.__EASYTSHARK_SHELL__?.log) {
    try {
      window.__EASYTSHARK_SHELL__.log(level, message, ...args);
    } catch {
      // Ignore host logger errors
    }
  }
}

// 统一的日志接口
export const logger = {
  debug: (message: string, ...args: any[]) => {
    console.debug(`[DEBUG] ${message}`, ...args);
    forwardToHost('debug', message, args);
  },

  info: (message: string, ...args: any[]) => {
    console.info(`[INFO] ${message}`, ...args);
    forwardToHost('info', message, args);
  },

  warn: (message: string, ...args: any[]) => {
    console.warn(`[WARN] ${message}`, ...args);
    forwardToHost('warn', message, args);
  },

  error: (message: string, ...args: any[]) => {
    console.error(`[ERROR] ${message}`, ...args);
    forwardToHost('error', message, args);
  },

  trace: (message: string, ...args: any[]) => {
    console.trace(`[TRACE] ${message}`, ...args);
    forwardToHost('trace', message, args);
  }
};

// 捕获全局错误
if (typeof window !== 'undefined') {
  window.onerror = (message, source, lineno, colno, error) => {
    logger.error('Uncaught error:', { message, source, lineno, colno, error });
    return false;
  };

  window.onunhandledrejection = (event) => {
    logger.error('Unhandled promise rejection:', event.reason);
  };
}

export default logger;
