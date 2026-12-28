import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

export const DESKTOP_OUT = "desktop/dist";

export async function buildDesktop(): Promise<void> {
  const outDir = join(root, DESKTOP_OUT);
  mkdirSync(outDir, { recursive: true });

  const result = await Bun.build({
    entrypoints: [
      join(root, "desktop", "main.ts"),
      join(root, "desktop", "preload.ts"),
    ],
    outdir: outDir,
    naming: "[name].cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
    minify: true,
    sourcemap: "linked",
  });

  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("Failed to bundle Electron desktop files");
  }
}

export function stageApp(): void {
  const out = join(root, DESKTOP_OUT);
  mkdirSync(out, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    version: string;
    description: string;
  };
  writeFileSync(
    join(out, "package.json"),
    `${JSON.stringify(
      {
        name: "anvil",
        productName: "Anvil",
        version: pkg.version,
        description: pkg.description,
        main: "main.cjs",
      },
      null,
      2,
    )}\n`,
  );

  const appDist = join(root, "app", "dist");
  const targetApp = join(root, "desktop", "resources", "app");
  if (existsSync(appDist)) {
    rmSync(targetApp, { recursive: true, force: true });
    mkdirSync(targetApp, { recursive: true });
    cpSync(appDist, targetApp, { recursive: true });
  }
}

if (import.meta.main) {
  await buildDesktop();
  if (process.argv.includes("--stage")) stageApp();
  console.log(`Built desktop shell in ${DESKTOP_OUT}`);
}
