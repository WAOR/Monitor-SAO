import { describe, expect, it } from "vitest";
import {
  normalizeThemeSettings,
  readStoredDarkBrandColor,
  persistDarkBrandColor,
  THEME_CONFIG_KEYS,
} from "@/utils/themeSettings";
import themeManifest from "../../../theme.json";

describe("normalizeThemeSettings", () => {
  it("keeps mini and falls unknown saved view modes back to compact", () => {
    const settings = normalizeThemeSettings({
      desktopNodeViewMode: "retired-view",
      mobileNodeViewMode: "retired-view",
    } as never);

    expect(settings.desktopNodeViewMode).toBe("compact");
    expect(settings.mobileNodeViewMode).toBe("compact");
    expect(normalizeThemeSettings({ desktopNodeViewMode: "mini" }).desktopNodeViewMode).toBe(
      "mini",
    );
    expect(normalizeThemeSettings({ mobileNodeViewMode: "mini" }).mobileNodeViewMode).toBe("mini");
    expect(normalizeThemeSettings({ mobileNodeViewMode: "list" }).mobileNodeViewMode).toBe(
      "compact",
    );
  });

  it("normalizes overviewMicroVisualMode defaulting to dynamic and accepting static", () => {
    expect(normalizeThemeSettings({}).overviewMicroVisualMode).toBe("dynamic");
    expect(normalizeThemeSettings({ overviewMicroVisualMode: "static" }).overviewMicroVisualMode).toBe("static");
    expect(normalizeThemeSettings({ overviewMicroVisualMode: "unknown" as never }).overviewMicroVisualMode).toBe("dynamic");
  });

  it("defaults overview ratings on unless explicitly disabled", () => {
    const defaults = normalizeThemeSettings({});
    expect(defaults.showOverviewRatings).toBe(true);
    expect(defaults.showBandwidthRating).toBe(true);

    expect(normalizeThemeSettings({ showOverviewRatings: false }).showOverviewRatings).toBe(false);
    expect(normalizeThemeSettings({ showBandwidthRating: false }).showBandwidthRating).toBe(false);
  });

  it("normalizes homepage multi-ping tasks while preserving an enabled draft for repair", () => {
    expect(normalizeThemeSettings({}).enableHomepageMultiPing).toBe(false);
    expect(
      normalizeThemeSettings({
        enableHomepageMultiPing: true,
        homepageMultiPingTaskIds: [3, 1],
      }).enableHomepageMultiPing,
    ).toBe(true);

    const resolved = normalizeThemeSettings({
      enableHomepageMultiPing: true,
      homepageMultiPingTaskIds: [3, 1, 3, 2, 4],
    });
    expect(resolved.enableHomepageMultiPing).toBe(true);
    expect(resolved.homepageMultiPingTaskIds).toEqual([3, 1, 2, 4]);
  });

  it("defaults home sort to weight ascending and falls back to a field's natural direction", () => {
    const base = normalizeThemeSettings({});
    expect(base.enableHomeSort).toBe(true);
    expect(base.homeSortField).toBe("default");
    expect(base.homeSortDirection).toBe("asc");

    // 指定字段但缺省方向 → 回落该字段自然方向(网速为降序)。
    expect(normalizeThemeSettings({ homeSortField: "speed" } as never).homeSortDirection).toBe("desc");
    // 非法字段回落 default。
    expect(normalizeThemeSettings({ homeSortField: "nope" } as never).homeSortField).toBe("default");
  });

  it("keeps fake ping off unless explicitly enabled", () => {
    expect(normalizeThemeSettings({}).fakePingForUnbound).toBe(false);
    expect(normalizeThemeSettings({ fakePingForUnbound: true }).fakePingForUnbound).toBe(true);
    // 非布尔真值不算显式开启。
    expect(
      normalizeThemeSettings({ fakePingForUnbound: "yes" } as never).fakePingForUnbound,
    ).toBe(false);
  });

  it("defaults showPriceForGuests to false unless explicitly enabled", () => {
    expect(normalizeThemeSettings({}).showPriceForGuests).toBe(false);
    expect(normalizeThemeSettings({ showPriceForGuests: true }).showPriceForGuests).toBe(true);
    expect(normalizeThemeSettings({ showPriceForGuests: false }).showPriceForGuests).toBe(false);
    expect(normalizeThemeSettings({ showPriceForGuests: "yes" } as never).showPriceForGuests).toBe(false);
  });

  it("defaults showTrafficPageForGuests to false unless explicitly enabled", () => {
    expect(normalizeThemeSettings({}).showTrafficPageForGuests).toBe(false);
    expect(normalizeThemeSettings({ showTrafficPageForGuests: true }).showTrafficPageForGuests).toBe(true);
    expect(normalizeThemeSettings({ showTrafficPageForGuests: false }).showTrafficPageForGuests).toBe(false);
    expect(normalizeThemeSettings({ showTrafficPageForGuests: "yes" } as never).showTrafficPageForGuests).toBe(false);
  });

  it("parses hiddenNodes from a delimited string and dedupes", () => {
    expect(normalizeThemeSettings({}).hiddenNodes).toEqual([]);
    expect(
      normalizeThemeSettings({ hiddenNodes: "节点A, 节点A\nuuid-1；节点B" } as never).hiddenNodes,
    ).toEqual(["节点A", "uuid-1", "节点B"]);
  });

  it("normalizes enableClusterFlip correctly with default true", () => {
    expect(normalizeThemeSettings({ enableClusterFlip: true }).enableClusterFlip).toBe(true);
    expect(normalizeThemeSettings({ enableClusterFlip: false }).enableClusterFlip).toBe(false);
    expect(normalizeThemeSettings({}).enableClusterFlip).toBe(true);
    expect(normalizeThemeSettings({ enableClusterFlip: undefined }).enableClusterFlip).toBe(true);
  });

  it("normalizes adminNickname string, trims whitespace and limits length", () => {
    expect(normalizeThemeSettings({}).adminNickname).toBe("");
    expect(normalizeThemeSettings({ adminNickname: "  jerry  " }).adminNickname).toBe("jerry");
    expect(normalizeThemeSettings({ adminNickname: 123 } as never).adminNickname).toBe("");
  });

  it("defaults showUngroupedTab and overviewFollowGroup to false unless explicitly enabled", () => {
    const base = normalizeThemeSettings({});
    expect(base.showUngroupedTab).toBe(false);
    expect(base.overviewFollowGroup).toBe(false);

    const enabled = normalizeThemeSettings({
      showUngroupedTab: true,
      overviewFollowGroup: true,
    });
    expect(enabled.showUngroupedTab).toBe(true);
    expect(enabled.overviewFollowGroup).toBe(true);
  });

  it("normalizes clusterOverviewMode correctly across all 4 cards and legacy values", () => {
    expect(normalizeThemeSettings({ clusterOverviewMode: "classic" }).clusterOverviewMode).toBe("classic");
    expect(normalizeThemeSettings({ clusterOverviewMode: "nodes" }).clusterOverviewMode).toBe("nodes");
    expect(normalizeThemeSettings({ clusterOverviewMode: "worldmap-dotted" }).clusterOverviewMode).toBe("worldmap-dotted");
    expect(normalizeThemeSettings({ clusterOverviewMode: "worldmap-outline" }).clusterOverviewMode).toBe("worldmap-outline");
    expect(normalizeThemeSettings({ clusterOverviewMode: "worldmap" }).clusterOverviewMode).toBe("worldmap-dotted");
    expect(
      normalizeThemeSettings({ clusterOverviewMode: "worldmap", worldMapStyle: "outline" })
        .clusterOverviewMode,
    ).toBe("worldmap-outline");
    expect(normalizeThemeSettings({ clusterOverviewMode: "traffic" as never }).clusterOverviewMode).toBe("classic");
    expect(normalizeThemeSettings({ clusterOverviewMode: "carousel" as never }).clusterOverviewMode).toBe("nodes");
    expect(normalizeThemeSettings({ clusterOverviewMode: "invalid" as never }).clusterOverviewMode).toBe("nodes");
  });

  it("normalizes clusterFlipBackMode and prevents front/back collision", () => {
    expect(
      normalizeThemeSettings({ clusterOverviewMode: "nodes", clusterFlipBackMode: "worldmap-dotted" })
        .clusterFlipBackMode,
    ).toBe("worldmap-dotted");
    expect(
      normalizeThemeSettings({ clusterOverviewMode: "worldmap-dotted", clusterFlipBackMode: "worldmap-outline" })
        .clusterFlipBackMode,
    ).toBe("worldmap-outline");
    expect(
      normalizeThemeSettings({ clusterOverviewMode: "nodes", clusterFlipBackMode: "worldmap" })
        .clusterFlipBackMode,
    ).toBe("worldmap-dotted");
    expect(
      normalizeThemeSettings({ clusterOverviewMode: "worldmap-dotted", clusterFlipBackMode: "classic" })
        .clusterFlipBackMode,
    ).toBe("classic");
    // 背面与正面相同时自动回落到不冲突的默认形态
    expect(
      normalizeThemeSettings({ clusterOverviewMode: "worldmap-dotted", clusterFlipBackMode: "worldmap-dotted" })
        .clusterFlipBackMode,
    ).toBe("nodes");
    expect(
      normalizeThemeSettings({ clusterOverviewMode: "nodes", clusterFlipBackMode: "nodes" })
        .clusterFlipBackMode,
    ).toBe("classic");
    expect(
      normalizeThemeSettings({ clusterOverviewMode: "classic" }).clusterFlipBackMode,
    ).toBe("nodes");
  });

  it("normalizes worldMapStyle with dotted as default", () => {
    expect(normalizeThemeSettings({}).worldMapStyle).toBe("dotted");
    expect(normalizeThemeSettings({ worldMapStyle: "dotted" }).worldMapStyle).toBe("dotted");
    expect(normalizeThemeSettings({ worldMapStyle: "outline" }).worldMapStyle).toBe("outline");
    expect(normalizeThemeSettings({ worldMapStyle: "invalid" as never }).worldMapStyle).toBe("dotted");
  });

  it("normalizes worldMapTintedModes independently per map card with legacy fallback", () => {
    expect(normalizeThemeSettings({}).worldMapTintedModes).toEqual([]);
    expect(normalizeThemeSettings({}).enableWorldMapTint).toBe(false);
    expect(
      normalizeThemeSettings({ worldMapTintedModes: ["dotted"] }).worldMapTintedModes,
    ).toEqual(["dotted"]);
    expect(
      normalizeThemeSettings({ worldMapTintedModes: ["outline"] }).worldMapTintedModes,
    ).toEqual(["outline"]);
    expect(
      normalizeThemeSettings({
        worldMapTintedModes: ["dotted", "dotted", "invalid" as never],
      }).worldMapTintedModes,
    ).toEqual(["dotted"]);
    // 兼容旧版 enableWorldMapTint: true 自动迁移为两张地图均染色
    expect(normalizeThemeSettings({ enableWorldMapTint: true }).worldMapTintedModes).toEqual([
      "dotted",
      "outline",
    ]);
    expect(normalizeThemeSettings({ enableWorldMapTint: false }).worldMapTintedModes).toEqual([]);
    expect(
      normalizeThemeSettings({ enableWorldMapTint: "yes" as never }).worldMapTintedModes,
    ).toEqual([]);
  });

  it("normalizes serverCardTemplate correctly across classic and layered options", () => {
    expect(normalizeThemeSettings({ serverCardTemplate: "classic" }).serverCardTemplate).toBe("classic");
    expect(normalizeThemeSettings({ serverCardTemplate: "layered" }).serverCardTemplate).toBe("layered");
    expect(normalizeThemeSettings({ serverCardTemplate: "invalid" as never }).serverCardTemplate).toBe("layered");
    expect(normalizeThemeSettings({}).serverCardTemplate).toBe("layered");
  });

  it("normalizes matrixColorTheme correctly", () => {
    expect(normalizeThemeSettings({ matrixColorTheme: "default" }).matrixColorTheme).toBe("default");
    expect(normalizeThemeSettings({ matrixColorTheme: "eva" }).matrixColorTheme).toBe("eva");
    expect(normalizeThemeSettings({ matrixColorTheme: "divergence" }).matrixColorTheme).toBe("divergence");
    expect(normalizeThemeSettings({ matrixColorTheme: "aurora" }).matrixColorTheme).toBe("aurora");
    expect(normalizeThemeSettings({ matrixColorTheme: "invalid" as never }).matrixColorTheme).toBe("aurora");
  });

  it("normalizes matrixMockFill correctly", () => {
    expect(normalizeThemeSettings({ matrixMockFill: true }).matrixMockFill).toBe(true);
    expect(normalizeThemeSettings({ matrixMockFill: false }).matrixMockFill).toBe(false);
    expect(normalizeThemeSettings({ matrixMockFill: "yes" as never }).matrixMockFill).toBe(true);
    expect(normalizeThemeSettings({}).matrixMockFill).toBe(true);
  });

  it("normalizes matrixBootAnimation correctly", () => {
    expect(normalizeThemeSettings({ matrixBootAnimation: true }).matrixBootAnimation).toBe(true);
    expect(normalizeThemeSettings({ matrixBootAnimation: false }).matrixBootAnimation).toBe(false);
    expect(normalizeThemeSettings({}).matrixBootAnimation).toBe(true);
  });

  it("normalizes matrixCustomPattern correctly", () => {
    expect(normalizeThemeSettings({ matrixCustomPattern: [1, 2, 3] }).matrixCustomPattern).toEqual([1, 2, 3]);
    expect(normalizeThemeSettings({ matrixCustomPattern: [99, 0, 50] }).matrixCustomPattern).toEqual([0, 50, 99]);
    expect(normalizeThemeSettings({ matrixCustomPattern: [] }).matrixCustomPattern).toEqual([]);
    expect(normalizeThemeSettings({ matrixCustomPattern: [-1, 100, 200] }).matrixCustomPattern).toEqual([]);
    expect(normalizeThemeSettings({ matrixCustomPattern: "invalid" as never }).matrixCustomPattern).toBeNull();
    expect(normalizeThemeSettings({}).matrixCustomPattern).toBeNull();
  });

  it("ensures theme.json config keys match THEME_CONFIG_KEYS and cyberpunk is removed", () => {
    type ConfigEntry = { type?: string; key?: string; options?: Array<{ value: string; label: string }> };
    const configs = (themeManifest.config || []) as ConfigEntry[];

    // 检查 matrixColorTheme 的选项中不再包含 cyberpunk (夜之城 2077)
    const colorThemeConfig = configs.find((c) => c.key === "matrixColorTheme");
    expect(colorThemeConfig).toBeDefined();
    const colorValues = (colorThemeConfig?.options || []).map((opt) => opt.value);
    expect(colorValues).not.toContain("cyberpunk");
    expect(colorValues).toEqual(["default", "eva", "divergence", "aurora"]);

    // 提取 theme.json 中除去 pure title 之外的全部实际配置 keys
    const manifestKeys = configs
      .filter((c) => c.type !== "title" && c.key)
      .map((c) => c.key as string);

    // 确保与 THEME_CONFIG_KEYS 包含相同的字段
    expect(new Set(manifestKeys)).toEqual(new Set(THEME_CONFIG_KEYS));
    expect(manifestKeys.length).toBe(THEME_CONFIG_KEYS.length);
  });

  it("defaults enableDarkBrandColor to true and normalizes false when explicitly set", () => {
    expect(normalizeThemeSettings({}).enableDarkBrandColor).toBe(true);
    expect(normalizeThemeSettings(null).enableDarkBrandColor).toBe(true);
    expect(normalizeThemeSettings({ enableDarkBrandColor: true }).enableDarkBrandColor).toBe(true);
    expect(normalizeThemeSettings({ enableDarkBrandColor: false }).enableDarkBrandColor).toBe(false);
  });

  it("reads and persists dark brand color in localStorage", () => {
    persistDarkBrandColor(false);
    expect(readStoredDarkBrandColor()).toBe(false);
    persistDarkBrandColor(true);
    expect(readStoredDarkBrandColor()).toBe(true);
  });
});
