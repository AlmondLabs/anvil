import { describe, expect, it } from "bun:test";
import { EntitySaveQueue } from "../app/src/saveQueue.ts";

describe("EntitySaveQueue", () => {
  it("merges rapid field patches for the same entity without dropping earlier fields", async () => {
    const saved: Array<{ key: string; patch: Record<string, unknown> }> = [];
    const queue = new EntitySaveQueue();

    queue.enqueue(
      "draft:p1",
      { title: "Updated Title" },
      async (merged) => {
        saved.push({ key: "draft:p1", patch: merged });
      },
      50,
    );
    queue.enqueue(
      "draft:p1",
      { markdown: "Updated body text." },
      async (merged) => {
        saved.push({ key: "draft:p1", patch: merged });
      },
      50,
    );

    expect(queue.hasPending()).toBe(true);
    await queue.flushAll();
    expect(queue.hasPending()).toBe(false);
    expect(saved).toHaveLength(1);
    expect(saved[0].patch).toEqual({
      title: "Updated Title",
      markdown: "Updated body text.",
    });
  });

  it("isolates entities independently and cancels deleted entity saves", async () => {
    const saved: string[] = [];
    const queue = new EntitySaveQueue();

    queue.enqueue(
      "draft:keep",
      { markdown: "keep" },
      async (merged) => {
        saved.push(`keep:${String(merged.markdown)}`);
      },
      100,
    );
    queue.enqueue(
      "note:proj:del",
      { markdown: "deleted" },
      async () => {
        saved.push("deleted");
      },
      100,
    );

    queue.cancelPrefix("note:proj:");
    await queue.flushAll();
    expect(saved).toEqual(["keep:keep"]);
  });

  it("flushes pending saves with keepalive=true on best-effort unload flush", async () => {
    const calls: Array<{ keepalive?: boolean; value: unknown }> = [];
    const queue = new EntitySaveQueue();

    queue.enqueue(
      "context:p1",
      { contextPack: "saved-on-unload" },
      async (merged, keepalive) => {
        calls.push({ keepalive, value: merged.contextPack });
      },
      5000,
    );

    queue.flushAllBestEffort();
    expect(queue.hasPending()).toBe(false);
    await Promise.resolve();
    expect(calls).toEqual([{ keepalive: true, value: "saved-on-unload" }]);
  });
});
