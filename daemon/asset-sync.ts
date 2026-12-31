import fs from "node:fs";
import path from "node:path";
import type { AssetManifestEntry } from "../shared/types.ts";
import { readAssetPath, readProjectAssetPath } from "./storage.ts";

function safeSegment(input: string): string {
  return path.basename(input).replace(/[^a-zA-Z0-9._-]/g, "");
}

function scanAssetsScope(
  dataDir: string,
  scope: "post" | "project",
): AssetManifestEntry[] {
  const root = path.join(dataDir, scope === "post" ? "posts" : "projects");
  if (!fs.existsSync(root)) return [];
  const entries: AssetManifestEntry[] = [];
  for (const owner of fs.readdirSync(root, { withFileTypes: true })) {
    if (!owner.isDirectory()) continue;
    const assetsDir = path.join(root, owner.name, "assets");
    if (!fs.existsSync(assetsDir)) continue;
    for (const file of fs.readdirSync(assetsDir, { withFileTypes: true })) {
      if (!file.isFile() || file.name.startsWith(".") || file.name.endsWith(".tmp")) {
        continue;
      }
      const fullPath = path.join(assetsDir, file.name);
      try {
        const stat = fs.statSync(fullPath);
        entries.push({
          scope,
          ownerId: owner.name,
          filename: file.name,
          sizeBytes: stat.size,
        });
      } catch {
        // Ignore transient or unreadable files.
      }
    }
  }
  return entries;
}

export function listWorkspaceAssets(dataDir: string): AssetManifestEntry[] {
  return [
    ...scanAssetsScope(dataDir, "post"),
    ...scanAssetsScope(dataDir, "project"),
  ];
}

export function readWorkspaceAsset(
  dataDir: string,
  scope: "post" | "project",
  ownerId: string,
  filename: string,
): string | null {
  return scope === "post"
    ? readAssetPath(dataDir, ownerId, filename)
    : readProjectAssetPath(dataDir, ownerId, filename);
}

export function writeWorkspaceAssetIfMissing(
  dataDir: string,
  scope: "post" | "project",
  ownerId: string,
  filename: string,
  data: Buffer,
): boolean {
  const safeOwner = safeSegment(ownerId);
  const safeFile = safeSegment(filename);
  if (!safeOwner || !safeFile) return false;

  const scopeRoot = path.resolve(dataDir, scope === "post" ? "posts" : "projects");
  const ownerDir = path.resolve(scopeRoot, safeOwner);
  if (!ownerDir.startsWith(`${scopeRoot}${path.sep}`) || !fs.existsSync(ownerDir)) {
    return false;
  }

  const assetsDir = path.resolve(ownerDir, "assets");
  const target = path.resolve(assetsDir, safeFile);
  if (!target.startsWith(`${assetsDir}${path.sep}`)) return false;
  if (fs.existsSync(target)) return false;

  fs.mkdirSync(assetsDir, { recursive: true });
  const tmpPath = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, target);
  return true;
}
