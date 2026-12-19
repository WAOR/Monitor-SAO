import { describe, expect, it } from "vitest";
import {
  computeTrafficUsed,
  resolveMonthlyTrafficCycleDisplay,
  resolveTrafficUsage,
  trafficTypeLabel,
} from "@/utils/traffic";

describe("computeTrafficUsed", () => {
  it("reduces up/down per type", () => {
    expect(computeTrafficUsed("sum", 30, 70)).toBe(100);
    expect(computeTrafficUsed("up", 30, 70)).toBe(30);
    expect(computeTrafficUsed("down", 30, 70)).toBe(70);
    expect(computeTrafficUsed("max", 30, 70)).toBe(70);
    expect(computeTrafficUsed("min", 30, 70)).toBe(30);
  });

  it("defaults to max for empty/unknown (backend gorm default)", () => {
    expect(computeTrafficUsed("", 30, 70)).toBe(70);
    expect(computeTrafficUsed(undefined, 80, 20)).toBe(80);
    expect(computeTrafficUsed(null, 80, 20)).toBe(80);
    expect(computeTrafficUsed("weird", 80, 20)).toBe(80);
  });

  it("is case- and whitespace-insensitive", () => {
    expect(computeTrafficUsed(" SUM ", 30, 70)).toBe(100);
    expect(computeTrafficUsed("Up", 30, 70)).toBe(30);
  });

  it("guards NaN/negative inputs to 0", () => {
    expect(computeTrafficUsed("sum", Number.NaN, 70)).toBe(70);
    expect(computeTrafficUsed("sum", -5, 70)).toBe(70);
    expect(computeTrafficUsed("min", -5, 70)).toBe(0);
  });

  it("honors explicitUsed when provided", () => {
    expect(computeTrafficUsed("sum", 30, 70, 85)).toBe(85);
    expect(computeTrafficUsed("max", 30, 70, 0)).toBe(0);
    expect(computeTrafficUsed("max", 30, 70, null)).toBe(70);
    expect(computeTrafficUsed("max", 30, 70, undefined)).toBe(70);
  });
});

describe("resolveTrafficUsage", () => {
  it("derives used/remaining/fraction from a limit", () => {
    const usage = resolveTrafficUsage("sum", 30, 70, 200);
    expect(usage.used).toBe(100);
    expect(usage.limit).toBe(200);
    expect(usage.unlimited).toBe(false);
    expect(usage.remaining).toBe(100);
    expect(usage.fraction).toBe(0.5);
  });

  it("reduces by type before measuring against the limit", () => {
    expect(resolveTrafficUsage("max", 30, 70, 200).used).toBe(70);
    expect(resolveTrafficUsage("up", 30, 70, 200).used).toBe(30);
  });

  it("treats limit <= 0 as unlimited", () => {
    const usage = resolveTrafficUsage("sum", 30, 70, 0);
    expect(usage.unlimited).toBe(true);
    expect(usage.remaining).toBe(0);
    expect(usage.fraction).toBe(0);
  });

  it("clamps fraction and remaining when over the limit", () => {
    const usage = resolveTrafficUsage("sum", 150, 100, 200);
    expect(usage.used).toBe(250);
    expect(usage.fraction).toBe(1);
    expect(usage.remaining).toBe(0);
  });
});

describe("trafficTypeLabel", () => {
  it("labels each known type", () => {
    expect(trafficTypeLabel("up")).toBe("仅上行");
    expect(trafficTypeLabel("down")).toBe("仅下行");
    expect(trafficTypeLabel("sum")).toBe("上行+下行");
    expect(trafficTypeLabel("min")).toBe("上下取小");
    expect(trafficTypeLabel("max")).toBe("上下取大");
  });

  it("falls back to max label for empty/unknown", () => {
    expect(trafficTypeLabel("")).toBe("上下取大");
    expect(trafficTypeLabel(undefined)).toBe("上下取大");
  });
});

describe("resolveMonthlyTrafficCycleDisplay", () => {
  it("returns null when trafficLimit <= 0 or neither resetDay nor monthStart is provided", () => {
    expect(resolveMonthlyTrafficCycleDisplay(1, 0, "2026-12-01")).toBeNull();
    expect(resolveMonthlyTrafficCycleDisplay(0, 1024)).toBeNull();
    expect(resolveMonthlyTrafficCycleDisplay(undefined, 1024)).toBeNull();
  });

  it("formats static monthly reset day and appends month_start in hover summary", () => {
    const display = resolveMonthlyTrafficCycleDisplay(1, 1024, "2026-12-01");
    expect(display).toEqual({
      resetDay: 1,
      compactText: "每月1日重置",
      inlineLabel: "每月1日重置",
      summary: "按月统计 · 每月1日重置 · 12/01 起累计",
    });
  });

  it("falls back to readable start date label when only monthStart is set", () => {
    const display = resolveMonthlyTrafficCycleDisplay(undefined, 1024, "2026-12-05");
    expect(display).toEqual({
      resetDay: null,
      compactText: null,
      inlineLabel: "12/05 起累计",
      summary: "12/05 起累计",
    });
  });
});
