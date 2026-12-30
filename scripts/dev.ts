import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDesktop, DESKTOP_OUT } from "./build-desktop.ts";
import { ensureMacDevAppBundle } from "./dev-app-bundle.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const hot = process.argv.includes("--hot");
const webOnly = process.argv.includes("--web");
const checkOnly = process.argv.includes("--check");
const daemonPort = process.env.ANVIL_PORT ?? "42424";
const devPort = 5174;
const devUrl = `http://127.0.0.1:${devPort}`;
const daemonHealth = `http://127.0.0.1:${daemonPort}/api/health`;
const VITE_MARKER = 'name="anvil-app" content="anvil"';

function electronBinary(): string {
  const load = () => createRequire(import.meta.url)("electron") as string;
  try {
    return load();
  } catch {
    console.error("anvil dev: fetching Electron's binary, once");
    spawnSync(
      process.execPath,
      [join(root, "node_modules", "electron", "install.js")],
      { stdio: "inherit", cwd: root },
    );
    return load();
  }
}

async function answering(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(800) });
    return r.status < 500;
  } catch {
    return false;
  }
}

async function viteStatus(url: string): Promise<"ours" | "other" | "none"> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(800) });
    if (r.status >= 500) return "none";
    return (await r.text()).includes(VITE_MARKER) ? "ours" : "other";
  } catch {
    return "none";
  }
}

async function waitFor(
  url: string,
  timeoutMs: number,
  alive: () => boolean = () => true,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && alive()) {
    if (await answering(url)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const children: ChildProcess[] = [];

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(cmd, args, { cwd: root, stdio: "inherit", env });
  children.push(child);
  return child;
}

function stopAll(): void {
  for (const child of children) {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
    }
  }
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    stopAll();
    process.exit(130);
  });
}

if (checkOnly) {
  const electron = ensureMacDevAppBundle(root, electronBinary());
  const vite = await viteStatus(devUrl);
  const daemonUp = await answering(daemonHealth);
  console.log(`bun: ${Bun.version} at ${process.execPath}`);
  console.log(`electron: ${electron} -> ${join(DESKTOP_OUT, "main.cjs")}`);
  console.log(
    `vite (${devUrl}): ${vite === "ours" ? "anvil's, already running" : vite === "other" ? "occupied by another app" : "not running"}`,
  );
  console.log(`daemon (${daemonHealth}): ${daemonUp ? "answering" : "not answering"}`);
  console.log(`app/dist: ${existsSync(join(root, "app", "dist", "index.html")) ? "present" : "missing"}`);
  process.exit(0);
}

const env: NodeJS.ProcessEnv = {
  ...process.env,
  ANVIL_PORT: daemonPort,
  ANVIL_BUN_BIN: process.execPath,
  ANVIL_CHECKOUT_DIR: root,
};

if (webOnly) {
  const vite = await viteStatus(devUrl);
  if (vite === "other") {
    console.error(`anvil dev: another server is using ${devUrl}`);
    process.exit(1);
  }
  if (!(await answering(daemonHealth))) {
    run(process.execPath, ["daemon/server.ts"], env);
  }
  if (vite === "none") {
    run(process.execPath, ["x", "--bun", "vite", "--config", "app/vite.config.ts"], env);
  }
  await waitFor(daemonHealth, 15_000);
  await waitFor(devUrl, 20_000);
  console.log(`\nAnvil web studio ready at ${devUrl}\n`);
  await new Promise(() => {});
}

const electron = electronBinary();
const vite = hot ? await viteStatus(devUrl) : "none";

if (vite === "other") {
  console.error(
    `anvil dev: something else is answering at ${devUrl}. Stop it or change its port before running \`bun run dev\`.`,
  );
  process.exit(1);
}

const desktopBuild = buildDesktop();

if (!hot) {
  console.error("anvil dev: building app/dist…");
  const proc = spawnSync(
    process.execPath,
    ["x", "--bun", "vite", "build", "--config", "app/vite.config.ts"],
    { cwd: root, stdio: "inherit", env },
  );
  if (proc.status !== 0) process.exit(proc.status ?? 1);
  delete env.ANVIL_DEV_URL;
  console.error("anvil dev: launching Electron with built app/dist on anvil://app");
} else {
  env.ANVIL_DEV_URL = devUrl;
  if (vite === "ours") {
    console.error(`anvil dev: reusing Anvil Vite server at ${devUrl}`);
  } else {
    console.error(`anvil dev: starting Vite at ${devUrl}`);
    const viteProc = run(
      process.execPath,
      ["x", "--bun", "vite", "--config", "app/vite.config.ts"],
      env,
    );
    viteProc.on("exit", (code) => {
      stopAll();
      process.exit(code ?? 1);
    });
    if (!(await waitFor(devUrl, 30_000))) {
      console.error(`anvil dev: Vite did not answer at ${devUrl} within 30s`);
      stopAll();
      process.exit(1);
    }
  }
}

await desktopBuild;
const shell = run(
  ensureMacDevAppBundle(root, electron),
  [join(root, DESKTOP_OUT, "main.cjs")],
  env,
);
shell.on("exit", (code) => {
  stopAll();
  process.exit(code ?? 0);
});
