import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import {
  createFitImagesExtension,
  fitImage,
} from "@earendil-works/pi-durable/images/fit";
import { createPiImages } from "@earendil-works/pi-durable/images/pi-images";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import {
  imageLimits,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";

const here = path.dirname(fileURLToPath(import.meta.url));

let processorPromise: Promise<ImageProcessor | null> | null = null;

function findBundledWasmPath(): string | null {
  const candidates = [
    path.join(here, "pi-images.wasm"),
    path.resolve(here, "../node_modules/@earendil-works/pi-images/pi-images.wasm"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function getAnvilImageProcessor(): Promise<ImageProcessor | null> {
  if (!processorPromise) {
    processorPromise = (async () => {
      try {
        const wasmPath = findBundledWasmPath();
        if (wasmPath) {
          const bytes = fs.readFileSync(wasmPath);
          const module = await WebAssembly.compile(bytes);
          return createPiImages(module, { idleMs: 15_000 });
        }
        return await createNodePiImages({ worker: true, idleMs: 30_000 });
      } catch {
        return null;
      }
    })();
  }
  return processorPromise;
}

export async function createAnvilFitImagesExtension() {
  const processor = await getAnvilImageProcessor();
  if (!processor) return null;
  return createFitImagesExtension(processor);
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

export async function prepareDraftImage(
  filePath: string,
  model?: Model<Api>,
): Promise<{ image: ImageContent; notes: readonly string[] } | { note: string }> {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = MIME_BY_EXT[ext] ?? "application/octet-stream";
  const bytes = new Uint8Array(fs.readFileSync(filePath));
  const processor = await getAnvilImageProcessor();
  if (!processor) {
    return {
      image: {
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType,
      },
      notes: ["Image processor unavailable; sent raw asset."],
    };
  }
  const fitted = await fitImage(bytes, mimeType, imageLimits(model), processor);
  if (fitted.kind === "omitted") {
    return { note: fitted.note };
  }
  return { image: fitted.image, notes: fitted.notes };
}
