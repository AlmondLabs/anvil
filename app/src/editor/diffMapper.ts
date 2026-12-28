import { Fragment, Slice, type Mark, type Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { DocumentBlock } from "../../../shared/types.ts";

export type DiffOp =
  | { kind: "equal"; text: string }
  | { kind: "delete"; text: string }
  | { kind: "insert"; text: string };

export interface MappedDiffHunk {
  kind: "delete" | "insert";
  fromOffset: number;
  toOffset: number;
  text: string;
}

export function tokenizeForDiff(text: string): string[] {
  return text.match(/\s+|[A-Za-z0-9'’_-]+|[^\sA-Za-z0-9'’_-]+/g) ?? [];
}

function mergeOps(ops: DiffOp[]): DiffOp[] {
  const merged: DiffOp[] = [];
  for (const op of ops) {
    if (!op.text) continue;
    const last = merged[merged.length - 1];
    if (last && last.kind === op.kind) {
      last.text += op.text;
    } else {
      merged.push({ ...op });
    }
  }
  return merged;
}

export function computeWordDiff(before: string, after: string): DiffOp[] {
  if (before === after) {
    return before ? [{ kind: "equal", text: before }] : [];
  }
  const a = tokenizeForDiff(before);
  const b = tokenizeForDiff(after);

  let prefixLen = 0;
  while (
    prefixLen < a.length &&
    prefixLen < b.length &&
    a[prefixLen] === b[prefixLen]
  ) {
    prefixLen += 1;
  }

  let aEnd = a.length;
  let bEnd = b.length;
  while (
    aEnd > prefixLen &&
    bEnd > prefixLen &&
    a[aEnd - 1] === b[bEnd - 1]
  ) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const ops: DiffOp[] = [];
  if (prefixLen > 0) {
    ops.push({ kind: "equal", text: a.slice(0, prefixLen).join("") });
  }

  const midA = a.slice(prefixLen, aEnd);
  const midB = b.slice(prefixLen, bEnd);

  if (midA.length === 0 && midB.length > 0) {
    ops.push({ kind: "insert", text: midB.join("") });
  } else if (midB.length === 0 && midA.length > 0) {
    ops.push({ kind: "delete", text: midA.join("") });
  } else if (midA.length * midB.length > 16000) {
    // Guard against quadratic DP blowup on very large blocks.
    ops.push({ kind: "delete", text: midA.join("") });
    ops.push({ kind: "insert", text: midB.join("") });
  } else if (midA.length > 0 && midB.length > 0) {
    const m = midA.length;
    const n = midB.length;
    const dp = new Uint16Array((m + 1) * (n + 1));
    const idx = (i: number, j: number) => i * (n + 1) + j;

    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[idx(i, j)] = dp[idx(i + 1, j + 1)] + 1;
        } else {
          const down = dp[idx(i + 1, j)];
          const right = dp[idx(i, j + 1)];
          dp[idx(i, j)] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: "equal", text: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[idx(i + 1, j)] >= dp[idx(i, j + 1)]) {
        ops.push({ kind: "delete", text: midA[i] });
        i += 1;
      } else {
        ops.push({ kind: "insert", text: midB[j] });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: "delete", text: midA[i] });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: "insert", text: midB[j] });
      j += 1;
    }
  }

  if (aEnd < a.length) {
    ops.push({ kind: "equal", text: a.slice(aEnd).join("") });
  }

  return mergeOps(ops);
}

export interface TextOffsetMap {
  text: string;
  offsetToPos: number[];
  endPos: number;
}

export function buildTextOffsetMap(
  doc: PMNode,
  from: number,
  to: number,
): TextOffsetMap {
  const safeFrom = Math.max(0, Math.min(from, doc.content.size));
  const safeTo = Math.max(safeFrom, Math.min(to, doc.content.size));
  let text = "";
  const offsetToPos: number[] = [];

  doc.nodesBetween(safeFrom, safeTo, (node, pos) => {
    if (!node.isText || !node.text) return true;
    const nodeStart = pos;
    const nodeEnd = pos + node.text.length;
    const sliceStart = Math.max(0, safeFrom - nodeStart);
    const sliceEnd = Math.min(node.text.length, safeTo - nodeStart);
    if (sliceEnd <= sliceStart || nodeEnd <= safeFrom || nodeStart >= safeTo) {
      return false;
    }
    const chunk = node.text.slice(sliceStart, sliceEnd);
    text += chunk;
    for (let i = sliceStart; i < sliceEnd; i += 1) {
      offsetToPos.push(nodeStart + i);
    }
    return false;
  });

  return { text, offsetToPos, endPos: safeTo };
}

function posForOffset(map: TextOffsetMap, offset: number, fallbackFrom: number): number {
  if (offset < map.offsetToPos.length) {
    return map.offsetToPos[offset];
  }
  if (map.offsetToPos.length > 0) {
    return map.offsetToPos[map.offsetToPos.length - 1] + 1;
  }
  return fallbackFrom;
}

function contiguousRanges(
  offsetToPos: number[],
  fromOffset: number,
  toOffset: number,
): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  if (toOffset <= fromOffset) return ranges;

  let start = offsetToPos[fromOffset];
  let prev = start;
  for (let i = fromOffset + 1; i < toOffset; i += 1) {
    const cur = offsetToPos[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push({ from: start, to: prev + 1 });
      start = cur;
      prev = cur;
    }
  }
  ranges.push({ from: start, to: prev + 1 });
  return ranges;
}

function hasLinkMark(marks: readonly Mark[], href?: unknown): boolean {
  return marks.some(
    (m) => m.type.name === "link" && (href === undefined || m.attrs?.href === href),
  );
}

function resolveInsertionMarks(
  doc: PMNode,
  pos: number,
  rangeFrom: number,
  rangeTo: number,
): readonly Mark[] {
  const clamped = Math.max(rangeFrom, Math.min(pos, rangeTo));
  const $pos = doc.resolve(clamped);
  const beforeMarks = $pos.nodeBefore?.marks ?? [];
  const afterMarks = $pos.nodeAfter?.marks ?? [];

  // Inherit marks active at the insertion point, but prevent link marks from bleeding at boundaries.
  if (beforeMarks.length > 0) {
    return beforeMarks.filter((mark) => {
      if (mark.type.name !== "link") return true;
      // Only keep link mark when inserting strictly inside a link (both sides share it).
      return hasLinkMark(afterMarks, mark.attrs?.href);
    });
  }

  return afterMarks.filter((mark) => mark.type.name !== "link");
}

function opsToHunks(ops: DiffOp[]): MappedDiffHunk[] {
  const hunks: MappedDiffHunk[] = [];
  let offset = 0;
  for (const op of ops) {
    if (op.kind === "equal") {
      offset += op.text.length;
    } else if (op.kind === "delete") {
      hunks.push({
        kind: "delete",
        fromOffset: offset,
        toOffset: offset + op.text.length,
        text: op.text,
      });
      offset += op.text.length;
    } else {
      hunks.push({
        kind: "insert",
        fromOffset: offset,
        toOffset: offset,
        text: op.text,
      });
    }
  }
  return hunks;
}

function isSameTextblockRange(doc: PMNode, from: number, to: number): boolean {
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  return $from.parent.isTextblock && $from.sameParent($to);
}

export function buildDiffDecorations(
  doc: PMNode,
  from: number,
  to: number,
  replacementText: string,
): DecorationSet {
  const safeFrom = Math.max(0, Math.min(from, doc.content.size));
  const safeTo = Math.max(safeFrom, Math.min(to, doc.content.size));
  const decorations: Decoration[] = [];

  // Subtle highlight on the active textblock(s) containing the previewed diff
  doc.nodesBetween(safeFrom, safeTo, (node, pos) => {
    if (node.isTextblock) {
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, { class: "anvil-diff-block" }),
      );
      return false;
    }
    return true;
  });

  if (!isSameTextblockRange(doc, safeFrom, safeTo)) {
    const map = buildTextOffsetMap(doc, safeFrom, safeTo);
    if (map.offsetToPos.length > 0) {
      const ranges = contiguousRanges(map.offsetToPos, 0, map.offsetToPos.length);
      for (const r of ranges) {
        decorations.push(
          Decoration.inline(r.from, r.to, { class: "anvil-diff-del" }),
        );
      }
    }
    decorations.push(
      Decoration.widget(
        safeTo,
        () => {
          const span = document.createElement("span");
          span.className = "anvil-diff-ins";
          span.setAttribute("contenteditable", "false");
          span.style.whiteSpace = "pre-wrap";
          span.textContent = replacementText;
          return span;
        },
        { side: 1, key: `diff-ins-multi-${safeTo}-${replacementText.length}` },
      ),
    );
    return DecorationSet.create(doc, decorations);
  }

  const map = buildTextOffsetMap(doc, safeFrom, safeTo);
  const ops = computeWordDiff(map.text, replacementText);
  const hunks = opsToHunks(ops);

  for (let idx = 0; idx < hunks.length; idx += 1) {
    const hunk = hunks[idx];
    if (hunk.kind === "delete") {
      const ranges = contiguousRanges(map.offsetToPos, hunk.fromOffset, hunk.toOffset);
      for (const r of ranges) {
        decorations.push(
          Decoration.inline(r.from, r.to, { class: "anvil-diff-del" }),
        );
      }
    } else {
      const insertPos = posForOffset(map, hunk.fromOffset, safeFrom);
      const text = hunk.text;
      decorations.push(
        Decoration.widget(
          insertPos,
          () => {
            const span = document.createElement("span");
            span.className = "anvil-diff-ins";
            span.setAttribute("contenteditable", "false");
            span.textContent = text;
            return span;
          },
          { side: 1, key: `diff-ins-${idx}-${insertPos}-${text.length}` },
        ),
      );
    }
  }

  return DecorationSet.create(doc, decorations);
}

export function applyMarkPreservingDiff(
  tr: Transaction,
  from: number,
  to: number,
  replacementText: string,
): Transaction {
  const doc = tr.doc;
  const safeFrom = Math.max(0, Math.min(from, doc.content.size));
  const safeTo = Math.max(safeFrom, Math.min(to, doc.content.size));

  if (!isSameTextblockRange(doc, safeFrom, safeTo)) {
    const paragraphType = doc.type.schema.nodes.paragraph;
    if (!paragraphType) {
      return tr.insertText(replacementText, safeFrom, safeTo);
    }
    const lines = replacementText
      .replace(/\r/g, "")
      .split(/\n+/)
      .map((line) => line.trim())
      .filter((line, idx, arr) => line.length > 0 || arr.length === 1);
    const nodes = lines.map((line) =>
      paragraphType.create(
        null,
        line ? doc.type.schema.text(line) : undefined,
      ),
    );
    return tr.replace(safeFrom, safeTo, new Slice(Fragment.from(nodes), 1, 1));
  }

  const map = buildTextOffsetMap(doc, safeFrom, safeTo);
  if (map.text === replacementText) return tr;

  const ops = computeWordDiff(map.text, replacementText);
  const hunks = opsToHunks(ops);

  // Apply hunks right-to-left so earlier offsets remain valid without shifting.
  for (let idx = hunks.length - 1; idx >= 0; idx -= 1) {
    const hunk = hunks[idx];
    if (hunk.kind === "insert") {
      const insertPos = posForOffset(map, hunk.fromOffset, safeFrom);
      const marks = resolveInsertionMarks(doc, insertPos, safeFrom, safeTo);
      const textNode = doc.type.schema.text(hunk.text, marks);
      tr.insert(insertPos, textNode);
    } else {
      const ranges = contiguousRanges(map.offsetToPos, hunk.fromOffset, hunk.toOffset);
      for (let rIdx = ranges.length - 1; rIdx >= 0; rIdx -= 1) {
        tr.delete(ranges[rIdx].from, ranges[rIdx].to);
      }
    }
  }

  return tr;
}

export function findActiveBlockIndex(doc: PMNode, pos: number): number {
  let blockIndex = 0;
  let found = -1;
  doc.descendants((node, nodePos) => {
    if (found !== -1) return false;
    if (node.isTextblock) {
      if (pos >= nodePos && pos <= nodePos + node.nodeSize) {
        found = blockIndex;
        return false;
      }
      blockIndex += 1;
      return false;
    }
    return true;
  });
  return found;
}

export function extractDocumentBlocks(doc: PMNode): DocumentBlock[] {
  const blocks: DocumentBlock[] = [];
  let blockIndex = 0;
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      blocks.push({
        blockIndex,
        type: node.type.name,
        text: node.textContent,
        from: pos + 1,
        to: pos + node.nodeSize - 1,
      });
      blockIndex += 1;
      return false;
    }
    return true;
  });
  return blocks;
}

export function findTextRangeInDoc(
  doc: PMNode,
  needle: string,
): { from: number; to: number; matchedText: string } | null {
  const trimmed = needle.trim();
  if (!trimmed) return null;

  const blocks = extractDocumentBlocks(doc);

  // Pass 1: exact substring match inside a textblock.
  for (const block of blocks) {
    const map = buildTextOffsetMap(doc, block.from, block.to);
    const idx = map.text.indexOf(trimmed);
    if (idx !== -1) {
      const from = map.offsetToPos[idx];
      const to = map.offsetToPos[idx + trimmed.length - 1] + 1;
      return { from, to, matchedText: map.text.slice(idx, idx + trimmed.length) };
    }
  }

  // Pass 2: flexible whitespace match inside a textblock.
  const escapedTokens = trimmed
    .split(/\s+/)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const flexRegex = new RegExp(escapedTokens.join("\\s+"));
  for (const block of blocks) {
    const map = buildTextOffsetMap(doc, block.from, block.to);
    const match = flexRegex.exec(map.text);
    if (match && match[0].length > 0) {
      const idx = match.index;
      const len = match[0].length;
      const from = map.offsetToPos[idx];
      const to = map.offsetToPos[idx + len - 1] + 1;
      return { from, to, matchedText: match[0] };
    }
  }

  return null;
}
