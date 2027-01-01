import {
  RouterSummary,
  PppSecret,
  PppActive,
  PppProfile,
  SimpleQueue,
  IpPool,
  RouterConnectionTestResult,
  OverviewData,
  AuditLogItem,
  User,
  SessionTrafficInfo,
  SessionTrendResponse,
} from '../types/index.ts';
import type { OltData, OltTerminalSession } from '../views/olt/types.ts';
import type {
  MonitorDevice,
  MonitorDeviceInput,
  MonitorListResponse,
  MonitorStatus,
  MonitorDiagnose,
  OnuAction,
  OnuHistory,
  OltEvent,
  PortsResponse,
  PortDetail,
  VlanResponse,
  UnregisteredResponse,
  ZteRegisterOptions,
  ZteRegisterRequest,
  ZteRegisterResult,
  ZteOnuConfig,
  ZteItemChangeResult,
  ZteItemKind,
  RefreshOnusResponse,
} from '../views/olt/monitorTypes.ts';

import { isEmbedded } from '../embed.ts';

const TOKEN_KEY = 'pppoe_manager_jwt';

/** Mode iframe memakai sessionStorage supaya SSO tidak menimpa login langsung GAMAN di tab lain. */
const tokenStore = () => (isEmbedded ? sessionStorage : localStorage);

export function getStoredToken(): string | null {
  return tokenStore().getItem(TOKEN_KEY);
}

export function setStoredToken(token: string) {
  tokenStore().setItem(TOKEN_KEY, token);
}

export function removeStoredToken() {
  tokenStore().removeItem(TOKEN_KEY);
}

/** Error API dengan status HTTP, agar pemanggil dapat membedakan 401 (sesi habis) dari gangguan jaringan. */
export class ApiError extends Error {
  constructor(message: string, public status: number = 0, public data: any = null) {
    super(message);
    this.name = 'ApiError';
  }
}

const REQUEST_TIMEOUT_MS = 30_000;
/** Request GET identik yang sedang berjalan digabung: banyak komponen/polling = satu panggilan jaringan. */
const inflightGets = new Map<string, Promise<unknown>>();

async function doRequest<T>(endpoint: string, options: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  const token = getStoredToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(endpoint, { ...options, headers, signal: controller.signal });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new ApiError('Server tidak merespons (timeout). Coba lagi sebentar lagi.', 0);
    }
    throw new ApiError('Tidak dapat terhubung ke server. Periksa koneksi jaringan Anda.', 0);
  } finally {
    clearTimeout(timer);
  }

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    if (response.status === 401 && !endpoint.includes('/api/auth/login') && !endpoint.includes('/api/auth/sso')) {
      removeStoredToken();
      window.dispatchEvent(new Event('auth:unauthorized'));
    }
    const message =
      data.error ||
      (response.status === 502 || response.status === 503 || response.status === 504
        ? 'Server sedang tidak tersedia. Coba lagi sebentar lagi.'
        : `Terjadi kesalahan (HTTP ${response.status})`);
    throw new ApiError(message, response.status, data);
  }

  return data;
}

function request<T>(endpoint: string, options: RequestInit = {}, timeoutMs?: number): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  if (method !== 'GET') return doRequest<T>(endpoint, options, timeoutMs);

  const existing = inflightGets.get(endpoint);
  if (existing) return existing as Promise<T>;
  const p = doRequest<T>(endpoint, options, timeoutMs).finally(() => inflightGets.delete(endpoint));
  inflightGets.set(endpoint, p);
  return p;
}

export interface DatabaseStatus {
  connected: boolean;
  checkedAt: string;
  latencyMs?: number;
  error?: string;
  server: { host: string; port: number; database: string; user: string };
  version?: string;
  uptimeSec?: number;
  threadsConnected?: number;
  maxConnections?: number;
  charset?: string;
  pool: { size: number; open: number; idle: number; queued: number };
  tables: Array<{ name: string; exists: boolean; rows?: number; sizeBytes?: number; updatedAt?: string | null }>;
  app: {
    ready: boolean;
    pendingWrites: number;
    failedWrites: number;
    lastWriteError?: { message: string; at: string };
    cached: { users: number; routers: number; auditLogs: number };
    oltLastLoadedAt: string | null;
  };
}

export const api = {
  system: {
    database: () => request<{ success: boolean; data: DatabaseStatus }>('/api/system/database'),
  },
  olt: {
    getData: () => request<{ success: boolean; data: OltData & { canEdit: boolean } }>('/api/olt/data'),
    saveData: (data: Partial<OltData>) =>
      request<{ success: boolean; data: OltData & { canEdit: boolean } }>('/api/olt/data', {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    seed: () =>
      request<{ success: boolean; data: OltData & { canEdit: boolean } }>('/api/olt/seed', { method: 'POST' }),
    testConnection: (oltId: string, port: string | number) =>
      request<{ success: boolean; data: { host: string; port: number; reachable: boolean; latency?: number; message: string } }>(
        `/api/olt/test-connection?olt=${encodeURIComponent(oltId)}&port=${encodeURIComponent(String(port))}`
      ),
    /** Masukkan ulang login aplikasi untuk membuka tab Terminal Telnet; menghasilkan tiket WebSocket. */
    unlockTerminal: (credentials: { username: string; password: string }) =>
      request<{ success: boolean; data: { ticket: string; expiresInSec: number } }>('/api/olt/terminal/unlock', {
        method: 'POST',
        body: JSON.stringify(credentials),
      }),
    /** Log sesi Terminal Telnet (butuh tiket dari unlockTerminal). */
    terminalSessions: (
      ticket: string,
      params: { limit?: number; offset?: number; q?: string; source?: 'terminal' | 'generator' } = {}
    ) => {
      const qs = new URLSearchParams();
      if (params.limit) qs.set('limit', String(params.limit));
      if (params.offset) qs.set('offset', String(params.offset));
      if (params.q) qs.set('q', params.q);
      if (params.source) qs.set('source', params.source);
      return request<{ success: boolean; data: { items: OltTerminalSession[]; total: number; canSeeAll: boolean } }>(
        `/api/olt/terminal/sessions?${qs.toString()}`,
        { headers: { 'X-Terminal-Ticket': ticket } }
      );
    },
    terminalSession: (ticket: string, id: string) =>
      request<{ success: boolean; data: OltTerminalSession & { transcript: string } }>(
        `/api/olt/terminal/sessions/${encodeURIComponent(id)}`,
        { headers: { 'X-Terminal-Ticket': ticket } }
      ),
  },

  oltMonitor: {
    list: () => request<{ success: boolean; data: MonitorListResponse }>('/api/olt-monitor/devices'),
    create: (data: MonitorDeviceInput) =>
      request<{ success: boolean; data: MonitorDevice }>('/api/olt-monitor/devices', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: MonitorDeviceInput) =>
      request<{ success: boolean; data: MonitorDevice }>(`/api/olt-monitor/devices/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    remove: (id: string) =>
      request<{ success: boolean }>(`/api/olt-monitor/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    test: (data: MonitorDeviceInput) =>
      request<{ success: boolean; data: { ok: boolean; message: string; latencyMs?: number } }>('/api/olt-monitor/test', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    diagnose: (id: string) =>
      request<{ success: boolean; data: MonitorDiagnose }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/diagnose`,
        {},
        120_000
      ),
    status: (id: string, opts: { force?: boolean; wait?: boolean; phaseBase?: 'auto' | '0' | '1' } = {}) => {
      const qs = new URLSearchParams();
      if (opts.force) qs.set('force', '1');
      if (opts.wait) qs.set('wait', '1');
      if (opts.phaseBase && opts.phaseBase !== 'auto') qs.set('phaseBase', opts.phaseBase);
      return request<{ success: boolean; data: MonitorStatus }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/status?${qs.toString()}`,
        {},
        // Polling SNMP OLT besar (ribuan ONU) / agen lambat (VSOL) bisa memakan waktu lebih dari 30 detik.
        160_000
      );
    },
    /** Baca ulang hanya ONU tertentu (maks. 200), mis. yang sedang tampil di tabel. */
    refreshOnus: (id: string, keys: string[], phaseBase: 'auto' | '0' | '1' = 'auto') =>
      request<{ success: boolean; data: RefreshOnusResponse }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/refresh-onus`,
        { method: 'POST', body: JSON.stringify({ keys, phaseBase }) },
        100_000
      ),
    onuAction: (id: string, body: { key: string; action: OnuAction; name?: string }) =>
      request<{ success: boolean; data: { message: string } }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/onu-action`,
        { method: 'POST', body: JSON.stringify(body) },
        60_000
      ),
    onuHistory: (id: string, key: string, days: number) =>
      request<{ success: boolean; data: OnuHistory }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/onu-history?key=${encodeURIComponent(key)}&days=${days}`
      ),
    events: (id: string, limit = 100) =>
      request<{ success: boolean; data: OltEvent[] }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/events?limit=${limit}`
      ),
    forgetMissing: (id: string, key: string) =>
      request<{ success: boolean }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/missing?key=${encodeURIComponent(key)}`,
        { method: 'DELETE' }
      ),
    ports: (id: string) =>
      request<{ success: boolean; data: PortsResponse }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/ports`,
        {},
        100_000
      ),
    portDetail: (id: string, ifIndex: number, name: string) =>
      request<{ success: boolean; data: PortDetail }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/port-detail?ifIndex=${ifIndex}&name=${encodeURIComponent(name)}`,
        {},
        60_000
      ),
    portAction: (id: string, body: { ifIndex: number; name: string; action: 'enable' | 'disable' }) =>
      request<{ success: boolean; data: { message: string } }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/port-action`,
        { method: 'POST', body: JSON.stringify(body) },
        60_000
      ),
    vlans: (id: string, force = false) =>
      request<{ success: boolean; data: VlanResponse }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/vlans${force ? '?force=1' : ''}`,
        {},
        130_000
      ),
    registerOptions: (id: string, ifIndex: number, pon: string) =>
      request<{ success: boolean; data: ZteRegisterOptions }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/register-options?ifIndex=${ifIndex}&pon=${encodeURIComponent(pon)}`,
        {},
        100_000
      ),
    register: (id: string, body: ZteRegisterRequest) =>
      request<{ success: boolean; data: ZteRegisterResult }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/register`,
        { method: 'POST', body: JSON.stringify(body) },
        240_000
      ),
    onuConfig: (id: string, key: string) =>
      request<{ success: boolean; data: ZteOnuConfig }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/onu-config?key=${encodeURIComponent(key)}`,
        {},
        100_000
      ),
    onuConfigChange: (
      id: string,
      body: { key: string; kind: ZteItemKind | 'identity'; op: 'create' | 'update' | 'delete'; id?: number; item?: unknown }
    ) =>
      request<{ success: boolean; data: ZteItemChangeResult }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/onu-config`,
        { method: 'POST', body: JSON.stringify(body) },
        200_000
      ),
    unregistered: (id: string, force = false) =>
      request<{ success: boolean; data: UnregisteredResponse }>(
        `/api/olt-monitor/devices/${encodeURIComponent(id)}/unregistered${force ? '?force=1' : ''}`,
        {},
        100_000
      ),
  },

  auth: {
    login: (credentials: { username: string; password: string }) =>
      request<{ success: boolean; token: string; user: User }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(credentials),
      }),
    sso: (code: string) =>
      request<{ success: boolean; token: string; user: User }>('/api/auth/sso', {
        method: 'POST',
        body: JSON.stringify({ code }),
      }),
    ssoLink: (body: { linkTicket: string; username: string; password: string }) =>
      request<{ success: boolean; token: string; user: User }>('/api/auth/sso/link', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    ssoSignOut: () => request<{ success: boolean }>('/api/auth/sso/signout', { method: 'POST', body: '{}' }),
    me: () => request<{ success: boolean; user: User }>('/api/auth/me'),
    changePassword: (body: { currentPassword: string; newPassword: string }) =>
      request<{ success: boolean; message: string; token: string; user: User }>('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
  },

  routers: {
    getAll: () => request<{ success: boolean; data: RouterSummary[] }>('/api/routers'),
    create: (data: any) =>
      request<{ success: boolean; data: RouterSummary }>('/api/routers', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: any) =>
      request<{ success: boolean; data: RouterSummary }>(`/api/routers/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      request<{ success: boolean; message: string }>(`/api/routers/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    testConnection: (id: string) =>
      request<{ success: boolean; data: RouterConnectionTestResult }>(`/api/routers/${encodeURIComponent(id)}/test`, {
        method: 'POST',
      }),
  },

  secrets: {
    getAll: (routerId: string) =>
      request<{ success: boolean; data: PppSecret[]; errors?: Record<string, string> }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/secrets`
      ),
    create: (routerId: string, secret: Partial<PppSecret>) =>
      request<{ success: boolean; data: PppSecret }>(`/api/routers/${encodeURIComponent(routerId)}/ppp/secrets`, {
        method: 'POST',
        body: JSON.stringify(secret),
      }),
    update: (routerId: string, name: string, patch: Partial<PppSecret>) =>
      request<{ success: boolean; data: PppSecret }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/secrets/${encodeURIComponent(name)}`,
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        }
      ),
    delete: (routerId: string, name: string) =>
      request<{ success: boolean; message: string }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/secrets/${encodeURIComponent(name)}`,
        {
          method: 'DELETE',
        }
      ),
    bulkAction: (routerId: string, body: { action: string; items: Array<{ name: string; routerId?: string }>; targetProfile?: string }) =>
      request<{ success: boolean; successCount: number; total: number; errors?: Record<string, string> }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/secrets/bulk-action`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        }
      ),
  },

  active: {
    getAll: (routerId: string) =>
      request<{ success: boolean; data: PppActive[]; errors?: Record<string, string> }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/active`
      ),
    disconnect: (routerId: string, name: string, targetRouterId?: string) =>
      request<{ success: boolean; message: string }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/active/${encodeURIComponent(name)}${
          targetRouterId ? `?routerId=${encodeURIComponent(targetRouterId)}` : ''
        }`,
        {
          method: 'DELETE',
        }
      ),
    bulkDisconnect: (routerId: string, items: Array<{ name: string; routerId?: string }>) =>
      request<{ success: boolean; disconnectedCount: number }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/active/bulk-disconnect`,
        {
          method: 'POST',
          body: JSON.stringify({ items }),
        }
      ),
    getHistory: (routerId: string, name: string) =>
      request<{ success: boolean; data: Array<{ id: string; timestamp: string; type: 'connected' | 'disconnected'; username: string; routerName: string; ipAddress: string; details?: string }> }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/active/${encodeURIComponent(name)}/history`
      ),
    getTraffic: (routerId: string, name: string, targetRouterId?: string) =>
      request<{ success: boolean; data: SessionTrafficInfo }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/active/${encodeURIComponent(name)}/traffic${
          targetRouterId ? `?routerId=${encodeURIComponent(targetRouterId)}` : ''
        }`
      ),
    ping: (routerId: string, body: { address: string; count?: number; size?: number; targetRouterId?: string }) =>
      request<{
        success: boolean;
        data: {
          target: string;
          routerName: string;
          sent: number;
          received: number;
          lost: number;
          packetLoss: number;
          minRtt: number;
          avgRtt: number;
          maxRtt: number;
          packets: Array<{
            seq: number;
            host: string;
            size: number;
            ttl: number;
            timeMs: number;
            status: 'reply' | 'timeout';
          }>;
          timestamp: number;
        };
      }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/active/ping${
          body.targetRouterId ? `?routerId=${encodeURIComponent(body.targetRouterId)}` : ''
        }`,
        {
          method: 'POST',
          body: JSON.stringify({ address: body.address, count: body.count, size: body.size }),
        }
      ),
  },

  profiles: {
    getAll: (routerId: string) =>
      request<{ success: boolean; data: PppProfile[]; errors?: Record<string, string> }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/profiles`
      ),
    create: (routerId: string, profile: Partial<PppProfile>) =>
      request<{ success: boolean; data: PppProfile }>(`/api/routers/${encodeURIComponent(routerId)}/ppp/profiles`, {
        method: 'POST',
        body: JSON.stringify(profile),
      }),
    update: (routerId: string, name: string, patch: Partial<PppProfile>) =>
      request<{ success: boolean; data: PppProfile }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/profiles/${encodeURIComponent(name)}`,
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        }
      ),
    delete: (routerId: string, name: string) =>
      request<{ success: boolean; message: string }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/profiles/${encodeURIComponent(name)}`,
        {
          method: 'DELETE',
        }
      ),
    bulkAction: (
      routerId: string,
      body: {
        action: 'change_dns' | 'change_rate_limit' | 'change_local_address' | 'change_remote_address' | 'delete';
        items: Array<{ name: string; routerId?: string }>;
        dnsServer?: string;
        rateLimit?: string;
        localAddress?: string;
        remoteAddress?: string;
      }
    ) =>
      request<{ success: boolean; successCount: number; total: number; errors?: Record<string, string> }>(
        `/api/routers/${encodeURIComponent(routerId)}/ppp/profiles/bulk-action`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        }
      ),
  },

  queues: {
    getAll: (routerId: string) =>
      request<{ success: boolean; data: SimpleQueue[]; errors?: Record<string, string> }>(
        `/api/routers/${encodeURIComponent(routerId)}/queues`
      ),
    create: (routerId: string, queue: Partial<SimpleQueue>) =>
      request<{ success: boolean; data: SimpleQueue }>(`/api/routers/${encodeURIComponent(routerId)}/queues`, {
        method: 'POST',
        body: JSON.stringify(queue),
      }),
    update: (routerId: string, name: string, patch: Partial<SimpleQueue>) =>
      request<{ success: boolean; data: SimpleQueue }>(
        `/api/routers/${encodeURIComponent(routerId)}/queues/${encodeURIComponent(name)}`,
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        }
      ),
    delete: (routerId: string, name: string) =>
      request<{ success: boolean; message: string }>(
        `/api/routers/${encodeURIComponent(routerId)}/queues/${encodeURIComponent(name)}`,
        {
          method: 'DELETE',
        }
      ),
  },

  pools: {
    getAll: (routerId: string) =>
      request<{ success: boolean; data: IpPool[]; errors?: Record<string, string> }>(
        `/api/routers/${encodeURIComponent(routerId)}/ip-pools`
      ),
    create: (routerId: string, pool: Partial<IpPool>) =>
      request<{ success: boolean; data: IpPool }>(`/api/routers/${encodeURIComponent(routerId)}/ip-pools`, {
        method: 'POST',
        body: JSON.stringify(pool),
      }),
    update: (routerId: string, name: string, patch: Partial<IpPool>) =>
      request<{ success: boolean; data: IpPool }>(
        `/api/routers/${encodeURIComponent(routerId)}/ip-pools/${encodeURIComponent(name)}`,
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        }
      ),
    delete: (routerId: string, name: string) =>
      request<{ success: boolean; message: string }>(
        `/api/routers/${encodeURIComponent(routerId)}/ip-pools/${encodeURIComponent(name)}`,
        {
          method: 'DELETE',
        }
      ),
  },

  overview: {
    get: () => request<{ success: boolean; data: OverviewData }>('/api/overview'),
    getTrends: (range: string = '24h') =>
      request<{ success: boolean; data: SessionTrendResponse }>(
        `/api/overview/trends?range=${encodeURIComponent(range)}`
      ),
  },

  audit: {
    getAll: () => request<{ success: boolean; data: AuditLogItem[] }>('/api/audit-logs'),
    resetDemo: () => request<{ success: boolean; message: string }>('/api/demo/reset-demo', { method: 'POST' }),
  },

  users: {
    getAll: () => request<{ success: boolean; data: User[] }>('/api/users'),
    create: (data: Partial<User> & { password?: string }) =>
      request<{ success: boolean; data: User }>('/api/users', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<User> & { password?: string }) =>
      request<{ success: boolean; data: User }>(`/api/users/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      request<{ success: boolean; message: string }>(`/api/users/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    unlinkSso: (id: string) =>
      request<{ success: boolean; data: User }>(`/api/users/${encodeURIComponent(id)}/sso`, { method: 'DELETE' }),
  },
};
