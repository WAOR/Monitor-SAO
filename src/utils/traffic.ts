export interface TrafficCycleDisplay {
  resetDay: number | null;
  /** 卡片行内紧凑提示，如 "每月1日重置"（静态重置日，不做跨时区猜测倒计时） */
  compactText: string | null;
  /** 详情页配额同行右侧极简周期文案，如 "每月1日重置" 或 "12/01 起累计" */
  inlineLabel: string | null;
  /** 悬停提示文案，如 "按月统计 · 每月1日重置 · 12/01 起累计" */
  summary: string | null;
}

// 与后端 computeUsedByType 保持一致，空或未知类型按 max 处理。
export interface TrafficDisplay {
  fraction: number;
  color: string;
  remainingLabel: string;
  detail: string;
  typeLabel: string;
  cycle?: TrafficCycleDisplay | null;
}

function formatMonthStartLabel(monthStart: string | null | undefined): string | null {
  if (!monthStart) return null;
  const trimmed = monthStart.trim();
  if (!trimmed) return null;
  const dateOnly = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (dateOnly) {
    const month = dateOnly[2]!.padStart(2, "0");
    const day = dateOnly[3]!.padStart(2, "0");
    return `${month}/${day} 起累计`;
  }
  return null;
}

/**
 * 基于 Monitor 公开接口下发的 `traffic_reset_day`（1–31）与 `month_start` 生成静态重置日文案。
 * 公开接口不含商家时区与具体重置时刻，因此只展示精确的静态重置日，不做跨时区猜测倒计时；
 * 不限流量（`trafficLimit <= 0`）时返回 null，避免无意义展示。
 */
export function resolveMonthlyTrafficCycleDisplay(
  resetDay: number | null | undefined,
  trafficLimit: number | null | undefined,
  monthStart?: string | null,
): TrafficCycleDisplay | null {
  if (!(typeof trafficLimit === "number" && Number.isFinite(trafficLimit) && trafficLimit > 0)) {
    return null;
  }
  const startLabel = formatMonthStartLabel(monthStart);
  const validDay =
    typeof resetDay === "number" && Number.isFinite(resetDay)
      ? Math.trunc(resetDay)
      : 0;

  if (validDay < 1 || validDay > 31) {
    if (!startLabel) return null;
    return {
      resetDay: null,
      compactText: null,
      inlineLabel: startLabel,
      summary: startLabel,
    };
  }

  const label = `每月${validDay}日重置`;
  const summary = startLabel
    ? `按月统计 · ${label} · ${startLabel}`
    : `按月统计 · ${label}`;

  return {
    resetDay: validDay,
    compactText: label,
    inlineLabel: label,
    summary,
  };
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 按节点的 `traffic_limit_type` 从累计上/下行总量算出已用流量。默认(空/未知)为 "max",与后端一致。
 */
export function computeTrafficUsed(
  type: string | null | undefined,
  up: number,
  down: number,
  explicitUsed?: number | null,
): number {
  if (typeof explicitUsed === "number" && Number.isFinite(explicitUsed) && explicitUsed >= 0) {
    return explicitUsed;
  }
  const safeUp = nonNegative(up);
  const safeDown = nonNegative(down);
  switch ((type ?? "").trim().toLowerCase()) {
    case "up":
      return safeUp;
    case "down":
      return safeDown;
    case "sum":
      return safeUp + safeDown;
    case "min":
      return Math.min(safeUp, safeDown);
    case "max":
    default:
      return Math.max(safeUp, safeDown);
  }
}

interface TrafficUsage {
  used: number;
  limit: number;
  unlimited: boolean;
  remaining: number;
  fraction: number;
}

// 首页卡片与实例详情共用同一归约口径。
export function resolveTrafficUsage(
  type: string | null | undefined,
  up: number,
  down: number,
  limit: number,
  explicitUsed?: number | null,
): TrafficUsage {
  const used = computeTrafficUsed(type, up, down, explicitUsed);
  const unlimited = !(limit > 0);
  const remaining = unlimited ? 0 : Math.max(0, limit - used);
  const fraction = unlimited ? 0 : Math.max(0, Math.min(1, used / limit));
  return { used, limit, unlimited, remaining, fraction };
}

export function trafficTypeLabel(type: string | null | undefined): string {
  switch ((type ?? "").trim().toLowerCase()) {
    case "up":
      return "仅上行";
    case "down":
      return "仅下行";
    case "sum":
      return "上行+下行";
    case "min":
      return "上下取小";
    case "max":
    default:
      return "上下取大";
  }
}
