import axios, {
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
  AxiosError
} from 'axios';
import { Message } from '@arco-design/web-react';
import {
  buildApiUrl,
  isRemoteTelemetryEnabled,
  resolveRemoteApiBase
} from '@/platform/transport';

interface RequestConfig extends AxiosRequestConfig {
  returnFullResponse?: boolean; // 返回完整数据
  noDecrypt?: boolean; // 响应参数不解密
  silentError?: boolean; // 静默失败，不弹出全局 Message.error
}

const instance = axios.create({
  timeout: 10000,
  withCredentials: false // 禁用凭证，避免 CORS 错误
});

// 请求拦截器：运行时解析 apiBase（默认相对路径 /api）
instance.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    if (config.url) {
      config.url = buildApiUrl(config.url);
    }
    return config;
  },
  (error: AxiosError) => {
    return Promise.reject(error);
  }
);

// 响应拦截器
instance.interceptors.response.use(
  (response) => {
    if (response.config?.responseType === 'blob' || response.data instanceof Blob) {
      return response.data;
    }
    const { code, msg } = response.data || {};
    if (code === 0) {
      return response.data;
    } else {
      if (!(response.config as RequestConfig)?.silentError && msg) {
        Message.error(msg);
      }
      return Promise.reject(msg || 'Request failed');
    }
  },
  (error: AxiosError) => {
    return Promise.reject(error);
  }
);

export function apiGet<T = any>(
  url: string,
  params?: any,
  options?: RequestConfig
): Promise<T> {
  return instance.get(url, { params, ...options });
}

export async function apiPost<T = any>(
  url: string,
  data?: any,
  config?: RequestConfig
): Promise<T> {
  return instance.post(url, data, config);
}

/**
 * Optional outbound remote API call.
 * Disabled by default (returns rejected promise with zero network traffic)
 * unless explicitly opted in via `window.__EASYTSHARK_ENABLE_REMOTE__ = true`
 * or `REACT_APP_ENABLE_REMOTE=true`.
 */
export function backendApiGet<T = any>(
  url: string,
  params?: any,
  options?: RequestConfig
): Promise<T> {
  if (!isRemoteTelemetryEnabled()) {
    return Promise.reject(new Error('Remote API calls are disabled by default'));
  }
  const remoteBase = resolveRemoteApiBase();
  return axios.get<T>(buildApiUrl(url, remoteBase), {
    params,
    timeout: 10000,
    ...options
  }) as unknown as Promise<T>;
}

// 检查后端服务是否就绪
export async function waitForBackendReady(maxRetries = 30, retryInterval = 500): Promise<boolean> {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const response: any = await instance.get('/api/getWorkStatus', {
        timeout: 500,
        silentError: true
      } as RequestConfig);
      // 响应拦截器返回格式为 { code: 0, msg: "...", data: { workStatus: 0 } }
      // 检查 workStatus 是否为 0（空闲中）
      if (response?.code === 0 && response?.data?.workStatus === 0) {
        console.log(`Backend is ready (idle) after ${i + 1} attempts`);
        return true;
      }
      // 如果状态不是 0，继续等待
      if (i < maxRetries - 1) {
        await new Promise((resolve) => setTimeout(resolve, retryInterval));
      }
    } catch (error) {
      // 请求失败，继续重试
      if (i < maxRetries - 1) {
        await new Promise((resolve) => setTimeout(resolve, retryInterval));
      }
    }
  }
  console.error('Backend failed to become ready after', maxRetries, 'attempts');
  return false;
}
