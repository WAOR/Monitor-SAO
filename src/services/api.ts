import type {
  AdminClient,
  LoadRecord,
  LoadRecordsResponse,
  Me,
  NodeInfo,
  PingRecord,
  PingRecordsResponse,
  PingTask,
  PingTaskStats,
  PublicConfig,
  ThemeSettings,
} from "@/types/komari";
import {
  convertMonitorNodeToInfo,
  convertMonitorNodeToMetrics,
  safeMonitorNodes,
  type MonitorHistoryPoint,
  type MonitorMe,
  type MonitorMetricsHistoryResponse,
} from "@/types/monitor";
import {
  getLocalThemeSettings,
  replaceLocalThemeSettings,
  saveLocalThemeSettings,
} from "@/services/themeSettingsStore";
import { getRawNode } from "@/services/wsStore";
import {
  THEME_CONFIG_KEYS,
  THEME_CONFIG_KEYS_SET,
  normalizeThemeSettings,
} from "@/utils/themeSettings";
import type { TrafficMetricSeries } from "@/utils/trafficStats";

export const ADMIN_USERNAME_KEY = "sao_admin_username";

export class ApiRequestError extends Error {
  status: number;
  endpoint: string;

  constructor(message: string, status: number, endpoint: string) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.endpoint = endpoint;
  }
}

export class MetricApiUnavailableError extends Error {
  constructor(message = "Metric API is not available") {
    super(message);
    this.name = "MetricApiUnavailableError";
  }
}

export function warnDegradedOnce(_key: string, _message: string): void {
  // no-op
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  timeout?: number;
  skipMetricQuery?: boolean;
  forceRefresh?: boolean;
}

export interface TodayTrafficMetricsResponse {
  series: TrafficMetricSeries[];
  rangeStartMs: number;
  rangeEndMs: number;
  intervalSeconds: number;
}

const MAX_METRICS_CONCURRENCY = 3;
const MAX_503_RETRIES = 4;
const RETRY_BASE_DELAY_MS = 60;

let activeMetricsRequests = 0;
const metricsWaitQueue: Array<() => void> = [];

function createAbortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

function acquireMetricsSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (activeMetricsRequests < MAX_METRICS_CONCURRENCY) {
    activeMetricsRequests += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const wake = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      activeMetricsRequests += 1;
      resolve();
    };
    const onAbort = () => {
      const idx = metricsWaitQueue.indexOf(wake);
      if (idx >= 0) {
        metricsWaitQueue.splice(idx, 1);
      }
      reject(createAbortError());
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    metricsWaitQueue.push(wake);
  });
}

function releaseMetricsSlot(): void {
  activeMetricsRequests = Math.max(0, activeMetricsRequests - 1);
  if (activeMetricsRequests < MAX_METRICS_CONCURRENCY && metricsWaitQueue.length > 0) {
    const next = metricsWaitQueue.shift();
    if (next) next();
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * 基础 API fetch 工具（原生实现）
 */
async function rawApiFetch<T>(path: string, options?: RequestOptions & RequestInit): Promise<T> {
  const timeoutVal = options?.timeoutMs ?? options?.timeout ?? 15000;
  const { signal, ...restInit } = options || {};
  const controller = new AbortController();

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  if (timeoutVal > 0) {
    timeoutId = setTimeout(() => controller.abort(), timeoutVal);
  }

  const handleAbort = () => controller.abort();
  if (signal) {
    signal.addEventListener("abort", handleAbort, { once: true });
  }

  try {
    const res = await fetch(path, {
      credentials: "include",
      ...restInit,
      signal: controller.signal,
      headers: restInit.body
        ? { "Content-Type": "application/json", ...restInit.headers }
        : restInit.headers,
    });

    if (!res.ok) {
      const contentType = res.headers?.get?.("content-type") || "";
      let errText = "";
      // 官方规范：hub 的错误回复一律是一行中文纯文本（Content-Type: text/plain），可以原样显示给访客。
      // 不是 text/plain 的错误回复来自反代或 CDN，不要直接显示出来，按 HTTP 状态码提供友好提示。
      const isPlain = contentType.toLowerCase().includes("text/plain");
      if (isPlain && typeof res.text === "function") {
        const raw = await res.text().catch(() => "");
        if (!/<[a-z][\s\S]*>/i.test(raw) && raw.trim()) {
          errText = raw.trim();
        }
      }
      if (!errText) {
        if (res.status >= 500) {
          errText = `服务暂时无法访问（HTTP ${res.status}），稍后再试`;
        } else if (res.status === 401 || res.status === 403) {
          errText = `需要登录或权限不足（HTTP ${res.status}）`;
        } else if (res.status === 404) {
          errText = `请求的资源不存在（HTTP 404）`;
        } else {
          errText = res.statusText || `请求失败（HTTP ${res.status}）`;
        }
      }
      throw new ApiRequestError(errText, res.status, path);
    }

    if (res.status === 204) {
      return undefined as T;
    }

    return (await res.json()) as T;
  } catch (error) {
    if (error instanceof ApiRequestError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    throw new ApiRequestError(msg, 0, path);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (signal) signal.removeEventListener("abort", handleAbort);
  }
}

/**
 * 基础 API fetch 工具
 * 对 /metrics 历史查询接口做最大并发 3 限流与 503 退避重试，以适配 Monitor Hub 并发槽位上限
 */
async function apiFetch<T>(path: string, options?: RequestOptions & RequestInit): Promise<T> {
  if (!path.includes("/metrics")) {
    return rawApiFetch<T>(path, options);
  }

  const signal = options?.signal;
  for (let attempt = 0; attempt <= MAX_503_RETRIES; attempt++) {
    try {
      await acquireMetricsSlot(signal);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new ApiRequestError(msg, 0, path);
    }

    let released = false;
    const releaseOnce = () => {
      if (!released) {
        released = true;
        releaseMetricsSlot();
      }
    };

    try {
      return await rawApiFetch<T>(path, options);
    } catch (error) {
      releaseOnce();
      if (
        error instanceof ApiRequestError &&
        error.status === 503 &&
        attempt < MAX_503_RETRIES &&
        !signal?.aborted
      ) {
        try {
          await sleepWithSignal(RETRY_BASE_DELAY_MS * (attempt + 1), signal);
        } catch (abortErr) {
          const msg = abortErr instanceof Error ? abortErr.message : String(abortErr);
          throw new ApiRequestError(msg, 0, path);
        }
        continue;
      }
      throw error;
    } finally {
      releaseOnce();
    }
  }

  throw new ApiRequestError("请求失败", 503, path);
}

/** 从 localStorage 读取管理员自定义昵称 */
export function extractUsernameFromStorage(): string {
  try {
    const val = typeof window !== "undefined" ? window.localStorage.getItem(ADMIN_USERNAME_KEY) : null;
    if (typeof val === "string") {
      const sanitized = val.replace(/[\x00-\x1F\x7F]/g, "").trim();
      if (sanitized && sanitized.toLowerCase() !== "admin" && sanitized.length <= 40) {
        return sanitized;
      }
    }
  } catch {}
  return "";
}

export const THEME_SHORT = "sao";

/** 解析当前登录用户的显示名称，优先级：服务端主题配置 -> Storage 自定义昵称 -> 保底 "Admin" */
export function resolveAuthUsername(authed = true): string {
  if (!authed) return "";
  if (serverThemeSettingsCache && typeof serverThemeSettingsCache.adminNickname === "string") {
    const fromServer = serverThemeSettingsCache.adminNickname.trim();
    if (fromServer && fromServer.toLowerCase() !== "admin") {
      return fromServer;
    }
  }
  const fromStorage = extractUsernameFromStorage();
  if (fromStorage) return fromStorage;
  return "Admin";
}

/** 保存自定义昵称：本地即时响应 + 服务端官方接口持久化 */
export function saveAdminUsername(nickname: string): Promise<void> {
  const sanitized = nickname.replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, 40);
  try {
    if (typeof window !== "undefined") {
      if (sanitized) {
        window.localStorage.setItem(ADMIN_USERNAME_KEY, sanitized);
        saveLocalThemeSettings({ ...getLocalThemeSettings(), adminNickname: sanitized });
      } else {
        window.localStorage.removeItem(ADMIN_USERNAME_KEY);
        const next = { ...getLocalThemeSettings() };
        delete next.adminNickname;
        saveLocalThemeSettings(next);
      }
    }
  } catch {}
  if (serverThemeSettingsCache) {
    serverThemeSettingsCache.adminNickname = sanitized;
  }
  // 仅在真实浏览器运行环境下异步同步到服务端数据库持久化
  if (
    typeof window !== "undefined" &&
    typeof window.location !== "undefined" &&
    Boolean(window.location.origin)
  ) {
    return saveThemeSettings({ adminNickname: sanitized }).catch(() => {});
  }
  return Promise.resolve();
}

/** 消费早期预取的 /api/me 请求 (若存在) */
async function fetchMeWithEarlyData(options?: RequestOptions): Promise<MonitorMe> {
  const early =
    typeof window !== "undefined"
      ? (window as unknown as { __EARLY_DATA__?: { me?: Promise<MonitorMe | null> | null } })
          .__EARLY_DATA__?.me
      : null;
  if (early) {
    try {
      const data = await early;
      if (data && typeof data === "object" && ("site_name" in data || "authed" in data)) {
        return data;
      }
    } catch {}
  }
  return apiFetch<MonitorMe>("/api/me", options);
}

/** 获取当前 MonitorMe 完整信息 /api/me */
export async function getMonitorMe(options?: RequestOptions): Promise<MonitorMe> {
  return fetchMeWithEarlyData(options);
}

/** 获取当前登录态 /api/me */
export async function getMe(options?: RequestOptions): Promise<Me> {
  const data = await fetchMeWithEarlyData(options);
  const username = data.authed ? resolveAuthUsername(true) : "";

  return {
    logged_in: data.authed,
    username,
    uuid: "",
    history_days: data.history_days,
  };
}

let serverThemeSettingsCache: Record<string, unknown> | null = null;
let serverThemeConfigFetched = false;

export function clearServerThemeSettingsCache(): void {
  serverThemeSettingsCache = null;
  serverThemeConfigFetched = false;
}

/**
 * 获取服务端持久化的主题配置 GET /api/themes/{short}/config
 * 官方标准：401、404 与网络错误一律按默认值兜底，平滑降级，不抛出异常破坏页面渲染
 */
export async function fetchServerThemeConfig(options?: RequestOptions): Promise<Record<string, unknown>> {
  if (serverThemeSettingsCache !== null) {
    return serverThemeSettingsCache;
  }
  if (typeof window === "undefined" || typeof fetch === "undefined") {
    return {};
  }

  // 1. 优先请求官方标准接口 GET /api/themes/{short}/config
  try {
    const res = await fetch(`/api/themes/${THEME_SHORT}/config`, {
      cache: "no-cache",
      signal: options?.signal,
    });
    if (res.ok) {
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/json") || !contentType.includes("text/html")) {
        const data: unknown = await res.json();
        if (data && typeof data === "object" && !Array.isArray(data)) {
          serverThemeSettingsCache = data as Record<string, unknown>;
          serverThemeConfigFetched = true;
          return serverThemeSettingsCache;
        }
      }
    }
  } catch {}

  // 2. 兼容回退：探测部署根目录历史遗留的静态全站配置 (sao-config.json)
  const candidateUrls = ["./sao-config.json", "/sao-config.json"];
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 800) : null;

  try {
    const fetchPromises = candidateUrls.map(async (url) => {
      const res = await fetch(url, {
        cache: "no-cache",
        signal: controller?.signal,
      });
      const contentType = res.headers.get("content-type") ?? "";
      if (res.ok && !contentType.includes("text/html")) {
        const text = await res.text();
        if (text.trim().startsWith("{")) {
          const data: unknown = JSON.parse(text);
          if (data && typeof data === "object" && !Array.isArray(data)) {
            return data as Record<string, unknown>;
          }
        }
      }
      throw new Error("Invalid config");
    });

    const resolved = await Promise.any(fetchPromises);
    serverThemeSettingsCache = resolved;
    serverThemeConfigFetched = true;
    return serverThemeSettingsCache;
  } catch {
    serverThemeSettingsCache = {};
    serverThemeConfigFetched = false;
    return serverThemeSettingsCache;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/** 兼容旧命名导出 */
export const fetchStaticThemeSettings = fetchServerThemeConfig;

/** 获取站点全局配置 - 并发请求与早期数据优化 */
export async function getPublic(options?: RequestOptions): Promise<PublicConfig> {
  // 确保重新获取配置时从网络拉取最新的服务端主题配置，而不是死死卡在单例内存变量中
  clearServerThemeSettingsCache();

  const [me, serverSettings] = await Promise.all([
    fetchMeWithEarlyData(options),
    fetchServerThemeConfig(options),
  ]);
  const localSettings = getLocalThemeSettings();

  let mergedSettings: Record<string, unknown>;

  if (serverThemeConfigFetched) {
    // 服务端官方配置成功获取，服务端为绝对唯一权威源：
    // 1. 服务端配置完整继承
    // 2. 本地存储仅保留非 schema 的复杂扩展数据（如 costPremiums/homepagePingBindings 等，若服务端未存储）
    // 3. 官方 schema 字段一律以服务端为准；若服务端未返回或已清空（如 adminNickname），绝不允许本地旧缓存死灰复燃！
    mergedSettings = { ...serverSettings };

    for (const [key, val] of Object.entries(localSettings)) {
      if (!THEME_CONFIG_KEYS_SET.has(key) && !(key in mergedSettings)) {
        mergedSettings[key] = val;
      }
    }

    // 同步刷新本地存储，清理掉已被服务端删除或修改的 schema 字段（如已清空的昵称等）
    try {
      if (typeof window !== "undefined") {
        let localDirty = false;
        const nextLocal = { ...localSettings };

        for (const key of THEME_CONFIG_KEYS) {
          if (key in serverSettings) {
            if (nextLocal[key] !== serverSettings[key]) {
              nextLocal[key] = serverSettings[key];
              localDirty = true;
            }
          } else if (key in nextLocal) {
            delete nextLocal[key];
            localDirty = true;
          }
        }

        const sName =
          typeof serverSettings.adminNickname === "string"
            ? serverSettings.adminNickname.trim()
            : "";
        if (sName) {
          window.localStorage.setItem(ADMIN_USERNAME_KEY, sName);
        } else {
          window.localStorage.removeItem(ADMIN_USERNAME_KEY);
        }

        if (localDirty) {
          replaceLocalThemeSettings(nextLocal);
        }
      }
    } catch {}
  } else {
    // 离线或服务端接口异常时：以本地快照垫底兜底
    mergedSettings = {
      ...localSettings,
      ...serverSettings,
    };
  }

  return ({
    sitename: me.site_name || "Monitor",
    description: "",
    theme: THEME_SHORT,
    version: "1.0.12",
    private_site: !me.public_page,
    theme_settings: normalizeThemeSettings(mergedSettings) as ThemeSettings,
    record_preserve_time: 168,
    ping_record_preserve_time: 24,
    allow_theme_switch: true,
  } as unknown) as PublicConfig;
}

/** 获取节点列表 */
export async function getNodes(options?: RequestOptions): Promise<NodeInfo[]> {
  const data = await apiFetch<unknown>("/api/nodes", options);
  const safeList = safeMonitorNodes(data);
  return safeList.map(convertMonitorNodeToInfo);
}

/** 获取所有节点最新状态字典 */
export async function getNodesLatestStatus(options?: RequestOptions): Promise<Record<string, unknown>> {
  const data = await apiFetch<unknown>("/api/nodes", options);
  const safeList = safeMonitorNodes(data);
  const result: Record<string, unknown> = {};

  for (const node of safeList) {
    const uuid = String(node.id);
    const metrics = convertMonitorNodeToMetrics(node);
    result[uuid] = metrics;
  }
  return result;
}

/**
 * 获取节点历史负载记录
 * GET /api/nodes/{id}/metrics?hours={hours}&points=300&series=metrics
 */
export async function getLoadRecords(
  uuid: string,
  hours: number,
  options?: RequestOptions,
): Promise<LoadRecordsResponse> {
  const queryHours = Math.max(1, Math.min(hours || 1, 8760));
  const path = `/api/nodes/${encodeURIComponent(uuid)}/metrics?hours=${queryHours}&points=300&series=metrics`;

  try {
    const data = await apiFetch<MonitorMetricsHistoryResponse>(path, options);
    const hasConnectionHistory = (data.metrics ?? []).some(
      (m: MonitorHistoryPoint) =>
        (typeof m.tcp === "number" && m.tcp > 0) ||
        (typeof m.udp === "number" && m.udp > 0) ||
        (typeof m.connections === "number" && m.connections > 0) ||
        (typeof m.connections_udp === "number" && m.connections_udp > 0),
    );
    const hasProcessHistory = (data.metrics ?? []).some(
      (m: MonitorHistoryPoint) =>
        (typeof m.procs === "number" && m.procs > 0) ||
        (typeof m.process === "number" && m.process > 0),
    );

    const records: LoadRecord[] = (data.metrics ?? []).map((m: MonitorHistoryPoint) => ({
      cpu: m.cpu,
      cpu_max: m.cpu_max,
      minutes: m.minutes,
      step: data.step,
      gpu: 0,
      ram: m.mem_used,
      ram_total: 0,
      swap: typeof m.swap_used === "number" ? m.swap_used : 0,
      swap_total: 0,
      load: typeof m.load === "number" ? m.load : 0,
      temp: 0,
      disk: m.disk_used,
      disk_total: 0,
      net_in: m.net_rx,
      net_out: m.net_tx,
      net_in_max: m.net_rx_max,
      net_out_max: m.net_tx_max,
      net_total_up: 0,
      net_total_down: 0,
      process: typeof m.procs === "number" ? m.procs : (m.process ?? 0),
      connections: typeof m.tcp === "number" ? m.tcp : (m.connections ?? 0),
      connections_udp: typeof m.udp === "number" ? m.udp : (m.connections_udp ?? 0),
      time: m.ts * 1000,
      client: uuid,
    }));

    return {
      count: records.length,
      records,
      intervalSeconds: typeof data.step === "number" && data.step > 0 ? data.step : undefined,
      hasConnectionHistory,
      hasProcessHistory,
    };
  } catch (_error) {
    return {
      count: 0,
      records: [],
    };
  }
}

/**
 * 归一化 Monitor Hub 返回的单条 Ping 探测点：
 * - `latency == null`、负值或 `loss >= 100` 一律视为探测超时（value = -1），
 *   严禁兜底成 0 ms，否则详情页曲线会被拉到 0 ms 贴底横线。
 */
export function resolveMonitorPingValue(
  latency: number | null | undefined,
  loss: number | null | undefined,
): number {
  if (typeof loss === "number" && Number.isFinite(loss) && loss >= 100) {
    return -1;
  }
  if (typeof latency !== "number" || !Number.isFinite(latency) || latency < 0) {
    return -1;
  }
  return latency;
}

function resolveMonitorPingLoss(
  latency: number | null | undefined,
  loss: number | null | undefined,
): number {
  if (typeof loss === "number" && Number.isFinite(loss)) {
    return Math.min(100, Math.max(0, loss));
  }
  return resolveMonitorPingValue(latency, loss) < 0 ? 100 : 0;
}

/**
 * 获取节点历史 Ping 记录与探测任务
 * GET /api/nodes/{id}/metrics?hours={hours}&points=300&series=ping
 */
export async function getPingRecords(
  uuid: string,
  hours: number,
  options?: RequestOptions,
): Promise<PingRecordsResponse> {
  const queryHours = Math.max(1, Math.min(hours || 1, 8760));
  const path = `/api/nodes/${encodeURIComponent(uuid)}/metrics?hours=${queryHours}&points=300&series=ping`;

  try {
    const data = await apiFetch<MonitorMetricsHistoryResponse>(path, options);
    const records: PingRecord[] = (data.ping ?? []).map((p) => ({
      task_id: p.task_id,
      time: p.ts * 1000,
      value: resolveMonitorPingValue(p.latency, p.loss),
      client: uuid,
      loss: resolveMonitorPingLoss(p.latency, p.loss),
    }));

    const intervalSeconds =
      typeof data.step === "number" && data.step > 0 ? data.step : undefined;

    const tasks: PingTask[] = Object.entries(data.probes ?? {}).map(([idStr, name]) => {
      const id = Number(idStr);
      const loss = data.loss?.[idStr] ?? 0;
      return {
        id,
        name,
        interval: intervalSeconds ?? 60,
        loss,
        clients: [uuid],
        type: "icmp",
        target: "",
        weight: 0,
      };
    });

    return {
      count: records.length,
      records,
      tasks,
      intervalSeconds,
    };
  } catch (_error) {
    return {
      count: 0,
      records: [],
      tasks: [],
    };
  }
}

// 节点 Ping Metrics 共享请求池与短时内存缓存（彻底解决 N 节点 × M 线路重复并发轰炸）
const nodePingMetricsCache = new Map<string, { data: MonitorMetricsHistoryResponse; expiresAt: number }>();
const inFlightNodePingRequests = new Map<string, Promise<MonitorMetricsHistoryResponse>>();

function clearNodeScopedCache(
  cache: Map<string, { data: MonitorMetricsHistoryResponse; expiresAt: number }>,
  uuid?: string,
): void {
  if (uuid) {
    for (const key of cache.keys()) {
      if (key.startsWith(`${uuid}:`)) {
        cache.delete(key);
      }
    }
  } else {
    cache.clear();
  }
}

export function clearNodePingMetricsCache(uuid?: string): void {
  clearNodeScopedCache(nodePingMetricsCache, uuid);
}

async function fetchNodePingMetricsShared(
  uuid: string,
  hours: number,
  options?: RequestOptions,
): Promise<MonitorMetricsHistoryResponse> {
  const cacheKey = `${uuid}:${hours}`;
  const now = Date.now();

  const cached = nodePingMetricsCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.data;
  }

  const inFlight = inFlightNodePingRequests.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const promise = (async () => {
    try {
      const path = `/api/nodes/${encodeURIComponent(uuid)}/metrics?hours=${hours}&points=60&series=ping`;
      const data = await apiFetch<MonitorMetricsHistoryResponse>(path, options);
      nodePingMetricsCache.set(cacheKey, {
        data,
        expiresAt: Date.now() + 10_000,
      });
      return data;
    } catch (error) {
      if (cached && !options?.signal?.aborted) {
        return cached.data;
      }
      throw error;
    } finally {
      inFlightNodePingRequests.delete(cacheKey);
    }
  })();

  inFlightNodePingRequests.set(cacheKey, promise);
  return promise;
}

/** 获取首页 Ping 概览（兼容多线路与单线路探测展示） */
export async function getPingOverview(
  hours = 1,
  taskId?: number,
  options?: { signal?: AbortSignal; entityIds?: string[]; includeStats?: boolean },
): Promise<PingRecordsResponse> {
  const queryHours = Math.max(1, Math.min(hours || 1, 24));
  let nodeUuids = options?.entityIds ?? [];
  if (nodeUuids.length === 0) {
    try {
      const nodes = await getNodes(options);
      nodeUuids = nodes.map((n) => n.uuid);
    } catch {
      nodeUuids = [];
    }
  }

  const allRecords: PingRecord[] = [];
  const taskMap = new Map<number, PingTask>();
  const statsList: PingTaskStats[] = [];
  let detectedStep: number | undefined;

  await Promise.all(
    nodeUuids.map(async (uuid) => {
      try {
        const data = await fetchNodePingMetricsShared(uuid, queryHours, options);
        const step =
          typeof data.step === "number" && Number.isFinite(data.step) && data.step > 0
            ? data.step
            : undefined;
        if (step != null) {
          detectedStep = detectedStep == null ? step : Math.max(detectedStep, step);
        }
        if (data.probes) {
          for (const [idStr, name] of Object.entries(data.probes)) {
            const id = Number(idStr);
            if (!taskMap.has(id)) {
              taskMap.set(id, {
                id,
                name: name || `线路 #${id}`,
                interval: step ?? 60,
                loss: data.loss?.[idStr] ?? 0,
                clients: [uuid],
                type: "icmp",
                target: "",
                weight: 0,
              });
            } else {
              const item = taskMap.get(id)!;
              if (!item.clients.includes(uuid)) item.clients.push(uuid);
            }
          }
        }

        const pings = data.ping ?? [];
        for (const p of pings) {
          if (taskId != null && p.task_id !== taskId) continue;
          allRecords.push({
            task_id: p.task_id,
            time: p.ts * 1000,
            value: resolveMonitorPingValue(p.latency, p.loss),
            client: uuid,
            loss: resolveMonitorPingLoss(p.latency, p.loss),
          });
        }
      } catch {
        // 忽略节点错误
      }
    }),
  );

  return {
    count: allRecords.length,
    records: allRecords,
    tasks: Array.from(taskMap.values()),
    stats: statsList,
    intervalSeconds: detectedStep ?? 60,
  };
}

export async function getPingOverviewStats(
  _hours: number,
  _taskIds: number[],
  _options?: RequestOptions & { entityIds?: string[] },
): Promise<PingTaskStats[]> {
  return [];
}

export function prewarmPingOverviewDependencies(): void {}

// 节点历史指标请求池与短时缓存（30s）
const nodeMetricsHistoryCache = new Map<string, { data: MonitorMetricsHistoryResponse; expiresAt: number }>();
const inFlightNodeMetricsRequests = new Map<string, Promise<MonitorMetricsHistoryResponse>>();

export function clearNodeMetricsHistoryCache(uuid?: string): void {
  clearNodeScopedCache(nodeMetricsHistoryCache, uuid);
}

export async function fetchNodeMetricsHistoryShared(
  uuid: string,
  hours: number,
  options?: RequestOptions & { points?: number },
): Promise<MonitorMetricsHistoryResponse> {
  const pointsParam = options?.points ? `&points=${options.points}` : "";
  const cacheKey = `${uuid}:${hours}:${options?.points || "full"}`;
  const now = Date.now();

  const cached = nodeMetricsHistoryCache.get(cacheKey);
  if (!options?.forceRefresh && cached && cached.expiresAt > now) {
    return cached.data;
  }

  const inFlight = inFlightNodeMetricsRequests.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  // 尝试命中 HTML 阶段流水线超前预取的 EARLY_DATA.metrics (适用于 7 小时轻量请求)
  const earlyPromise =
    !options?.forceRefresh && hours <= 7
      ? (window as unknown as {
          __EARLY_DATA__?: {
            metrics?: Record<string, Promise<MonitorMetricsHistoryResponse | null>>;
          };
        })?.__EARLY_DATA__?.metrics?.[uuid]
      : null;

  const promise = (async () => {
    try {
      if (earlyPromise) {
        const earlyData = await earlyPromise;
        if (earlyData && Array.isArray(earlyData.metrics) && earlyData.metrics.length > 0) {
          nodeMetricsHistoryCache.set(cacheKey, {
            data: earlyData,
            expiresAt: Date.now() + 30_000,
          });
          return earlyData;
        }
      }

      // 未传 points 参数时获取 Hub 原生完整时序粒度；传 points 参数时走极速轻量采样
      const path = `/api/nodes/${encodeURIComponent(uuid)}/metrics?hours=${hours}${pointsParam}&series=metrics`;
      const data = await apiFetch<MonitorMetricsHistoryResponse>(path, options);
      nodeMetricsHistoryCache.set(cacheKey, {
        data,
        expiresAt: Date.now() + 30_000,
      });
      return data;
    } catch (error) {
      if (cached && !options?.signal?.aborted) {
        return cached.data;
      }
      throw error;
    } finally {
      inFlightNodeMetricsRequests.delete(cacheKey);
    }
  })();

  inFlightNodeMetricsRequests.set(cacheKey, promise);
  return promise;
}

/**
 * 获取今日流量聚合数据
 * 结合 Monitor 探针节点实时数据与 24h 历史指标，进行梯形数值积分统计与网络速率采样提取
 */
export async function getTodayTrafficMetrics(
  entityIds?: string[],
  startMs?: number,
  endMs?: number,
  options?: RequestOptions & { mode?: "full" | "summary" },
): Promise<TodayTrafficMetricsResponse> {
  const now = Date.now();
  const rangeStartMs = startMs ?? now - 86400000;
  const rangeEndMs = endMs ?? now;

  let uuids = entityIds && entityIds.length > 0 ? entityIds : [];
  if (uuids.length === 0) {
    try {
      const nodes = await getNodes(options);
      uuids = nodes.map((n) => n.uuid);
    } catch {
      uuids = [];
    }
  }

  if (uuids.length === 0) {
    return {
      series: [],
      rangeStartMs,
      rangeEndMs,
      intervalSeconds: 60,
    };
  }

  const hoursDiff = (rangeEndMs - rangeStartMs) / (3600 * 1000);
  const isSummary = options?.mode === "summary";
  // 检查是否所有节点均具备服务端原生 day_tx / day_rx 权威日统计
  const allHaveServerDayTraffic = uuids.every((uuid) => {
    const raw = getRawNode(uuid);
    return raw != null && (typeof raw.day_tx === "number" || typeof raw.day_rx === "number");
  });
  // 当处于首页卡片 summary 模式且具备原生统计时，时序仅供右侧 7 阶微图使用，精准锁定 7 小时；
  // 否则根据实际时间跨度拉取
  const queryHours = isSummary && allHaveServerDayTraffic
    ? 7
    : Math.max(1, Math.min(24, Math.ceil(hoursDiff) + 1));
  const queryOptions = isSummary ? { ...options, points: 120 } : options;

  const series: TrafficMetricSeries[] = [];

  await Promise.all(
    uuids.map(async (uuid) => {
      try {
        const rawNode = getRawNode(uuid);
        let historyData: MonitorMetricsHistoryResponse | null = null;
        try {
          historyData = await fetchNodeMetricsHistoryShared(uuid, queryHours, queryOptions);
        } catch {
          // 容错单个节点网络异常
        }

        const rawPoints = historyData?.metrics ?? [];
        const todayPoints = rawPoints
          .filter((p) => {
            const pMs = p.ts * 1000;
            return pMs >= rangeStartMs && pMs <= rangeEndMs;
          })
          .sort((a, b) => a.ts - b.ts);

        const rateUpPoints: TrafficMetricSeries["points"] = [];
        const rateDownPoints: TrafficMetricSeries["points"] = [];
        const trafficUpPoints: TrafficMetricSeries["points"] = [];
        const trafficDownPoints: TrafficMetricSeries["points"] = [];

        // 1. 速率采样序列（用于峰值计算和曲线图，优先采用 Hub 1.3.1 记录的瞬时最高峰值）
        for (const p of todayPoints) {
          const isoTime = new Date(p.ts * 1000).toISOString();
          const peakTx = typeof p.net_tx_max === "number" && Number.isFinite(p.net_tx_max)
            ? p.net_tx_max
            : p.net_tx;
          const peakRx = typeof p.net_rx_max === "number" && Number.isFinite(p.net_rx_max)
            ? p.net_rx_max
            : p.net_rx;

          rateUpPoints.push({
            time: isoTime,
            value: Math.max(0, peakTx),
            count: 1,
          });
          rateDownPoints.push({
            time: isoTime,
            value: Math.max(0, peakRx),
            count: 1,
          });
        }

        // 把实时的当前流速也计入采样，确保测速时的高峰第一时间被计入峰值
        if (rawNode?.metrics) {
          const nowIso = new Date().toISOString();
          const liveTx = Math.max(0, rawNode.metrics.net_tx);
          const liveRx = Math.max(0, rawNode.metrics.net_rx);
          if (liveTx > 0 || liveRx > 0) {
            rateUpPoints.push({
              time: nowIso,
              value: liveTx,
              count: 1,
            });
            rateDownPoints.push({
              time: nowIso,
              value: liveRx,
              count: 1,
            });
          }
        }

        // 2. 流量累计计算：
        // 优先使用实际时序数据进行梯形数值积分，以获得精准的每小时分桶分布；
        // 当节点具备服务端原生 day_tx/day_rx 时，大字总额直接使用原生权威值，
        // 时序序列始终基于 todayPoints 积分，保证 7 阶微图呈现真实历史起伏，绝不伪造成单点全天挤压。
        if (todayPoints.length > 0) {
          for (let i = 0; i < todayPoints.length; i++) {
            const curr = todayPoints[i];
            let dtSeconds = 60;
            if (i > 0) {
              const prev = todayPoints[i - 1];
              dtSeconds = Math.max(1, Math.min(curr.ts - prev.ts, 600));
            } else if (i < todayPoints.length - 1) {
              const next = todayPoints[i + 1];
              dtSeconds = Math.max(1, Math.min(next.ts - curr.ts, 600));
            }

            const upBytes = Math.round(Math.max(0, curr.net_tx) * dtSeconds);
            const downBytes = Math.round(Math.max(0, curr.net_rx) * dtSeconds);
            const isoTime = new Date(curr.ts * 1000).toISOString();

            trafficUpPoints.push({
              time: isoTime,
              value: upBytes,
              count: 1,
            });
            trafficDownPoints.push({
              time: isoTime,
              value: downBytes,
              count: 1,
            });
          }
        } else if (rawNode != null && (typeof rawNode.day_tx === "number" || typeof rawNode.day_rx === "number")) {
          // 仅在完全没有历史采样点时，才回退以当前时间戳承载一次性总量
          const nowIso = new Date(rangeEndMs).toISOString();
          trafficUpPoints.push({
            time: nowIso,
            value: Math.max(0, rawNode.day_tx ?? 0),
            count: 1,
          });
          trafficDownPoints.push({
            time: nowIso,
            value: Math.max(0, rawNode.day_rx ?? 0),
            count: 1,
          });
        }

        series.push({
          metricKey: "traffic.up",
          client: uuid,
          intervalSeconds: 60,
          points: trafficUpPoints,
        });
        series.push({
          metricKey: "traffic.down",
          client: uuid,
          intervalSeconds: 60,
          points: trafficDownPoints,
        });
        series.push({
          metricKey: "net.out.rate",
          client: uuid,
          intervalSeconds: 60,
          points: rateUpPoints,
        });
        series.push({
          metricKey: "net.in.rate",
          client: uuid,
          intervalSeconds: 60,
          points: rateDownPoints,
        });
      } catch {
        // 节点异常防御
      }
    }),
  );

  return {
    series,
    rangeStartMs,
    rangeEndMs,
    intervalSeconds: 60,
  };
}

/** 保存主题设置（持久化至服务端官方配置接口 PUT /api/themes/{short}/config 与本地缓存） */
export async function saveThemeSettings(
  themeOrSettings: string | (ThemeSettings & Record<string, unknown>) | Record<string, unknown>,
  maybeSettings?: (ThemeSettings & Record<string, unknown>) | Record<string, unknown>,
): Promise<void> {
  const settings = (
    typeof themeOrSettings === "string" ? maybeSettings : themeOrSettings
  ) as Record<string, unknown> | undefined;

  if (!settings) return;

  // 1. 同步保存至本地存储，保证本地离线或断网时的高容错与即时反馈
  saveLocalThemeSettings(settings);

  if (typeof window === "undefined" || typeof fetch === "undefined") {
    return;
  }

  // 2. 官方标准持久化存储：PUT /api/themes/{short}/config
  const url = `/api/themes/${THEME_SHORT}/config`;
  let original: Record<string, unknown> = {};

  try {
    const read = await fetch(url);
    if (read.ok) {
      const contentType = read.headers.get("content-type") ?? "";
      if (contentType.includes("application/json") || !contentType.includes("text/html")) {
        const text = await read.text();
        if (text.trim().startsWith("{")) {
          original = JSON.parse(text);
        }
      }
    }
  } catch {}

  const next: Record<string, unknown> = { ...original };
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }

  try {
    const res = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(next),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(errText || `保存主题配置至服务端失败 (HTTP ${res.status})`);
    }

    serverThemeSettingsCache = next;
  } catch (err) {
    // 若服务端不支持 PUT（例如旧版 Hub 404），已有本地存储兜底，向控制台记录调试信息
    console.warn("保存到服务端主题配置接口未成功，已使用本地存储兜底:", err);
  }
}

/** 获取管理客户端列表（兼容 ThemeManage 页面） */
export async function getAdminClients(_options?: RequestOptions): Promise<AdminClient[]> {
  const nodes = await getNodes(_options);
  return nodes.map((n) => ({
    uuid: n.uuid,
    name: n.name,
    group: n.group,
    region: n.region,
    weight: n.weight,
  }));
}

/** 获取管理探测任务列表（对接 Monitor /api/ping-tasks 及 /api/nodes/{id}/metrics fallback） */
export async function getAdminPingTasks(_options?: RequestOptions): Promise<PingTask[]> {
  // 1. 优先尝试管理员接口 GET /api/ping-tasks
  try {
    const res = await apiFetch<{ tasks?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>(
      "/api/ping-tasks",
      _options,
    );
    const rawList = Array.isArray(res) ? res : res?.tasks;
    if (Array.isArray(rawList) && rawList.length > 0) {
      return rawList
        .map((t, idx) => {
          // Monitor 探针后台支持拖拽排序（通过 sort / weight / display_index 等字段或原始返回顺序）
          const rawWeight = typeof t.weight === "number"
            ? t.weight
            : typeof t.sort === "number"
              ? t.sort
              : typeof t.order === "number"
                ? t.order
                : undefined;
          return {
            id: Number(t.id),
            name: typeof t.name === "string" && t.name ? t.name : `线路 #${t.id}`,
            interval: typeof t.interval === "number" ? t.interval : 60,
            loss: 0,
            clients: Array.isArray(t.nodes)
              ? t.nodes.map(String)
              : Array.isArray(t.clients)
                ? t.clients.map(String)
                : [],
            type: typeof t.type === "string" ? t.type : "icmp",
            target: typeof t.target === "string" ? t.target : "",
            // 若后台未定义特定 weight，则默认继承后台列表本身的实际排列索引 (idx)，完整保留后台拖拽后的顺序！
            weight: rawWeight ?? idx,
          };
        })
        .filter((t) => Number.isFinite(t.id) && t.id > 0);
    }
  } catch (_err) {
    // 若非管理员会话或接口报错，继续尝试节点探测指标汇总回退
  }

  // 2. 回退机制：从节点列表中提取 metrics?series=ping 汇总 probes
  try {
    const nodes = await getNodes(_options);
    if (nodes.length > 0) {
      const probeMap = new Map<number, { id: number; name: string; clients: Set<string> }>();
      const sampleNodes = nodes.slice(0, 15);
      await Promise.all(
        sampleNodes.map(async (node) => {
          try {
            const data = await apiFetch<MonitorMetricsHistoryResponse>(
              `/api/nodes/${encodeURIComponent(node.uuid)}/metrics?hours=1&points=30&series=ping`,
              _options,
            );
            if (data?.probes) {
              for (const [idStr, name] of Object.entries(data.probes)) {
                const id = Number(idStr);
                if (!Number.isFinite(id) || id <= 0) continue;
                if (!probeMap.has(id)) {
                  probeMap.set(id, {
                    id,
                    name: name || `线路 #${id}`,
                    clients: new Set(),
                  });
                }
                probeMap.get(id)!.clients.add(node.uuid);
              }
            }
          } catch {
            // 忽略单个节点拉取失败
          }
        }),
      );

      if (probeMap.size > 0) {
        return Array.from(probeMap.values())
          .map((item) => ({
            id: item.id,
            name: item.name,
            interval: 60,
            loss: 0,
            clients: Array.from(item.clients),
            type: "icmp",
            target: "",
            weight: 0,
          }))
          .sort((a, b) => a.id - b.id);
      }
    }
  } catch {
    // 忽略错误
  }

  return [];
}

