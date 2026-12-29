import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  discoverLocalCachedMlxModels,
  inspectLocalHfModel,
  readXetDownloadedBytes,
} from "../daemon/hf-cache.ts";

let hfHome = "";

beforeEach(() => {
  hfHome = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-hf-cache-test-"));
  fs.mkdirSync(path.join(hfHome, "hub"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(hfHome, { recursive: true, force: true });
});

describe("hf-cache", () => {
  it("detects a complete single-shard repo with model.safetensors.index.json as available", () => {
    const repoDir = path.join(hfHome, "hub", "models--mlx-community--gemma-3-1b-it-4bit");
    const snapDir = path.join(repoDir, "snapshots", "rev123");
    fs.mkdirSync(path.join(repoDir, "refs"), { recursive: true });
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "refs", "main"), "rev123\n", "utf8");
    fs.writeFileSync(path.join(snapDir, "config.json"), "{}", "utf8");
    fs.writeFileSync(
      path.join(snapDir, "model.safetensors.index.json"),
      JSON.stringify({
        metadata: { total_size: 1024 },
        weight_map: { "a.weight": "model.safetensors", "b.weight": "model.safetensors" },
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(snapDir, "model.safetensors"), Buffer.alloc(1024, 1));

    const info = inspectLocalHfModel("mlx-community/gemma-3-1b-it-4bit", { hfHome });
    expect(info.status).toBe("available");
    expect(info.isComplete).toBe(true);
    expect(info.completedWeightFiles).toBe(1);
    expect(info.expectedWeightFiles).toBe(1);
    expect(info.totalBytes).toBe(1024);
    expect(discoverLocalCachedMlxModels({ hfHome })).toEqual([
      "mlx-community/gemma-3-1b-it-4bit",
    ]);
  });

  it("detects partial multi-shard repo and deduplicates .incomplete retries by hash prefix", () => {
    const repoDir = path.join(hfHome, "hub", "models--mlx-community--gemma-4-e2b-8bit");
    const blobsDir = path.join(repoDir, "blobs");
    const snapDir = path.join(repoDir, "snapshots", "rev456");
    fs.mkdirSync(path.join(repoDir, "refs"), { recursive: true });
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "refs", "main"), "rev456\n", "utf8");
    fs.writeFileSync(path.join(snapDir, "config.json"), "{}", "utf8");
    fs.writeFileSync(
      path.join(snapDir, "model.safetensors.index.json"),
      JSON.stringify({
        metadata: { total_size: 10_000 },
        weight_map: {
          "layer0.w": "model-00001-of-00002.safetensors",
          "layer1.w": "model-00002-of-00002.safetensors",
        },
      }),
      "utf8",
    );
    // Completed shard 2 = 2000 bytes
    fs.writeFileSync(
      path.join(snapDir, "model-00002-of-00002.safetensors"),
      Buffer.alloc(2000, 1),
    );
    // Two retry incomplete files for the same shard 1 blob hash: max is 4000 bytes
    fs.writeFileSync(path.join(blobsDir, "deadbeef.aaa.incomplete"), Buffer.alloc(1500, 1));
    fs.writeFileSync(path.join(blobsDir, "deadbeef.bbb.incomplete"), Buffer.alloc(4000, 1));

    const info = inspectLocalHfModel("mlx-community/gemma-4-e2b-8bit", { hfHome });
    expect(info.status).toBe("partial");
    expect(info.isComplete).toBe(false);
    expect(info.completedWeightFiles).toBe(1);
    expect(info.expectedWeightFiles).toBe(2);
    expect(info.downloadedBytes).toBe(6000);
    expect(info.totalBytes).toBe(10_000);
    expect(discoverLocalCachedMlxModels({ hfHome })).toEqual([]);
  });

  it("treats an empty repo directory as remote", () => {
    fs.mkdirSync(path.join(hfHome, "hub", "models--mlx-community--empty-model"), {
      recursive: true,
    });
    const info = inspectLocalHfModel("mlx-community/empty-model", { hfHome });
    expect(info.status).toBe("remote");
    expect(info.isComplete).toBe(false);
    expect(discoverLocalCachedMlxModels({ hfHome })).toEqual([]);
  });

  it("handles repos without index.json and detects .incomplete blobs as partial", () => {
    const repoDir = path.join(hfHome, "hub", "models--mlx-community--single-file");
    const blobsDir = path.join(repoDir, "blobs");
    const snapDir = path.join(repoDir, "snapshots", "rev789");
    fs.mkdirSync(path.join(repoDir, "refs"), { recursive: true });
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "refs", "main"), "rev789\n", "utf8");
    fs.writeFileSync(path.join(snapDir, "config.json"), "{}", "utf8");
    fs.writeFileSync(path.join(snapDir, "model.safetensors"), Buffer.alloc(512, 1));

    const complete = inspectLocalHfModel("mlx-community/single-file", { hfHome });
    expect(complete.status).toBe("available");
    expect(complete.isComplete).toBe(true);

    const incompletePath = path.join(blobsDir, "cafebabe.111.incomplete");
    fs.writeFileSync(incompletePath, Buffer.alloc(256, 1));
    const partial = inspectLocalHfModel("mlx-community/single-file", { hfHome });
    expect(partial.status).toBe("partial");
    expect(partial.isComplete).toBe(false);
  });

  it("parses latest observed bytes from the newest matching xet log", () => {
    const logsDir = path.join(hfHome, "xet", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const oldLog = path.join(logsDir, "xet_old.log");
    const newLog = path.join(logsDir, "xet_new.log");
    fs.writeFileSync(
      oldLog,
      '{"observed bytes sent so far = 999999999"}\n',
      "utf8",
    );
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(oldLog, oldTime, oldTime);

    fs.writeFileSync(
      newLog,
      [
        "observed bytes sent so far = 123456",
        "noise line",
        "observed bytes sent so far = 789012",
      ].join("\n"),
      "utf8",
    );

    const bytes = readXetDownloadedBytes({ hfHome, sinceMs: Date.now() - 5000 });
    expect(bytes).toBe(789012);
    expect(readXetDownloadedBytes({ hfHome, sinceMs: Date.now() + 60_000 })).toBe(0);
  });

  it("ignores stale orphaned .incomplete files when sinceMs is provided and tracks completedWeightBytes", () => {
    const repoDir = path.join(hfHome, "hub", "models--mlx-community--gemma-4-stale-test");
    const blobsDir = path.join(repoDir, "blobs");
    const snapDir = path.join(repoDir, "snapshots", "rev999");
    fs.mkdirSync(path.join(repoDir, "refs"), { recursive: true });
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "refs", "main"), "rev999\n", "utf8");
    fs.writeFileSync(path.join(snapDir, "config.json"), "{}", "utf8");
    fs.writeFileSync(
      path.join(snapDir, "model.safetensors.index.json"),
      JSON.stringify({
        metadata: { total_size: 10_000 },
        weight_map: {
          "layer0.w": "model-00001-of-00002.safetensors",
          "layer1.w": "model-00002-of-00002.safetensors",
        },
      }),
      "utf8",
    );
    // Completed shard 2 = 2000 bytes
    fs.writeFileSync(
      path.join(snapDir, "model-00002-of-00002.safetensors"),
      Buffer.alloc(2000, 1),
    );
    // Large orphaned incomplete file from 2 hours ago (3500 bytes)
    const staleFile = path.join(blobsDir, "deadbeef.old.incomplete");
    fs.writeFileSync(staleFile, Buffer.alloc(3500, 1));
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    fs.utimesSync(staleFile, twoHoursAgo, twoHoursAgo);

    // Active smaller incomplete file from right now (300 bytes)
    const activeFile = path.join(blobsDir, "deadbeef.new.incomplete");
    fs.writeFileSync(activeFile, Buffer.alloc(300, 1));

    const sinceNow = Date.now() - 500;
    const activeInfo = inspectLocalHfModel("mlx-community/gemma-4-stale-test", {
      hfHome,
      sinceMs: sinceNow,
    });
    expect(activeInfo.status).toBe("partial");
    expect(activeInfo.completedWeightBytes).toBe(2000);
    expect(activeInfo.downloadedBytes).toBe(2300);

    // If sinceMs is strictly newer than both .incomplete files, only completedWeightBytes counts.
    const futureInfo = inspectLocalHfModel("mlx-community/gemma-4-stale-test", {
      hfHome,
      sinceMs: Date.now() + 60_000,
    });
    expect(futureInfo.status).toBe("partial");
    expect(futureInfo.completedWeightBytes).toBe(2000);
    expect(futureInfo.downloadedBytes).toBe(2000);
  });
});
