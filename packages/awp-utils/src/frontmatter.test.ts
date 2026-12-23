import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  parseDocument,
  stringifyDocument,
  parseWorkspaceFile,
  serializeWorkspaceFile,
  writeWorkspaceFile,
  getFrontmatterType,
  hasFrontmatter,
  decodeWorkspaceText,
} from "./frontmatter.js";

interface TestFM {
  awp: string;
  type: string;
  title?: string;
  tags?: string[];
}

describe("parseWorkspaceFile", () => {
  let root: string;
  beforeEach(async () => {
    root = join(tmpdir(), `awp-fm-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(root, { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("parses frontmatter and body", async () => {
    const path = join(root, "doc.md");
    await writeFile(path, "---\nawp: \"1.0.0\"\ntype: identity\ntitle: Hello\n---\n\nBody text.\n");
    const file = await parseWorkspaceFile<TestFM>(path);
    expect(file.frontmatter.type).toBe("identity");
    expect(file.frontmatter.title).toBe("Hello");
    expect(file.body.trim()).toBe("Body text.");
    expect(file.filePath).toBe(path);
  });

  it("returns empty body when only frontmatter", async () => {
    const path = join(root, "only.md");
    await writeFile(path, "---\nawp: \"1.0.0\"\ntype: x\n---\n");
    const file = await parseWorkspaceFile<TestFM>(path);
    expect(file.body.trim()).toBe("");
  });

  it("returns empty frontmatter when only body", async () => {
    const path = join(root, "body.md");
    await writeFile(path, "# Just a heading\n\nNo frontmatter here.\n");
    const file = await parseWorkspaceFile<TestFM>(path);
    expect(file.body).toContain("Just a heading");
    expect(file.frontmatter as unknown).toEqual({});
  });

  it("preserves unicode in body", async () => {
    const path = join(root, "uni.md");
    const body = "日本語テスト · café · 🚀\n";
    await writeFile(path, `---\nawp: "1.0.0"\ntype: x\n---\n\n${body}`);
    const file = await parseWorkspaceFile<TestFM>(path);
    expect(file.body).toContain("日本語");
    expect(file.body).toContain("🚀");
  });

  it("throws when file does not exist", async () => {
    await expect(parseWorkspaceFile(join(root, "missing.md"))).rejects.toThrow();
  });
});

describe("parseDocument (cache safety)", () => {
  it("does not leak mutations across reads of equal content", () => {
    // gray-matter caches by content and returns a shallow copy whose `data` is
    // shared with the cached entry. Mutating one parse must not corrupt a later
    // parse of an identical string — otherwise read-modify-write callers poison
    // the cache (e.g. a revoked list item reappearing on the next read).
    const doc = `---\ntype: org\nitems:\n  - a\n---\n\n# Body\n`;

    const first = parseDocument(doc);
    (first.data.items as string[]).push("b");
    first.data.extra = "mutated";

    const second = parseDocument(doc);
    expect(second.data.items).toEqual(["a"]);
    expect(second.data.extra).toBeUndefined();
  });

  it("parses frontmatter and body cleanly", () => {
    const { data, content } = parseDocument(`---\ntype: x\nn: 2\n---\n\n# Hi\n`);
    expect(data).toEqual({ type: "x", n: 2 });
    expect(content.trim()).toBe("# Hi");
  });

  it("handles empty frontmatter, CRLF line endings, BOM, and body horizontal rules", () => {
    expect(parseDocument("---\n---\nBody").data).toEqual({});
    expect(parseDocument("---\n---\nBody").content).toBe("Body");

    const crlf = "\uFEFF---\r\ntype: test\r\n---\r\nLine 1\r\n---\r\nLine 2\r\n";
    const parsed = parseDocument(crlf);
    expect(parsed.data).toEqual({ type: "test" });
    expect(parsed.content).toContain("Line 1");
    expect(parsed.content).toContain("Line 2");
  });

  it("accepts blank lines and a BOM before the opening fence", () => {
    const doc = "---\ntype: test\nn: 2\n---\n\n# Body\n\n---\n\nAfter a rule.\n";
    const expected = parseDocument(doc);
    expect(expected.data).toEqual({ type: "test", n: 2 });

    for (const prefix of ["\n", "\n\n\n", " \t\n  \n", "\uFEFF\n", "\uFEFF \n\n", "\r\n", "\r\n\r\n"]) {
      expect(parseDocument(prefix + doc), JSON.stringify(prefix)).toEqual(expected);
    }

    const crlf = "\r\n\r\n---\r\ntype: test\r\nn: 2\r\n---\r\nLine 1\r\n";
    expect(parseDocument(crlf)).toEqual({ data: { type: "test", n: 2 }, content: "Line 1\r\n" });

    expect(parseDocument("\n\n---\n---\nBody")).toEqual({ data: {}, content: "Body" });
    expect(parseDocument("\uFEFF\r\n---\r\n---\r\nBody")).toEqual({ data: {}, content: "Body" });
  });

  it("an indented fence does not open frontmatter", () => {
    for (const raw of ["  ---\na: 1\n---\nbody", "    ---\na: 1\n---\nbody", "\t---\na: 1\n---\nbody", "\n  ---\na: 1\n---\nbody"]) {
      expect(parseDocument(raw), JSON.stringify(raw)).toEqual({ data: {}, content: raw });
    }
  });

  it("only a fence at column 0 on its own line closes the block", () => {
    const doc = [
      "---",
      "title: a ---",
      "note: |",
      "  ---",
      "  still the note",
      "tags:",
      "  - x",
      "---",
      "body ---",
      "  ---",
      "end",
    ].join("\n");
    expect(parseDocument(doc)).toEqual({
      data: { title: "a ---", note: "---\nstill the note\n", tags: ["x"] },
      content: "body ---\n  ---\nend",
    });
    // CRLF and a fence with trailing spaces still close it
    expect(parseDocument("---\r\ntype: x\r\n---  \r\nbody")).toEqual({
      data: { type: "x" },
      content: "body",
    });
  });

  it("still reads a block that ends at an indented or attached fence, as before 0.12", () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["---\ntitle: t\n  ---\nbody\n", { title: "t" }, "body\n"],
      ["---\ntitle: t\n\t---\nbody\n", { title: "t" }, "body\n"],
      ["---\ntitle: t\n  ---\nbody\n\n---\n\nmore\n", { title: "t" }, "body\n\n---\n\nmore\n"],
      ["---\ntitle: t---\nbody\n", { title: "t" }, "body\n"],
    ];
    for (const [raw, data, content] of cases) {
      expect(parseDocument(raw), JSON.stringify(raw)).toEqual({ data, content });
    }
  });

  it("a body that opens with a rule stays body when the old rule finds no mapping either", () => {
    const bodies = [
      '---\nIntro ending in an em-dash---\nMore prose: with colon, and "quotes\n---\nbody\n',
      "---\nSome intro text\n  ---\nmore: [\n---\nbody\n",
      "---\n- a\n  ---\n: bad\n---\nbody\n",
      "---\nA line---\nkey: [unclosed\n---\n",
    ];
    for (const raw of bodies) {
      expect(parseDocument(raw), JSON.stringify(raw)).toEqual({ data: {}, content: raw });
    }
    // Neither rule finds a mapping and the old one's block is not YAML: still an error, as before
    expect(() => parseDocument("---\ntitle: [\n---\nbody\n")).toThrow();
  });

  it("a fenced block that is not a YAML mapping is body text and is kept", () => {
    for (const raw of [
      "\n---\nShopping list and private notes\nsecond line\n---\n\nrest of my notes\n",
      "---\nShopping list and private notes\nsecond line\n---\n\nrest of my notes\n",
      "---\n- a\n- b\n---\nbody\n",
      "---\n42\n---\nbody\n",
      "---\n# only a comment\n---\nbody\n",
      "\n\n---\n# Heading\n\nSome *prose* here\n\n---\nrest\n",
    ]) {
      const parsed = parseDocument(raw);
      expect(parsed, JSON.stringify(raw)).toEqual({ data: {}, content: raw });
      expect(stringifyDocument(parsed.content, parsed.data)).toBe(raw);
      // Adding frontmatter keeps every line of the original text
      const written = stringifyDocument(parsed.content, { type: "memory-daily" });
      expect(parseDocument(written)).toEqual({ data: { type: "memory-daily" }, content: raw });
    }
    expect(parseDocument("---\n\n---\nbody")).toEqual({ data: {}, content: "body" });
  });

  it("reads the same after a write, also when the body opens with a fenced block", () => {
    for (const raw of [
      "---\na: 1\n---\nbody\n",
      "\n\n---\na: 1\n---\n\nbody\n",
      "---\n---\n\n---\nk: v\n---\nbody",
      "---\n---\n---\nk: v\n---\nbody",
      "---\n---\n\n---\nk: [broken\n---\nbody",
      "\n---\nk: v\n---\nbody",
      "plain\n",
      "---\r\na: 1\r\n---\r\nb\r\nc\r\n",
      "---\na: 1\n---\n---\nk: v\n---\nbody",
    ]) {
      const first = parseDocument(raw);
      const written = stringifyDocument(first.content, first.data);
      expect(parseDocument(written), JSON.stringify(raw)).toEqual(first);
      expect(stringifyDocument(first.content, first.data)).toBe(written);
    }
    expect(parseDocument("---\n---\n\n---\nk: v\n---\nbody")).toEqual({
      data: {},
      content: "\n---\nk: v\n---\nbody",
    });
  });

  it("hasFrontmatter tells a frontmatter block from body text", () => {
    expect(hasFrontmatter("---\na: 1\n---\nbody")).toBe(true);
    expect(hasFrontmatter("\n---\n---\nbody")).toBe(true);
    expect(hasFrontmatter("Just notes.\n")).toBe(false);
    expect(hasFrontmatter("")).toBe(false);
    expect(hasFrontmatter("---\nprose\n---\nbody")).toBe(false);
    expect(hasFrontmatter("---\na: [broken\n---\nbody")).toBe(false);
  });

  it("decodeWorkspaceText rejects lossy content and keeps valid UTF-8", () => {
    const enc = new TextEncoder();
    expect(decodeWorkspaceText(enc.encode("\uFEFF---\ntitle: Grüße 日本語 🎉\n---\nbody"))).toBe(
      "---\ntitle: Grüße 日本語 🎉\n---\nbody"
    );
    expect(() => decodeWorkspaceText(Uint8Array.from([0x63, 0x61, 0x66, 0xe9]))).toThrow(/UTF-8/);
    expect(() => decodeWorkspaceText(enc.encode("abc\0def"))).toThrow(/NUL/);
  });

  it("rewriting a document with offset frontmatter starts it at byte 0 and keeps its content", () => {
    const { data, content } = parseDocument("\n\n---\ntype: test\ntitle: Kept\n---\n\nKept body.\n");
    expect(stringifyDocument(content, data)).toBe("---\ntype: test\ntitle: Kept\n---\n\nKept body.\n");
  });

  it("leaves a document without frontmatter untouched, leading whitespace included", () => {
    for (const raw of ["\n\nJust text.\n", "  indented text\n", "\n--- not a fence\n", "\ntext\n---\nmore\n---\n"]) {
      expect(parseDocument(raw)).toEqual({ data: {}, content: raw });
    }
  });

  it("round-trips via stringifyDocument without leaking mutations", () => {
    const raw = stringifyDocument("\n# Body\n", {
      type: "test",
      nested: { list: [1, 2] },
      ignored: undefined,
    });
    const first = parseDocument(raw);
    ((first.data.nested as { list: number[] }).list).push(3);

    const second = parseDocument(raw);
    expect((second.data.nested as { list: number[] }).list).toEqual([1, 2]);
    expect(second.data.ignored).toBeUndefined();
  });
});

describe("serializeWorkspaceFile", () => {
  it("round-trips parse → serialize → parse", async () => {
    const path = "x";
    const file = {
      frontmatter: { awp: "1.0.0", type: "test", tags: ["a", "b"] } as TestFM,
      body: "Hello.\n",
      filePath: path,
    };
    const out = serializeWorkspaceFile(file);
    expect(out).toContain("type: test");
    expect(out).toContain("Hello.");
    expect(out.startsWith("---")).toBe(true);
  });
});

describe("writeWorkspaceFile", () => {
  let root: string;
  beforeEach(async () => {
    root = join(tmpdir(), `awp-fmw-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(root, { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("writes a file that can be re-read", async () => {
    const path = join(root, "out.md");
    await writeWorkspaceFile<TestFM>({
      frontmatter: { awp: "1.0.0", type: "identity", title: "T" },
      body: "B\n",
      filePath: path,
    });
    const reread = await parseWorkspaceFile<TestFM>(path);
    expect(reread.frontmatter.type).toBe("identity");
    expect(reread.frontmatter.title).toBe("T");
    expect(reread.body.trim()).toBe("B");
  });
});

describe("getFrontmatterType", () => {
  it("returns the type when present and string", () => {
    expect(getFrontmatterType({ type: "identity" })).toBe("identity");
  });
  it("returns undefined when absent", () => {
    expect(getFrontmatterType({})).toBeUndefined();
  });
  it("returns undefined when not a string", () => {
    expect(getFrontmatterType({ type: 42 })).toBeUndefined();
    expect(getFrontmatterType({ type: null })).toBeUndefined();
  });
});
