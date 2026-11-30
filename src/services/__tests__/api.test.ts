import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearNodeMetricsHistoryCache,
  clearNodePingMetricsCache,
  clearServerThemeSettingsCache,
  extractUsernameFromStorage,
  fetchNodeMetricsHistoryShared,
  fetchServerThemeConfig,
  getLoadRecords,
  getMe,
  getNodes,
  getPingOverview,
  getPingRecords,
  getPublic,
  resolveAuthUsername,
  saveAdminUsername,
  saveThemeSettings,
  THEME_SHORT,
} from "@/services/api";
import { getLocalThemeSettings, saveLocalThemeSettings } from "@/services/themeSettingsStore";

const storageMap = new Map<string, string>();
const localStorageMock = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k),
  clear: () => storageMap.clear(),
};
Object.defineProperty(global, "window", {
  value: { localStorage: localStorageMock },
  writable: true,
});
Object.defineProperty(global, "localStorage", {
  value: localStorageMock,
  writable: true,
});

describe("Monitor API Service", () => {
  beforeEach(() => {
    localStorageMock.clear();
    clearServerThemeSettingsCache();
    clearNodePingMetricsCache();
    clearNodeMetricsHistoryCache();
    vi.restoreAllMocks();
  });

  describe("Admin Nickname Storage", () => {
    it("returns empty when no custom nickname set", () => {
      expect(extractUsernameFromStorage()).toBe("");
      expect(resolveAuthUsername(true)).toBe("Admin");
      expect(resolveAuthUsername(false)).toBe("");
    });

    it("saves and resolves custom admin nickname", () => {
      saveAdminUsername("jerry");
      expect(extractUsernameFromStorage()).toBe("jerry");
      expect(resolveAuthUsername(true)).toBe("jerry");
    });

    it("clears nickname when empty string provided", () => {
      saveAdminUsername("jerry");
      saveAdminUsername("");
      expect(extractUsernameFromStorage()).toBe("");
      expect(resolveAuthUsername(true)).toBe("Admin");
    });
  });

  describe("getMe and getPublic", () => {
    it("fetches /api/me and correctly maps auth and site name", async () => {
      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes(`/api/themes/${THEME_SHORT}/config`)) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({ defaultAppearance: "dark", adminNickname: "Kirito" }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({
            authed: true,
            github: false,
            site_name: "SAO Monitor",
            public_page: true,
          }),
        };
      });

      saveAdminUsername("Kirito");
      const me = await getMe();
      expect(me.logged_in).toBe(true);
      expect(me.username).toBe("Kirito");

      const pub = await getPublic();
      expect(pub.sitename).toBe("SAO Monitor");
      expect(pub.private_site).toBe(false);
      expect(pub.theme_settings.defaultAppearance).toBe("dark");

      const serverConfig = await fetchServerThemeConfig();
      expect(serverConfig.adminNickname).toBe("Kirito");
    });

    it("persists theme settings via PUT /api/themes/sao/config", async () => {
      let putBody: string | null = null;
      global.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes(`/api/themes/${THEME_SHORT}/config`)) {
          if (init?.method === "PUT") {
            putBody = String(init.body);
            return {
              ok: true,
              status: 200,
              text: async () => "OK",
            };
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            text: async () => JSON.stringify({ adminNickname: "Old Nick" }),
          };
        }
        return { ok: false, status: 404 };
      });

      await saveThemeSettings({ adminNickname: "New Nick", desktopNodeViewMode: "compact" });
      expect(putBody).not.toBeNull();
      const parsed = JSON.parse(putBody!);
      expect(parsed.adminNickname).toBe("New Nick");
      expect(parsed.desktopNodeViewMode).toBe("compact");
    });

    it("clears stale local settings when field is cleared or omitted on server", async () => {
      saveLocalThemeSettings({ adminNickname: "Old Stale Nick", defaultAppearance: "dark" });
      expect(getLocalThemeSettings().adminNickname).toBe("Old Stale Nick");

      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url === "/api/me") {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({ site_name: "SAO Monitor", public_page: true }),
          };
        }
        if (url.includes(`/api/themes/${THEME_SHORT}/config`)) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            // adminNickname is omitted or empty on server
            json: async () => ({ defaultAppearance: "dark" }),
          };
        }
        return { ok: false, status: 404 };
      });

      const pub = await getPublic();
      // Server is authoritative: adminNickname must be empty string
      expect(pub.theme_settings.adminNickname).toBe("");
      // Local storage must also be pruned to prevent zombie setting
      expect(getLocalThemeSettings().adminNickname).toBeUndefined();
    });
  });

  describe("getNodes", () => {
    it("fetches and transforms nodes", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          nodes: [
            {
              id: 1,
              name: "Node 1",
              country: "US",
              online: true,
              public_remark: "公开备注说明",
              expires_in: 30,
              metrics: {
                uptime: 12345,
                cpu: 15.5,
                load: [0.1, 0.2, 0.3],
                mem_total: 1000,
                mem_used: 500,
                swap_total: 0,
                swap_used: 0,
                disk_total: 2000,
                disk_used: 1000,
                net_rx: 100,
                net_tx: 200,
                total_rx: 300,
                total_tx: 400,
                tcp: 10,
                udp: 5,
                procs: 120,
              },
            },
          ],
        }),
      });

      const nodes = await getNodes();
      expect(nodes.length).toBe(1);
      expect(nodes[0].uuid).toBe("1");
      expect(nodes[0].name).toBe("Node 1");
      expect(nodes[0].region).toBe("US");
      expect(nodes[0].public_remark).toBe("公开备注说明");
      expect(nodes[0].expires_in).toBe(30);
    });
  });

  describe("getLoadRecords & getPingRecords", () => {
    it("fetches load metrics history and supports 1.3.2 cpu_max, minutes, step and wide retention hours", async () => {
      let requestedUrl = "";
      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        requestedUrl = url;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            step: 3600,
            metrics: [
              {
                ts: 1700000000,
                cpu: 25.5,
                cpu_max: 88.0,
                minutes: 60,
                mem_used: 512,
                disk_used: 1024,
                net_rx: 50,
                net_tx: 60,
                net_rx_max: 500,
                net_tx_max: 600,
              },
            ],
          }),
        };
      });

      // 验证 1.3.2 支持 720 小时（30天）及更长范围，不被截断在 168 小时
      const res = await getLoadRecords("1", 720);
      expect(requestedUrl).toContain("hours=720");
      expect(res.count).toBe(1);
      expect(res.records[0].cpu).toBe(25.5);
      expect(res.records[0].cpu_max).toBe(88.0);
      expect(res.records[0].net_in_max).toBe(500);
      expect(res.records[0].net_out_max).toBe(600);
      expect(res.records[0].minutes).toBe(60);
      expect(res.records[0].step).toBe(3600);
      expect(res.records[0].time).toBe(1700000000 * 1000);
      expect(res.hasConnectionHistory).toBe(false);
      expect(res.hasProcessHistory).toBe(false);
    });

    it("detects and maps connection and process history when provided by backend", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          step: 60,
          metrics: [
            {
              ts: 1700000000,
              cpu: 10,
              mem_used: 512,
              disk_used: 1024,
              net_rx: 50,
              net_tx: 60,
              tcp: 25,
              udp: 5,
              procs: 90,
              swap_used: 64,
            },
          ],
        }),
      });

      const res = await getLoadRecords("1", 1);
      expect(res.count).toBe(1);
      expect(res.hasConnectionHistory).toBe(true);
      expect(res.hasProcessHistory).toBe(true);
      expect(res.records[0].connections).toBe(25);
      expect(res.records[0].connections_udp).toBe(5);
      expect(res.records[0].process).toBe(90);
      expect(res.records[0].swap).toBe(64);
    });

    it("fetches ping metrics history and probes", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          step: 300,
          ping: [
            {
              task_id: 101,
              ts: 1700000000,
              latency: 45,
              loss: 0,
            },
          ],
          probes: {
            "101": "Tokyo Probe",
          },
          loss: {
            "101": 0.5,
          },
        }),
      });

      const res = await getPingRecords("1", 24);
      expect(res.count).toBe(1);
      expect(res.intervalSeconds).toBe(300);
      expect(res.records[0].value).toBe(45);
      expect(res.tasks.length).toBe(1);
      expect(res.tasks[0].id).toBe(101);
      expect(res.tasks[0].name).toBe("Tokyo Probe");
      expect(res.tasks[0].interval).toBe(300);
    });

    it("maps null latency or 100% loss to timeout (-1) instead of 0ms and propagates step in overview", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          step: 300,
          ping: [
            { task_id: 1, ts: 1700000000, latency: 178, loss: 0 },
            { task_id: 1, ts: 1700000300, latency: null, loss: 100 },
            { task_id: 1, ts: 1700000600, latency: null },
            { task_id: 1, ts: 1700000900, latency: 0, loss: 100 },
            { task_id: 1, ts: 1700001200, latency: 0, loss: 0 },
          ],
          probes: { "1": "西南移动" },
          loss: { "1": 60 },
        }),
      });

      const detail = await getPingRecords("1", 1);
      expect(detail.records.map((r) => [r.value, r.loss])).toEqual([
        [178, 0],
        [-1, 100],
        [-1, 100],
        [-1, 100],
        [0, 0],
      ]);

      const overview = await getPingOverview(1, undefined, { entityIds: ["1"] });
      expect(overview.intervalSeconds).toBe(300);
      expect(overview.tasks[0]?.interval).toBe(300);
      expect(overview.records.map((r) => [r.value, r.loss])).toEqual([
        [178, 0],
        [-1, 100],
        [-1, 100],
        [-1, 100],
        [0, 0],
      ]);
    });
  });

  describe("getAdminPingTasks", () => {
    it("fetches ping tasks from Monitor /api/ping-tasks", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          tasks: [
            { id: 1, name: "电信 5G", target: "1.1.1.1:443", interval: 60, nodes: [1, 2] },
            { id: 2, name: "联通 4G", target: "8.8.8.8:443", interval: 30, nodes: [2] },
          ],
        }),
      });

      const { getAdminPingTasks } = await import("@/services/api");
      const tasks = await getAdminPingTasks();
      expect(tasks.length).toBe(2);
      expect(tasks[0].id).toBe(1);
      expect(tasks[0].name).toBe("电信 5G");
      expect(tasks[0].clients).toEqual(["1", "2"]);
      expect(tasks[1].id).toBe(2);
      expect(tasks[1].name).toBe("联通 4G");
    });

    it("falls back to extracting probes when /api/ping-tasks fails", async () => {
      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/api/ping-tasks")) {
          return { ok: false, status: 403, statusText: "Forbidden", text: async () => "" };
        }
        if (url.includes("/api/nodes/1/metrics")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ping: [],
              probes: { "1": "上海移动", "2": "广州电信" },
            }),
          };
        }
        if (url.includes("/api/nodes")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              nodes: [{ id: 1, name: "Node 1", online: true, metrics: null }],
            }),
          };
        }
        return { ok: false, status: 404 };
      });

      const { getAdminPingTasks } = await import("@/services/api");
      const tasks = await getAdminPingTasks();
      expect(tasks.length).toBe(2);
      expect(tasks[0].id).toBe(1);
      expect(tasks[0].name).toBe("上海移动");
      expect(tasks[1].id).toBe(2);
      expect(tasks[1].name).toBe("广州电信");
    });
  });

  describe("getTodayTrafficMetrics", () => {
    it("calculates traffic using trapezoidal integration from metrics history", async () => {
      const nowMs = 1700003600 * 1000;
      const startMs = 1700000000 * 1000;
      const endMs = nowMs;

      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/api/nodes/1/metrics")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              metrics: [
                { ts: 1700000000, cpu: 10, mem_used: 100, disk_used: 100, net_rx: 1000, net_tx: 2000 },
                { ts: 1700000060, cpu: 12, mem_used: 100, disk_used: 100, net_rx: 3000, net_tx: 4000 },
              ],
            }),
          };
        }
        return { ok: false, status: 404 };
      });

      const { getTodayTrafficMetrics } = await import("@/services/api");
      const res = await getTodayTrafficMetrics(["1"], startMs, endMs);

      expect(res.series.length).toBe(4);
      const upSeries = res.series.find((s) => s.metricKey === "traffic.up");
      const downSeries = res.series.find((s) => s.metricKey === "traffic.down");
      const rateUpSeries = res.series.find((s) => s.metricKey === "net.out.rate");

      expect(upSeries).toBeDefined();
      expect(downSeries).toBeDefined();
      expect(rateUpSeries).toBeDefined();

      // points 数目验证
      expect(upSeries!.points.length).toBe(2);
      // 第一个点 60s 估算 2000 * 60 = 120000
      // 第二个点 dt=60s 4000 * 60 = 240000
      const totalUp = upSeries!.points.reduce((sum, p) => sum + (p.value ?? 0), 0);
      expect(totalUp).toBeGreaterThan(0);

      // 速率峰值点验证
      expect(rateUpSeries!.points.map((p) => p.value)).toEqual([2000, 4000]);
    });

    it("prefers Hub 1.3.1 net_tx_max and net_rx_max over mean net_tx/net_rx for peak rates", async () => {
      const nowMs = 1700003600 * 1000;
      const startMs = 1700000000 * 1000;
      const endMs = nowMs;

      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/api/nodes/1/metrics")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              metrics: [
                {
                  ts: 1700000000,
                  cpu: 10,
                  mem_used: 100,
                  disk_used: 100,
                  net_rx: 1000,
                  net_tx: 2000,
                  net_rx_max: 50000, // 瞬时测速峰值 50KB/s
                  net_tx_max: 80000, // 瞬时测速峰值 80KB/s
                },
              ],
            }),
          };
        }
        return { ok: false, status: 404 };
      });

      const { getTodayTrafficMetrics } = await import("@/services/api");
      const res = await getTodayTrafficMetrics(["1"], startMs, endMs);

      const rateUpSeries = res.series.find((s) => s.metricKey === "net.out.rate");
      const rateDownSeries = res.series.find((s) => s.metricKey === "net.in.rate");
      const upSeries = res.series.find((s) => s.metricKey === "traffic.up");

      // 峰值速率优先捕获瞬时最高峰值（80000 / 50000）
      expect(rateUpSeries!.points[0].value).toBe(80000);
      expect(rateDownSeries!.points[0].value).toBe(50000);

      // 但流量积分依然按平均值 2000 * 60 = 120000 计算，不虚标累计流量
      expect(upSeries!.points[0].value).toBe(120000);
    });

    it("displays hub Chinese plaintext errors and sanitizes proxy/CDN HTML errors", async () => {
      // 1. Hub 官方返回 text/plain
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        headers: new Headers({ "content-type": "text/plain; charset=utf-8" }),
        text: async () => "需要登录后查看",
      });

      await expect(getNodes()).rejects.toThrow("需要登录后查看");

      // 2. 反代或 CDN 返回 HTML (如 502 Bad Gateway)
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        headers: new Headers({ "content-type": "text/html" }),
        text: async () => "<html><body>502 Bad Gateway Cloudflare</body></html>",
      });

      await expect(getNodes()).rejects.toThrow("服务暂时无法访问（HTTP 502），稍后再试");
    });
  });

  describe("Metrics Concurrency, 503 Retry & Stale Cache Fallback", () => {
    it("caps concurrent /metrics requests at 3 across many nodes in getPingOverview", async () => {
      const nodeIds = Array.from({ length: 10 }, (_, idx) => `node-${idx + 1}`);
      let inFlight = 0;
      let maxInFlight = 0;

      global.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

        if (url.includes("/api/nodes") && !url.includes("/metrics")) {
          return {
            ok: true,
            status: 200,
            json: async () =>
              nodeIds.map((id) => ({ id, uuid: id, name: `Node-${id}`, status: "online" })),
          };
        }

        const match = url.match(/\/api\/nodes\/([^/?]+)\/metrics/);
        if (match) {
          const nodeId = decodeURIComponent(match[1]);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await new Promise((resolve) => setTimeout(resolve, 15));
            const index = Number(nodeId.replace("node-", "")) || 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                metrics: [],
                ping: [{ task_id: 1, ts: 1700000000, latency: 20 + index }],
                probes: { "1": "Probe-East" },
                loss: { "1": 0 },
              }),
            };
          } finally {
            inFlight -= 1;
          }
        }

        return { ok: false, status: 404 };
      });

      const res = await getPingOverview(1, undefined, { entityIds: nodeIds });

      expect(maxInFlight).toBeGreaterThan(0);
      expect(maxInFlight).toBeLessThanOrEqual(3);
      expect(res.tasks).toHaveLength(1);
      expect(new Set(res.records.map((r) => r.client)).size).toBe(10);
    });

    it("retries HTTP 503 responses with backoff and recovers all node ping records", async () => {
      const nodeIds = ["node-1", "node-2", "node-3", "node-4"];
      const attempts = new Map<string, number>();

      global.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

        if (url.includes("/api/nodes") && !url.includes("/metrics")) {
          return {
            ok: true,
            status: 200,
            json: async () =>
              nodeIds.map((id) => ({ id, uuid: id, name: `Node-${id}`, status: "online" })),
          };
        }

        const match = url.match(/\/api\/nodes\/([^/?]+)\/metrics/);
        if (match) {
          const nodeId = decodeURIComponent(match[1]);
          const attempt = (attempts.get(nodeId) ?? 0) + 1;
          attempts.set(nodeId, attempt);

          if ((nodeId === "node-1" || nodeId === "node-2") && attempt <= 2) {
            return {
              ok: false,
              status: 503,
              headers: new Headers({ "content-type": "text/plain; charset=utf-8" }),
              text: async () => "查询历史的请求太多，稍后再试",
            };
          }

          return {
            ok: true,
            status: 200,
            json: async () => ({
              metrics: [],
              ping: [{ task_id: 1, ts: 1700000060, latency: 42 }],
              probes: { "1": "Probe-West" },
              loss: { "1": 0 },
            }),
          };
        }

        return { ok: false, status: 404 };
      });

      const res = await getPingOverview(1, undefined, { entityIds: nodeIds });

      expect(attempts.get("node-1")).toBe(3);
      expect(attempts.get("node-2")).toBe(3);
      expect(res.tasks).toHaveLength(1);
      expect(new Set(res.records.map((r) => r.client)).size).toBe(4);
    });

    it("falls back to stale ping and metrics history cache when refresh fails after TTL expiry", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(1700000000 * 1000));
        let failRefresh = false;

        global.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

          if (url.includes("/api/nodes") && !url.includes("/metrics")) {
            return {
              ok: true,
              status: 200,
              json: async () => [
                { id: "node-1", uuid: "node-1", name: "Node-1", status: "online" },
                { id: "node-2", uuid: "node-2", name: "Node-2", status: "online" },
              ],
            };
          }

          const match = url.match(/\/api\/nodes\/([^/?]+)\/metrics/);
          if (match) {
            const nodeId = decodeURIComponent(match[1]);

            if (nodeId === "node-history-1") {
              if (failRefresh) {
                return {
                  ok: false,
                  status: 502,
                  headers: new Headers({ "content-type": "text/html" }),
                  text: async () => "502",
                };
              }
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  metrics: [{ ts: 1700000000, cpu: 25 }],
                  ping: [],
                  probes: {},
                }),
              };
            }

            if (failRefresh && nodeId === "node-2") {
              return {
                ok: false,
                status: 502,
                headers: new Headers({ "content-type": "text/html" }),
                text: async () => "502",
              };
            }

            return {
              ok: true,
              status: 200,
              json: async () => ({
                metrics: [],
                ping: [{ task_id: 1, ts: 1700000000, latency: nodeId === "node-1" ? 30 : 45 }],
                probes: { "1": "Probe-North" },
                loss: { "1": 0 },
              }),
            };
          }

          return { ok: false, status: 404 };
        });

        const firstOverview = await getPingOverview(1, undefined, {
          entityIds: ["node-1", "node-2"],
        });
        expect(new Set(firstOverview.records.map((r) => r.client)).size).toBe(2);

        const firstHistory = await fetchNodeMetricsHistoryShared("node-history-1", 1);
        expect(firstHistory.metrics).toHaveLength(1);
        expect(firstHistory.metrics[0].cpu).toBe(25);

        // 超过 10s Ping 缓存和 30s 历史指标缓存 TTL，使两类缓存同时过期
        failRefresh = true;
        vi.advanceTimersByTime(31_000);

        const secondOverview = await getPingOverview(1, undefined, {
          entityIds: ["node-1", "node-2"],
        });
        expect(secondOverview.tasks).toHaveLength(1);
        expect(secondOverview.tasks[0].name).toBe("Probe-North");
        expect(new Set(secondOverview.records.map((r) => r.client)).size).toBe(2);
        const node2Record = secondOverview.records.find((r) => r.client === "node-2");
        expect(node2Record?.value).toBe(45);

        const fallbackHistory = await fetchNodeMetricsHistoryShared("node-history-1", 1);
        expect(fallbackHistory.metrics).toHaveLength(1);
        expect(fallbackHistory.metrics[0].cpu).toBe(25);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

