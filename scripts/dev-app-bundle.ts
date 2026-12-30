import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const STAMP_VERSION = 1;

interface DevAppStamp {
  version: number;
  stockElectronBin: string;
  electronMtimeMs: number;
  iconMtimeMs: number;
}

function runTool(cmd: string, args: string[]): void {
  const res = spawnSync(cmd, args, { stdio: "pipe", encoding: "utf8" });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(`${cmd} failed (exit ${res.status}): ${detail}`);
  }
}

function buildIcns(pngPath: string, icnsPath: string): void {
  const iconsetDir = join(tmpdir(), `anvil-icon-${process.pid}-${Date.now()}.iconset`);
  mkdirSync(iconsetDir, { recursive: true });
  try {
    const sizes: Array<{ file: string; px: number }> = [
      { file: "icon_16x16.png", px: 16 },
      { file: "icon_16x16@2x.png", px: 32 },
      { file: "icon_32x32.png", px: 32 },
      { file: "icon_32x32@2x.png", px: 64 },
      { file: "icon_128x128.png", px: 128 },
      { file: "icon_128x128@2x.png", px: 256 },
      { file: "icon_256x256.png", px: 256 },
      { file: "icon_256x256@2x.png", px: 512 },
      { file: "icon_512x512.png", px: 512 },
      { file: "icon_512x512@2x.png", px: 1024 },
    ];
    for (const { file, px } of sizes) {
      runTool("sips", [
        "-z",
        String(px),
        String(px),
        pngPath,
        "--out",
        join(iconsetDir, file),
      ]);
    }
    runTool("iconutil", ["-c", "icns", iconsetDir, "-o", icnsPath]);
  } finally {
    rmSync(iconsetDir, { recursive: true, force: true });
  }
}

/**
 * On macOS, `bun run start` / `bun run dev` otherwise launch the stock
 * `Electron.app` binary, causing the Dock tooltip and app menu to say
 * "Electron". This helper maintains a tiny symlinked `Anvil.app` wrapper in
 * git-ignored `desktop/release/dev/` with `Info.plist` branded as Anvil and a
 * generated `anvil.icns`.
 */
export function ensureMacDevAppBundle(
  root: string,
  stockElectronBin: string,
): string {
  if (process.platform !== "darwin") return stockElectronBin;

  try {
    const stockAppDir = resolve(dirname(stockElectronBin), "..", "..");
    const stockContents = join(stockAppDir, "Contents");
    const iconPng = join(root, "desktop", "build", "icon.png");

    if (
      !existsSync(join(stockContents, "Info.plist")) ||
      !existsSync(join(stockContents, "Frameworks")) ||
      !existsSync(iconPng)
    ) {
      return stockElectronBin;
    }

    const devAppDir = join(root, "desktop", "release", "dev", "Anvil.app");
    const devContents = join(devAppDir, "Contents");
    const devExecutable = join(devContents, "MacOS", "Anvil");
    const stampPath = join(devContents, ".anvil-dev-stamp.json");

    const nextStamp: DevAppStamp = {
      version: STAMP_VERSION,
      stockElectronBin: resolve(stockElectronBin),
      electronMtimeMs: statSync(stockElectronBin).mtimeMs,
      iconMtimeMs: statSync(iconPng).mtimeMs,
    };

    if (existsSync(devExecutable) && existsSync(stampPath)) {
      try {
        const current = JSON.parse(readFileSync(stampPath, "utf8")) as DevAppStamp;
        if (
          current.version === nextStamp.version &&
          current.stockElectronBin === nextStamp.stockElectronBin &&
          current.electronMtimeMs === nextStamp.electronMtimeMs &&
          current.iconMtimeMs === nextStamp.iconMtimeMs
        ) {
          return devExecutable;
        }
      } catch {
        // Rebuild wrapper if stamp is unreadable.
      }
    }

    rmSync(devAppDir, { recursive: true, force: true });
    mkdirSync(join(devContents, "MacOS"), { recursive: true });
    mkdirSync(join(devContents, "Resources"), { recursive: true });

    symlinkSync(
      join(stockContents, "Frameworks"),
      join(devContents, "Frameworks"),
    );

    const stockPkgInfo = join(stockContents, "PkgInfo");
    if (existsSync(stockPkgInfo)) {
      cpSync(stockPkgInfo, join(devContents, "PkgInfo"));
    }

    const devPlist = join(devContents, "Info.plist");
    cpSync(join(stockContents, "Info.plist"), devPlist);
    cpSync(stockElectronBin, devExecutable, { preserveTimestamps: true });

    const stockResources = join(stockContents, "Resources");
    if (existsSync(stockResources)) {
      for (const entry of readdirSync(stockResources)) {
        if (entry === "electron.icns") continue;
        symlinkSync(
          join(stockResources, entry),
          join(devContents, "Resources", entry),
        );
      }
    }

    buildIcns(iconPng, join(devContents, "Resources", "anvil.icns"));

    const plistUpdates: Array<[string, string]> = [
      ["CFBundleName", "Anvil"],
      ["CFBundleDisplayName", "Anvil"],
      ["CFBundleExecutable", "Anvil"],
      ["CFBundleIdentifier", "app.anvil.desktop.dev"],
      ["CFBundleIconFile", "anvil.icns"],
    ];
    for (const [key, value] of plistUpdates) {
      runTool("plutil", ["-replace", key, "-string", value, devPlist]);
    }

    runTool("codesign", ["--force", "--sign", "-", devAppDir]);
    writeFileSync(stampPath, `${JSON.stringify(nextStamp, null, 2)}\n`, "utf8");
    return devExecutable;
  } catch (err) {
    console.error(
      `anvil dev: could not create dev Anvil.app wrapper, falling back to stock Electron (${err instanceof Error ? err.message : String(err)})`,
    );
    return stockElectronBin;
  }
}
