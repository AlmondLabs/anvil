import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
export const DAEMON_OUT = join(root, "desktop", "resources", "daemon");

function copyKeyringNative(): void {
  const srcScope = join(root, "node_modules", "@napi-rs");
  if (!existsSync(srcScope)) return;

  const destScope = join(DAEMON_OUT, "node_modules", "@napi-rs");
  mkdirSync(destScope, { recursive: true });

  for (const entry of readdirSync(srcScope)) {
    if (!entry.startsWith("keyring")) continue;
    cpSync(join(srcScope, entry), join(destScope, entry), {
      recursive: true,
      dereference: true,
    });
  }
}

function copyPiImagesWasm(): void {
  const src = join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-images",
    "pi-images.wasm",
  );
  if (!existsSync(src)) return;
  cpSync(src, join(DAEMON_OUT, "pi-images.wasm"));
}

function copyMlxSidecar(): void {
  const src = join(root, "daemon", "mlx_sidecar.py");
  if (!existsSync(src)) return;
  cpSync(src, join(DAEMON_OUT, "mlx_sidecar.py"));
}

export async function buildDaemon(): Promise<void> {
  rmSync(DAEMON_OUT, { recursive: true, force: true });
  mkdirSync(DAEMON_OUT, { recursive: true });

  const result = await Bun.build({
    entrypoints: [join(root, "daemon", "server.ts")],
    outdir: DAEMON_OUT,
    naming: "daemon.mjs",
    target: "bun",
    format: "esm",
    external: ["@napi-rs/keyring"],
    sourcemap: "linked",
  });

  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("Failed to bundle Anvil daemon");
  }

  copyKeyringNative();
  copyPiImagesWasm();
  copyMlxSidecar();
}

if (import.meta.main) {
  await buildDaemon();
  console.log(`Built daemon bundle at ${DAEMON_OUT}/daemon.mjs`);
}
