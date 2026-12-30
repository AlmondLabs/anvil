import { describe, expect, test } from "bun:test";
import {
  SLASH_COMMANDS,
  detectSlashTrigger,
  filterSlashCommands,
} from "../app/src/editor/SlashCommandExtension.ts";

describe("detectSlashTrigger", () => {
  test("triggers on / at start of block", () => {
    expect(detectSlashTrigger("/", 1, false)).toEqual({
      from: 1,
      to: 2,
      query: "",
    });
    expect(detectSlashTrigger("/h1", 5, false)).toEqual({
      from: 5,
      to: 8,
      query: "h1",
    });
  });

  test("triggers after whitespace", () => {
    expect(detectSlashTrigger("Hello /quote", 1, false)).toEqual({
      from: 7,
      to: 13,
      query: "quote",
    });
    expect(detectSlashTrigger("First line\n/img", 1, false)).toEqual({
      from: 12,
      to: 16,
      query: "img",
    });
    expect(detectSlashTrigger("Tab\t/", 10, false)).toEqual({
      from: 14,
      to: 15,
      query: "",
    });
  });

  test("rejects URLs, mid-word slashes, and nested slashes", () => {
    expect(detectSlashTrigger("https://example.com/foo", 1, false)).toBeNull();
    expect(detectSlashTrigger("foo/bar", 1, false)).toBeNull();
    expect(detectSlashTrigger("//comment", 1, false)).toBeNull();
    expect(detectSlashTrigger("/a/b", 1, false)).toBeNull();
  });

  test("rejects inside code blocks and space-terminated queries", () => {
    expect(detectSlashTrigger("/", 1, true)).toBeNull();
    expect(detectSlashTrigger("/heading", 1, true)).toBeNull();
    expect(detectSlashTrigger("/h1 ", 1, false)).toBeNull();
    expect(detectSlashTrigger("/heading two", 1, false)).toBeNull();
  });
});

describe("filterSlashCommands", () => {
  test("returns all commands when query is empty or whitespace", () => {
    expect(filterSlashCommands(SLASH_COMMANDS, "")).toHaveLength(SLASH_COMMANDS.length);
    expect(filterSlashCommands(SLASH_COMMANDS, "   ")).toHaveLength(SLASH_COMMANDS.length);
  });

  test("matches exact and prefix aliases first", () => {
    expect(filterSlashCommands(SLASH_COMMANDS, "h1")[0]?.id).toBe("heading1");
    expect(filterSlashCommands(SLASH_COMMANDS, "h2")[0]?.id).toBe("heading2");
    expect(filterSlashCommands(SLASH_COMMANDS, "bul")[0]?.id).toBe("bulletList");
    expect(filterSlashCommands(SLASH_COMMANDS, "ol")[0]?.id).toBe("orderedList");
    expect(filterSlashCommands(SLASH_COMMANDS, "quo")[0]?.id).toBe("blockquote");
    expect(filterSlashCommands(SLASH_COMMANDS, "code")[0]?.id).toBe("codeBlock");
    expect(filterSlashCommands(SLASH_COMMANDS, "hr")[0]?.id).toBe("horizontalRule");
    expect(filterSlashCommands(SLASH_COMMANDS, "img")[0]?.id).toBe("image");
    expect(filterSlashCommands(SLASH_COMMANDS, "ai")[0]?.id).toBe("askAi");
  });

  test("returns empty array for non-matching query", () => {
    expect(filterSlashCommands(SLASH_COMMANDS, "zzzz-no-match")).toEqual([]);
  });
});
