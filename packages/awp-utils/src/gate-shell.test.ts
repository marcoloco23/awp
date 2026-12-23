import { describe, it, expect } from "vitest";
import { parseArgs, parseShellCommands } from "./gate-shell.js";

/** The commands a line would start, each as its words joined by one space */
function commands(source: string): string[] {
  return parseShellCommands(source).map((c) => c.argv.join(" "));
}

describe("parseShellCommands", () => {
  it.each<[string, string[]]>([
    ["git status", ["git status"]],
    [
      "git add -A && git commit -m wip; git push | cat",
      ["git add -A", "git commit -m wip", "git push", "cat"],
    ],
    ["a || b & c", ["a", "b", "c"]],
    ["cd infra && terraform apply", ["cd infra", "terraform apply"]],
    ["(cd infra; terraform plan)", ["cd infra", "terraform plan"]],
    ["{ git push; }", ["git push", "}"]],
    ["if true; then git push; else echo no; fi", ["true", "git push", "echo no", "fi"]],
    ["echo one\necho two", ["echo one", "echo two"]],
    ["git push \\\n  origin main", ["git push origin main"]],
  ])("splits %j", (source, expected) => {
    expect(commands(source)).toEqual(expected);
  });

  it.each<[string, string[]]>([
    ['echo "aws s3 rm s3://b"', ["echo aws s3 rm s3://b"]],
    ["grep -r 'gh pr merge' .", ["grep -r gh pr merge ."]],
    [
      'git commit -m "run; git push origin main && done"',
      ["git commit -m run; git push origin main && done"],
    ],
    ["echo a\\ b 'c d' \"e f\"", ["echo a b c d e f"]],
    ["echo $'it\\'s' \"\" x", ["echo it's  x"]],
    ["echo hi # git push origin main", ["echo hi"]],
  ])("keeps quoted text and comments out of the command list: %j", (source, expected) => {
    expect(commands(source)).toEqual(expected);
  });

  it("drops redirections and their targets", () => {
    expect(commands("npm test > out.log 2>&1")).toEqual(["npm test"]);
    expect(commands("npm test 2>/dev/null >> log &> all")).toEqual(["npm test"]);
    expect(commands("sort < in.txt")).toEqual(["sort"]);
    expect(commands("cat <<< 'git push'")).toEqual(["cat"]);
  });

  it("does not read a heredoc body as commands", () => {
    const source = "cat > notes.md <<'EOF'\ngit push origin main\naws s3 rm s3://b\nEOF\necho done";
    expect(commands(source)).toEqual(["cat", "echo done"]);
    expect(commands("cat <<-EOF | wc -l\n\tgh pr merge 1\n\tEOF\nls")).toEqual([
      "cat",
      "wc -l",
      "ls",
    ]);
  });

  it("reads a heredoc that a shell runs", () => {
    expect(commands("bash <<'EOF'\naws s3 rm s3://b\nEOF")).toEqual(["aws s3 rm s3://b"]);
  });

  it("reads commands inside substitutions, before the command that uses them", () => {
    expect(commands('echo "$(git push origin main)"')).toEqual([
      "git push origin main",
      "echo $(git push origin main)",
    ]);
    expect(commands("x=`aws s3 ls`")).toEqual(["aws s3 ls"]);
    expect(commands("diff <(kubectl get pods) old.txt")).toEqual([
      "kubectl get pods",
      "diff old.txt",
    ]);
  });

  it("keeps a heredoc inside a substitution out of the command list", () => {
    const source = "git commit -m \"$(cat <<'EOF'\nMention git push origin main here\nEOF\n)\"";
    expect(commands(source).filter((c) => c.startsWith("git push"))).toEqual([]);
  });

  it.each<[string, string]>([
    ["sudo -u deploy aws s3 ls", "aws s3 ls"],
    ["env FOO=1 BAR=2 aws s3 ls", "aws s3 ls"],
    ["time nice -n 5 terraform plan", "terraform plan"],
    ["timeout 30 kubectl get pods", "kubectl get pods"],
    ["npx -y vercel --prod", "vercel --prod"],
    ["pnpm exec wrangler deploy", "wrangler deploy"],
    ["doppler run -- npm run deploy", "npm run deploy"],
    ["aws-vault exec prod -- aws s3 ls", "aws s3 ls"],
    ["bash -lc 'gh pr merge 3'", "gh pr merge 3"],
    ['sh -c "cd x && git push"', "cd x"],
    ['eval "npm publish"', "npm publish"],
    ["xargs -n 1 gh pr merge", "gh pr merge"],
  ])("looks through the wrapper in %j", (source, expected) => {
    expect(commands(source)[0]).toBe(expected);
  });

  it("collects the assignments in front of a command", () => {
    const [cmd] = parseShellCommands("AWS_PROFILE=personal AWS_REGION=eu-west-1 aws s3 ls");
    expect(cmd.program).toBe("aws");
    expect(cmd.env).toEqual({ AWS_PROFILE: "personal", AWS_REGION: "eu-west-1" });
    expect(parseShellCommands("aws-vault exec prod -- aws s3 ls")[0].env.AWS_PROFILE).toBe("prod");
    expect(parseShellCommands("FOO=bar")).toEqual([]);
  });

  it("names the script an interpreter runs", () => {
    const [node] = parseShellCommands("node --env-file .env packages/cli/dist/index.js run --x");
    expect(node).toMatchObject({
      program: "index.js",
      interpreter: "node",
      argv: ["packages/cli/dist/index.js", "run", "--x"],
    });
    expect(parseShellCommands("bash scripts/deploy.sh prod")[0]).toMatchObject({
      program: "deploy.sh",
      interpreter: "bash",
    });
    expect(parseShellCommands("python3 -m twine upload dist/*")[0]).toMatchObject({
      program: "twine",
    });
    expect(parseShellCommands('node -e "console.log(1)"')[0]).toMatchObject({
      program: "node",
      inline: "console.log(1)",
    });
    expect(parseShellCommands("python3 - <<'EOF'\nimport os\nEOF")[0]).toMatchObject({
      program: "python3",
      inline: "import os",
    });
  });

  it("never throws on broken input", () => {
    for (const source of [
      "'unterminated",
      '"open $(',
      "$(((",
      "<<",
      "a <<EOF",
      "\\",
      "`",
      "((((((((((x))))))))))",
    ]) {
      expect(() => parseShellCommands(source)).not.toThrow();
    }
  });
});

describe("parseArgs", () => {
  it("separates flags, their values and positionals", () => {
    const args = parseArgs(
      ["--profile", "p", "ecs", "list-tasks", "--cluster=web", "-v", "--", "-x"],
      ["--profile"]
    );
    expect(args.positionals).toEqual(["ecs", "list-tasks", "-x"]);
    expect(Object.fromEntries(args.flags)).toEqual({
      "--profile": "p",
      "--cluster": "web",
      "-v": true,
    });
  });
});
