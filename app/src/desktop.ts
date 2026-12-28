export interface AnvilDesktopGlobals {
  desktop: boolean;
  os: string;
  version: string;
  daemonPort: number;
  dataDir: string;
}

export interface AnvilDesktopDaemonStatus {
  state: "starting" | "ready" | "reused" | "error";
  port: number;
  bunPath: string | null;
  error: string | null;
  logFile: string;
}

interface AnvilDesktopBridge {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  listen: (event: string, handler: (payload: unknown) => void) => () => void;
}

declare global {
  interface Window {
    __ANVIL__?: AnvilDesktopGlobals;
    anvilDesktop?: AnvilDesktopBridge;
  }
}

export function isDesktop(): boolean {
  return Boolean(window.__ANVIL__?.desktop && window.anvilDesktop);
}

export function isMacDesktop(): boolean {
  return isDesktop() && window.__ANVIL__?.os === "macos";
}

export async function invokeDesktop<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  if (!window.anvilDesktop) return null;
  return (await window.anvilDesktop.invoke(command, args)) as T;
}

export function onDesktopEvent(
  event: string,
  handler: (payload: unknown) => void,
): () => void {
  if (!window.anvilDesktop) return () => {};
  return window.anvilDesktop.listen(event, handler);
}
