import type { BrowserWindowConstructorOptions } from "electron";

export const WINDOW_GROUND = "#ffffff";
export const TRAFFIC_LIGHTS_AT = { x: 14, y: 15 };

const LIGHT = 14;
const LIGHT_GAP = 6;
const LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);

export function trafficLights(
  at: { x: number; y: number } | null,
): { left: number; right: number; middle: number } | null {
  if (!at) return null;
  return {
    left: at.x,
    right: at.x + 3 * LIGHT + 2 * LIGHT_GAP,
    middle: at.y + LIGHT / 2,
  };
}

export function mainWindowOptions(
  preload: string,
  icon?: string,
  platform: NodeJS.Platform = process.platform,
): BrowserWindowConstructorOptions {
  const isMac = platform === "darwin";
  return {
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 620,
    title: "Anvil",
    show: false,
    backgroundColor: WINDOW_GROUND,
    ...(isMac
      ? {
          titleBarStyle: "hidden",
          trafficLightPosition: TRAFFIC_LIGHTS_AT,
        }
      : {
          autoHideMenuBar: true,
          ...(icon ? { icon } : {}),
        }),
    webPreferences: {
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  };
}

export function linkLeavesAnvil(url: string): boolean {
  try {
    return LINK_SCHEMES.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

export function sameOrigin(url: string, origin: string): boolean {
  try {
    const a = new URL(url);
    const b = new URL(origin);
    return a.protocol === b.protocol && a.host === b.host;
  } catch {
    return false;
  }
}
