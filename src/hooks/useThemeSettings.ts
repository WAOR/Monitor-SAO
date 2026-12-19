import { useEffect, useMemo, useSyncExternalStore } from "react";
import { usePublicConfig } from "@/hooks/usePublicConfig";
import {
  getLocalThemeSettings,
  subscribeLocalThemeSettings,
} from "@/services/themeSettingsStore";
import {
  normalizeThemeSettings,
  readStoredPalette,
  persistPalette,
  readStoredDarkBrandColor,
  persistDarkBrandColor,
  isMatrixColorTheme,
  type ResolvedThemeSettings,
} from "@/utils/themeSettings";
import {
  readStoredSiteBrandIcon,
  persistSiteBrandIcon,
  isSiteBrandIconId,
} from "@/components/brand-icons";

type ThemeSettingsState = ResolvedThemeSettings & {
  isReady: boolean;
  isLoading: boolean;
  isError: boolean;
};

export function useThemeSettings(): ThemeSettingsState {
  const { data: config, isError, isLoading } = usePublicConfig();
  const localSettings = useSyncExternalStore(
    subscribeLocalThemeSettings,
    getLocalThemeSettings,
    () => ({}),
  );

  const hasConfig = config != null;
  const isReady = hasConfig || isError;
  const rawThemePalette = config?.theme_settings?.matrixColorTheme;

  useEffect(() => {
    if (rawThemePalette && isMatrixColorTheme(rawThemePalette)) {
      persistPalette(rawThemePalette);
    }
  }, [rawThemePalette]);

  const rawDarkBrandColor = config?.theme_settings?.enableDarkBrandColor;
  useEffect(() => {
    if (typeof rawDarkBrandColor === "boolean") {
      persistDarkBrandColor(rawDarkBrandColor);
    }
  }, [rawDarkBrandColor]);

  const rawBrandIcon = config?.theme_settings?.siteBrandIcon;
  useEffect(() => {
    if (isSiteBrandIconId(rawBrandIcon)) {
      persistSiteBrandIcon(rawBrandIcon);
    }
  }, [rawBrandIcon]);

  const resolved = useMemo<ThemeSettingsState>(() => {
    const serverSettings = config?.theme_settings;

    // 权威源优先：服务端官方持久化配置具有绝对最高权威，覆盖本地旧快照；
    // 本地存储仅作为极端离线或服务端未配置时的垫底兜底。
    const merged = hasConfig && serverSettings ? serverSettings : localSettings;
    const base = normalizeThemeSettings(merged);
    if (!("matrixColorTheme" in merged && merged.matrixColorTheme) && typeof window !== "undefined") {
      const cachedPalette = readStoredPalette();
      if (cachedPalette) {
        base.matrixColorTheme = cachedPalette;
      }
    }
    if (!("enableDarkBrandColor" in merged && typeof merged.enableDarkBrandColor === "boolean") && typeof window !== "undefined") {
      const cachedDarkBrandColor = readStoredDarkBrandColor();
      if (cachedDarkBrandColor !== null) {
        base.enableDarkBrandColor = cachedDarkBrandColor;
      }
    }
    if (!("siteBrandIcon" in merged && merged.siteBrandIcon) && typeof window !== "undefined") {
      const cachedBrandIcon = readStoredSiteBrandIcon();
      if (cachedBrandIcon) {
        base.siteBrandIcon = cachedBrandIcon;
      }
    }
    let overrideClusterMode: "classic" | "nodes" | "worldmap-dotted" | "worldmap-outline" | undefined;
    let overrideClusterFlipBack: "classic" | "nodes" | "worldmap-dotted" | "worldmap-outline" | undefined;
    let overrideWorldMapStyle: "dotted" | "outline" | undefined;
    let overrideWorldMapTintedModes: ("dotted" | "outline")[] | undefined;
    let overrideClusterFlip: boolean | undefined;
    let overrideColorTheme: "default" | "eva" | "divergence" | "aurora" | undefined;
    let overrideMicroVisual: "dynamic" | "static" | undefined;
    if (typeof window !== "undefined") {
      const searchParams = new URLSearchParams(window.location.search);
      const clusterParam = searchParams.get("cluster");
      const matrixParam = searchParams.get("matrix");
      const mapStyleParam = searchParams.get("mapStyle");
      if (mapStyleParam === "dotted" || mapStyleParam === "outline") {
        overrideWorldMapStyle = mapStyleParam;
      }

      if (clusterParam === "nodes" || matrixParam === "1") {
        overrideClusterMode = "nodes";
      } else if (clusterParam === "classic") {
        overrideClusterMode = "classic";
      } else if (clusterParam === "worldmap-outline") {
        overrideClusterMode = "worldmap-outline";
      } else if (clusterParam === "worldmap-dotted") {
        overrideClusterMode = "worldmap-dotted";
      } else if (clusterParam === "worldmap" || clusterParam === "map") {
        overrideClusterMode =
          overrideWorldMapStyle === "outline" ? "worldmap-outline" : "worldmap-dotted";
      }

      const flipBackParam = searchParams.get("flipBack");
      if (
        flipBackParam === "nodes" ||
        flipBackParam === "classic" ||
        flipBackParam === "worldmap-dotted" ||
        flipBackParam === "worldmap-outline"
      ) {
        overrideClusterFlipBack = flipBackParam;
      } else if (flipBackParam === "worldmap" || flipBackParam === "map") {
        overrideClusterFlipBack =
          overrideWorldMapStyle === "outline" ? "worldmap-outline" : "worldmap-dotted";
      }

      if (
        !overrideClusterMode &&
        overrideWorldMapStyle &&
        (base.clusterOverviewMode === "worldmap-dotted" ||
          base.clusterOverviewMode === "worldmap-outline")
      ) {
        overrideClusterMode =
          overrideWorldMapStyle === "outline" ? "worldmap-outline" : "worldmap-dotted";
      }

      const mapTintParam = searchParams.get("mapTint");
      if (mapTintParam === "1" || mapTintParam === "true") {
        overrideWorldMapTintedModes = ["dotted", "outline"];
      } else if (mapTintParam === "dotted" || mapTintParam === "outline") {
        overrideWorldMapTintedModes = [mapTintParam];
      } else if (mapTintParam === "0" || mapTintParam === "false") {
        overrideWorldMapTintedModes = [];
      }

      const flipParam = searchParams.get("flip");
      if (flipParam === "0" || flipParam === "false") {
        overrideClusterFlip = false;
      } else if (flipParam === "1" || flipParam === "true") {
        overrideClusterFlip = true;
      }
      const paletteParam = searchParams.get("palette");
      if (paletteParam === "eva") {
        overrideColorTheme = "eva";
      } else if (paletteParam === "default") {
        overrideColorTheme = "default";
      } else if (paletteParam === "divergence") {
        overrideColorTheme = "divergence";
      } else if (paletteParam === "aurora") {
        overrideColorTheme = "aurora";
      }
      const microVisualParam = searchParams.get("microVisual");
      if (microVisualParam === "dynamic" || microVisualParam === "static") {
        overrideMicroVisual = microVisualParam;
      }
    }
    return {
      ...base,
      ...(overrideClusterMode ? { clusterOverviewMode: overrideClusterMode } : {}),
      ...(overrideClusterFlip !== undefined ? { enableClusterFlip: overrideClusterFlip } : {}),
      ...(overrideWorldMapStyle ? { worldMapStyle: overrideWorldMapStyle } : {}),
      ...(overrideWorldMapTintedModes !== undefined
        ? {
            worldMapTintedModes: overrideWorldMapTintedModes,
            enableWorldMapTint: overrideWorldMapTintedModes.length > 0,
          }
        : {}),
      ...(overrideClusterFlipBack
        ? { clusterFlipBackMode: overrideClusterFlipBack }
        : overrideClusterMode && overrideClusterMode === base.clusterFlipBackMode
          ? {
              clusterFlipBackMode:
                overrideClusterMode === "nodes" ? "classic" : "nodes",
            }
          : {}),
      ...(overrideColorTheme ? { matrixColorTheme: overrideColorTheme } : {}),
      ...(overrideMicroVisual ? { overviewMicroVisualMode: overrideMicroVisual } : {}),
      isReady,
      isLoading: isLoading && !hasConfig,
      isError,
    };
  }, [config?.theme_settings, localSettings, hasConfig, isError, isLoading, isReady]);

  useEffect(() => {
    if (typeof document !== "undefined" && resolved.matrixColorTheme) {
      document.documentElement.dataset.palette = resolved.matrixColorTheme;
    }
  }, [resolved.matrixColorTheme]);

  return resolved;
}
