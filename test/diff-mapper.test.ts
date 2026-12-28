import { describe, expect, it } from "bun:test";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import {
  applyMarkPreservingDiff,
  computeWordDiff,
  extractDocumentBlocks,
  findActiveBlockIndex,
  findTextRangeInDoc,
} from "../app/src/editor/diffMapper.ts";

const testSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      toDOM: () => ["p", 0],
    },
    heading: {
      group: "block",
      content: "inline*",
      attrs: { level: { default: 2 } },
      toDOM: (node) => [`h${node.attrs.level}`, 0],
    },
    blockquote: {
      group: "block",
      content: "block+",
      toDOM: () => ["blockquote", 0],
    },
    bulletList: {
      group: "block",
      content: "listItem+",
      toDOM: () => ["ul", 0],
    },
    listItem: {
      content: "paragraph+",
      toDOM: () => ["li", 0],
    },
    image: {
      group: "block",
      atom: true,
      toDOM: () => ["img"],
    },
    text: { group: "inline" },
    hardBreak: {
      inline: true,
      group: "inline",
      selectable: false,
      toDOM: () => ["br"],
    },
  },
  marks: {
    bold: { toDOM: () => ["strong", 0] },
    link: {
      attrs: { href: {} },
      toDOM: (mark) => ["a", { href: mark.attrs.href }, 0],
    },
  },
});

describe("diffMapper", () => {
  it("computes minimal word-level diffs", () => {
    const ops = computeWordDiff(
      "Writers want very fast momentum.",
      "Writers want crisp momentum.",
    );
    expect(ops.some((o) => o.kind === "equal" && o.text.includes("Writers want"))).toBe(true);
    expect(ops.some((o) => o.kind === "delete" && o.text.includes("very fast"))).toBe(true);
    expect(ops.some((o) => o.kind === "insert" && o.text.includes("crisp"))).toBe(true);
  });

  it("preserves inline link marks, bold marks, and prevents link bleeding at boundaries", () => {
    const linkMark = testSchema.marks.link.create({ href: "https://example.com" });
    const boldMark = testSchema.marks.bold.create();

    const doc = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [
        testSchema.text("Read "),
        testSchema.text("this guide", [linkMark]),
        testSchema.text(" for "),
        testSchema.text("fast", [boldMark]),
        testSchema.text(" tips."),
      ]),
    ]);

    const state = EditorState.create({ doc });
    const from = 1;
    const to = doc.content.size - 1;
    const tr = applyMarkPreservingDiff(
      state.tr,
      from,
      to,
      "Read this guide carefully for crisp tips.",
    );
    const nextDoc = tr.doc;
    expect(nextDoc.textContent).toBe("Read this guide carefully for crisp tips.");

    // Verify "this guide" still has the link mark AND " carefully" does NOT bleed the link mark
    let linkText = "";
    let carefullyHasLink = false;
    nextDoc.descendants((node) => {
      if (!node.isText || !node.text) return;
      const hasLink = node.marks.some((m) => m.type.name === "link");
      if (hasLink) linkText += node.text;
      if (node.text.includes("carefully") && hasLink) {
        carefullyHasLink = true;
      }
    });
    expect(linkText).toBe("this guide");
    expect(carefullyHasLink).toBe(false);
  });

  it("keeps hardBreak inline leaf nodes intact inside a diff region", () => {
    const doc = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [
        testSchema.text("First old line"),
        testSchema.node("hardBreak"),
        testSchema.text("Second line"),
      ]),
    ]);

    const state = EditorState.create({ doc });
    const tr = applyMarkPreservingDiff(
      state.tr,
      1,
      doc.content.size - 1,
      "First new lineSecond line",
    );

    let hardBreaks = 0;
    tr.doc.descendants((node) => {
      if (node.type.name === "hardBreak") hardBreaks += 1;
    });
    expect(hardBreaks).toBe(1);
    expect(tr.doc.textContent).toContain("First new line");
    expect(tr.doc.textContent).toContain("Second line");
  });

  it("extracts document blocks and locates exact or flexible-whitespace ranges", () => {
    const doc = testSchema.node("doc", null, [
      testSchema.node("heading", { level: 2 }, [testSchema.text("Intro")]),
      testSchema.node("paragraph", null, [testSchema.text("First   draft sentence.")]),
    ]);

    const blocks = extractDocumentBlocks(doc);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe("heading");
    expect(blocks[1].text).toBe("First   draft sentence.");

    const found = findTextRangeInDoc(doc, "First draft sentence.");
    expect(found).not.toBeNull();
    expect(found?.matchedText).toBe("First   draft sentence.");
  });

  it("matches findActiveBlockIndex with extractDocumentBlocks across lists, blockquotes, and images", () => {
    const doc = testSchema.node("doc", null, [
      testSchema.node("heading", { level: 2 }, [testSchema.text("Title")]),
      testSchema.node("bulletList", null, [
        testSchema.node("listItem", null, [
          testSchema.node("paragraph", null, [testSchema.text("Item one")]),
        ]),
        testSchema.node("listItem", null, [
          testSchema.node("paragraph", null, [testSchema.text("Item two")]),
        ]),
      ]),
      testSchema.node("image"),
      testSchema.node("blockquote", null, [
        testSchema.node("paragraph", null, [testSchema.text("Quoted line")]),
      ]),
      testSchema.node("paragraph", null, [testSchema.text("Tail paragraph")]),
    ]);

    const blocks = extractDocumentBlocks(doc);
    expect(blocks.map((b) => b.text)).toEqual([
      "Title",
      "Item one",
      "Item two",
      "Quoted line",
      "Tail paragraph",
    ]);

    for (const block of blocks) {
      expect(findActiveBlockIndex(doc, block.from)).toBe(block.blockIndex);
      expect(findActiveBlockIndex(doc, block.to)).toBe(block.blockIndex);
    }
  });

  it("replaces multi-paragraph selections cleanly without collapsing newlines into one block", () => {
    const doc = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [testSchema.text("First old para.")]),
      testSchema.node("paragraph", null, [testSchema.text("Second old para.")]),
    ]);
    const state = EditorState.create({ doc });
    const tr = applyMarkPreservingDiff(
      state.tr,
      1,
      doc.content.size - 1,
      "Rewritten one.\n\nRewritten two.",
    );
    const blocks = extractDocumentBlocks(tr.doc);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].text).toBe("Rewritten one.");
    expect(blocks[1].text).toBe("Rewritten two.");
  });
});
