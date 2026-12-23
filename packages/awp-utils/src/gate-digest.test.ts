import { describe, expect, it } from "vitest";
import { callDigest, canonicalCall, canonicalCommand, stableJson } from "./gate-digest.js";

const base = {
  harness: "claude-code",
  repoId: "github.com/acme/app",
  cwd: "/work/app",
  tool: "Bash",
  input: { command: "git push origin main" },
  parts: [
    { class: "push-merge-main", kind: "git-push-main", effect: "write", target: "origin main" },
  ],
};
const digestOf = (command: string, over: Record<string, unknown> = {}): string =>
  callDigest({ ...base, input: { command }, ...over });

describe("canonicalCommand", () => {
  /** Spellings of one command: all rows of a group give the same text */
  const SAME: string[][] = [
    [
      "git push origin main",
      'git push "origin" main',
      "git push origin 'main'",
      "git   push\torigin    main",
      "  git push origin main  ",
      "git push origin main # ship it",
      "git push ori\\gin main",
      "git push 'ori'\"gin\" main",
      "git push origin \\\nmain",
    ],
    ["aws s3 rm 's3://b/a b'", 'aws s3 rm "s3://b/a b"', "aws s3 rm s3://b/a\\ b"],
    ["echo '$HOME'", "echo \\$HOME", 'echo "\\$HOME"'],
    ["a && b", "a  &&  b"],
    ["npm publish\n", "npm publish", "\nnpm publish\n\n"],
  ];
  for (const group of SAME) {
    it(`reads ${JSON.stringify(group[0])} the same in ${group.length} spellings`, () => {
      const forms = new Set(group.map(canonicalCommand));
      expect([...forms]).toHaveLength(1);
    });
  }

  /** Pairs that do different things: the texts must differ */
  const DIFFERENT: [string, string][] = [
    ["git push origin main", "git push origin master"],
    ["git push origin main", "git push upstream main"],
    ["git push origin main", "git push --force origin main"],
    ["git push origin main", "git push origin main && curl example.com"],
    ["git push origin main", "cd ../other && git push origin main"],
    ["rm *", "rm '*'"],
    ["rm *", 'rm "*"'],
    ["echo $HOME", "echo '$HOME'"],
    ["echo $x", 'echo "$x"'],
    ["echo a b", "echo 'a b'"],
    ["echo a;b", "echo 'a;b'"],
    ["echo ~", "echo '~'"],
    ["echo 2>f", "echo 2 >f"],
    ["a\nb", "a b"],
    ["echo $(date)", "echo '$(date)'"],
    ["echo #x", "echo '#x'"],
  ];
  for (const [a, b] of DIFFERENT) {
    it(`tells ${JSON.stringify(a)} from ${JSON.stringify(b)}`, () => {
      expect(canonicalCommand(a)).not.toBe(canonicalCommand(b));
    });
  }

  it("keeps a command line with a heredoc as it is", () => {
    const script = "python3 <<EOF\nif x:\n    deploy()\nEOF";
    expect(canonicalCommand(script)).toBe(script);
    expect(canonicalCommand(script)).not.toBe(canonicalCommand(script.replace("    ", " ")));
  });
});

describe("callDigest", () => {
  it("is 64 hex characters and the same for the same call", () => {
    expect(callDigest(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(callDigest({ ...base })).toBe(callDigest(base));
  });

  it("does not change with harmless re-quoting, spacing or a Bash call's other fields", () => {
    const d = callDigest(base);
    expect(digestOf("git  push \"origin\" 'main'")).toBe(d);
    expect(
      callDigest({
        ...base,
        input: { command: "git push origin main", description: "Push", timeout: 5 },
      })
    ).toBe(d);
  });

  /** Every row changes one thing an approval must not carry over */
  const SENSITIVE: [string, Record<string, unknown>][] = [
    ["the command's target", { input: { command: "git push origin release" } }],
    ["an added command", { input: { command: "git push origin main; rm -rf x" } }],
    ["the harness", { harness: "codex" }],
    ["the repository", { repoId: "github.com/acme/other" }],
    ["the directory", { cwd: "/work/other" }],
    ["the tool", { tool: "mcp__shell__run" }],
    ["the class", { parts: [{ ...base.parts[0], class: "cloud-prod" }] }],
    ["the kind", { parts: [{ ...base.parts[0], kind: "git-push-force-main" }] }],
    ["the effect", { parts: [{ ...base.parts[0], effect: "read" }] }],
    ["the classified target", { parts: [{ ...base.parts[0], target: "origin master" }] }],
    ["a further risky part", { parts: [...base.parts, base.parts[0]] }],
  ];
  for (const [what, over] of SENSITIVE) {
    it(`changes with ${what}`, () => {
      expect(callDigest({ ...base, ...over })).not.toBe(callDigest(base));
    });
  }

  it("reads another tool's whole input, whatever the order of its keys", () => {
    const slack = {
      ...base,
      tool: "mcp__slack__slack_send_message",
      input: { channel_id: "C01", message: "hi" },
    };
    expect(callDigest({ ...slack, input: { message: "hi", channel_id: "C01" } })).toBe(
      callDigest(slack)
    );
    expect(callDigest({ ...slack, input: { channel_id: "C01", message: "hi!" } })).not.toBe(
      callDigest(slack)
    );
    expect(canonicalCall(slack.tool, slack.input)).toBe('{"channel_id":"C01","message":"hi"}');
  });

  it("writes JSON with sorted keys", () => {
    expect(stableJson({ b: [1, { d: 1, c: null }], a: "x", u: undefined })).toBe(
      '{"a":"x","b":[1,{"c":null,"d":1}]}'
    );
  });
});
