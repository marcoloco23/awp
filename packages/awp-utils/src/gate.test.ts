import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  classifyToolCall,
  COMMAND_RULES,
  DEFAULT_FLEET_POLICY,
  GATE_KINDS,
  gatePolicyAction,
  looksSecret,
  redactText,
  type GateClassification,
} from "./gate.js";

const CWD = "/work/acme-webapp";

function bash(command: string, gitBranch?: string): GateClassification[] {
  return classifyToolCall({
    harness: "claude-code",
    tool: "Bash",
    input: { command },
    cwd: CWD,
    gitBranch,
  });
}

/** `class/kind/effect` of every classification, with ` -> target` when asked */
function labels(found: GateClassification[], withTarget = false): string[] {
  return found.map(
    (c) => `${c.class}/${c.kind}/${c.effect}${withTarget && c.target ? ` -> ${c.target}` : ""}`
  );
}

describe("classifyToolCall: pushes and merges to main", () => {
  it.each<[string, string | undefined, string[]]>([
    ["git push", "main", ["push-merge-main/git-push-main/write -> main"]],
    ["git push", "master", ["push-merge-main/git-push-main/write -> master"]],
    ["git push origin", "main", ["push-merge-main/git-push-main/write -> origin/main"]],
    ["git push origin main", "feat/x", ["push-merge-main/git-push-main/write -> origin/main"]],
    ["git push origin HEAD", "main", ["push-merge-main/git-push-main/write -> origin/main"]],
    ["git push origin HEAD:main", "feat/x", ["push-merge-main/git-push-main/write -> origin/main"]],
    [
      "git push origin feat/x:refs/heads/master",
      "feat/x",
      ["push-merge-main/git-push-main/write -> origin/master"],
    ],
    [
      'git push origin "$(git branch --show-current)"',
      "main",
      ["push-merge-main/git-push-main/write -> origin/main"],
    ],
    [
      "git push origin +main",
      "feat/x",
      ["push-merge-main/git-push-force-main/write -> origin/main"],
    ],
    ["git push --force", "main", ["push-merge-main/git-push-force-main/write -> main"]],
    [
      "git push -f origin feat/x",
      "feat/x",
      ["push-merge-main/git-push-force/write -> origin/feat/x"],
    ],
    [
      "git push --force-with-lease=feat/x:abc123 origin feat/x",
      "feat/x",
      ["push-merge-main/git-push-force/write -> origin/feat/x"],
    ],
    ["git push --force-with-lease", "feat/x", ["push-merge-main/git-push-force/write -> feat/x"]],
    ["git push origin +feat/x", "main", ["push-merge-main/git-push-force/write -> origin/feat/x"]],
    ["git push --all origin", "feat/x", ["push-merge-main/git-push-main/write -> origin/main"]],
    [
      "git push origin --delete main",
      "feat/x",
      ["push-merge-main/git-push-main/write -> origin/main"],
    ],
    [
      "git -c user.name=x -C /work/other push origin main",
      "feat/x",
      ["push-merge-main/git-push-main/write -> origin/main"],
    ],
    ["sudo git push origin main", "feat/x", ["push-merge-main/git-push-main/write -> origin/main"]],
    ["gh pr merge 12 --squash", "feat/x", ["push-merge-main/gh-pr-merge/write -> gh pr merge 12"]],
    [
      "gh -R acme/webapp pr merge --auto",
      "feat/x",
      ["push-merge-main/gh-pr-merge/write -> gh pr merge acme/webapp"],
    ],
    [
      "gh api --method PUT repos/acme/webapp/pulls/9/merge",
      "feat/x",
      ["push-merge-main/gh-pr-merge/write -> gh api PUT repos/acme/webapp/pulls/9/merge"],
    ],
  ])("%j on %s", (command, branch, expected) => {
    expect(labels(bash(command, branch), true)).toEqual(expected);
  });

  it.each<[string, string | undefined]>([
    ["git push origin feature/x", "feature/x"],
    ["git push", "feature/x"],
    ["git push", undefined],
    ["git push -u origin feature/x", "main"],
    ["git push origin main-backup", "main"],
    ["git push origin HEAD:refs/heads/mainline", "main"],
    ["git push --tags", "main"],
    ["git push origin v1.2.3", "main"],
    ["git push origin refs/tags/v1", "main"],
    ["git push --dry-run origin main", "main"],
    ["git push -n", "main"],
    ["git log main", "main"],
    ["git merge feature/x", "main"],
    ["git checkout main && git merge feature/x", "main"],
    ["git pull origin main", "main"],
    ["git fetch origin main:main", "main"],
    ["git branch -D main-old", "main"],
    ['git commit -m "git push origin main"', "main"],
    ["echo git push origin main", "main"],
    ["grep -r 'gh pr merge' .", "main"],
    ["gh pr merge --help", "main"],
    ["gh pr view 12", "main"],
    ["gh pr checkout 12", "main"],
  ])("does not match %j on %s", (command, branch) => {
    expect(bash(command, branch)).toEqual([]);
  });

  it("uses the branch of the directory a push runs in", () => {
    const resolveBranch = (dir: string): string | undefined =>
      ({ "/work/other": "main", "/work/acme-webapp/sub": "feat/y" })[dir];
    const run = (command: string): string[] =>
      labels(
        classifyToolCall(
          {
            harness: "claude-code",
            tool: "Bash",
            input: { command },
            cwd: CWD,
            gitBranch: "feat/x",
          },
          { resolveBranch }
        ),
        true
      );
    expect(run("cd /work/other && git push")).toEqual([
      "push-merge-main/git-push-main/write -> main",
    ]);
    expect(run("cd ../other && git push")).toEqual(["push-merge-main/git-push-main/write -> main"]);
    expect(run("git -C ../other push")).toEqual(["push-merge-main/git-push-main/write -> main"]);
    expect(run("cd sub && git push")).toEqual([]);
    expect(run('cd "$DIR" && git push')).toEqual([]);
    expect(run("git push")).toEqual([]);
  });
});

describe("classifyToolCall: cloud and production", () => {
  it.each<[string, string[]]>([
    ["aws s3 ls", ["cloud-prod/aws/read -> s3 ls"]],
    [
      "aws ec2 describe-instances --profile acme-prod",
      ["cloud-prod/aws/read -> ec2 describe-instances @acme-prod"],
    ],
    [
      "AWS_PROFILE=personal aws --region eu-west-1 lambda list-functions",
      ["cloud-prod/aws/read -> lambda list-functions @personal"],
    ],
    [
      "aws-vault exec staging -- aws ssm get-parameter --name /x",
      ["cloud-prod/aws/read -> ssm get-parameter @staging"],
    ],
    ["aws ecs wait services-stable --cluster c", ["cloud-prod/aws/read -> ecs wait"]],
    ["aws configure list", ["cloud-prod/aws/read -> configure list"]],
    ["aws s3 sync s3://bucket/data ./data", ["cloud-prod/aws/read -> s3 sync"]],
    ["aws s3 sync ./dist s3://bucket/site --delete", ["cloud-prod/aws/write -> s3 sync"]],
    ["aws s3 rm s3://bucket/key --dryrun", ["cloud-prod/aws/read -> s3 rm"]],
    ["aws s3 rm s3://bucket/key", ["cloud-prod/aws/write -> s3 rm"]],
    [
      "aws ecs update-service --cluster c --service s",
      ["cloud-prod/aws/write -> ecs update-service"],
    ],
    [
      "aws cloudformation deploy --stack-name x --template-file t.yaml",
      ["cloud-prod/aws/write -> cloudformation deploy"],
    ],
    [
      "aws dynamodb put-item --table-name t --item file://i.json",
      ["cloud-prod/aws/write -> dynamodb put-item"],
    ],
    ["npx aws-cdk deploy", []],
    ["cdk deploy --all", ["cloud-prod/deploy/write -> cdk deploy"]],
    ["cdk diff", ["cloud-prod/deploy/read -> cdk diff"]],
    ["az vm list", ["cloud-prod/az/read -> vm list"]],
    [
      "az storage blob upload --file x --container-name c",
      ["cloud-prod/az/write -> storage blob upload"],
    ],
    ["az rest --method post --url https://management.azure.com/x", ["cloud-prod/az/write -> rest"]],
    ["az rest --method get --url https://management.azure.com/x", ["cloud-prod/az/read -> rest"]],
    [
      "gcloud run services list --project acme-web",
      ["cloud-prod/gcloud/read -> run services list @acme-web"],
    ],
    [
      "gcloud compute instances describe vm-1",
      ["cloud-prod/gcloud/read -> compute instances describe"],
    ],
    [
      "gcloud compute instances delete vm-1 --quiet",
      ["cloud-prod/gcloud/write -> compute instances delete"],
    ],
    ["gcloud config set project acme", ["cloud-prod/gcloud/read -> config set"]],
    ["gsutil ls gs://bucket", ["cloud-prod/gsutil/read -> ls"]],
    ["gsutil cp out.csv gs://bucket/out.csv", ["cloud-prod/gsutil/write -> cp"]],
    ["kubectl get pods -A", ["cloud-prod/kubectl/read -> get pods"]],
    ["kubectl -n web logs deploy/api --tail 100", ["cloud-prod/kubectl/read -> logs deploy/api"]],
    ["kubectl --context prod delete pod api-1", ["cloud-prod/kubectl/write -> delete pod @prod"]],
    ["kubectl apply -f x.yaml --dry-run=client", ["cloud-prod/kubectl/read -> apply"]],
    ["kubectl rollout restart deployment/api", ["cloud-prod/kubectl/write -> rollout restart"]],
    ["kubectl exec -it api-1 -- sh", ["cloud-prod/kubectl/write -> exec api-1"]],
    ["helm upgrade --install api ./chart -n web", ["cloud-prod/helm/write -> helm upgrade"]],
    ["helm upgrade api ./chart --dry-run", ["cloud-prod/helm/read -> helm upgrade"]],
    ["helm list -A", ["cloud-prod/helm/read -> helm list"]],
    ["terraform plan", ["cloud-prod/terraform/read -> terraform plan"]],
    [
      "terraform -chdir=infra apply -auto-approve",
      ["cloud-prod/terraform/write -> terraform apply"],
    ],
    ["terraform destroy", ["cloud-prod/terraform/write -> terraform destroy"]],
    ["terraform state rm aws_s3_bucket.x", ["cloud-prod/terraform/write -> terraform state rm"]],
    ["tofu apply", ["cloud-prod/terraform/write -> tofu apply"]],
    ["vercel deploy --prebuilt", ["cloud-prod/deploy/write -> vercel deploy"]],
    ["fly deploy", ["cloud-prod/deploy/write -> fly deploy"]],
    ["npm run deploy", ["cloud-prod/deploy/write -> npm run deploy"]],
    ["yarn deploy:prod", ["cloud-prod/deploy/write -> yarn deploy:prod"]],
    ["make deploy", ["cloud-prod/deploy/write -> make deploy"]],
    ["bash scripts/deploy-prod.sh", ["cloud-prod/deploy/write -> deploy-prod.sh"]],
    ["./deploy.sh --dry-run", ["cloud-prod/deploy/read -> deploy.sh"]],
    [
      "mytool --env prod agents sync --execute",
      ["cloud-prod/prod-env/write -> mytool agents sync @prod"],
    ],
    ["mytool --env=production status", ["cloud-prod/prod-env/read -> mytool status @prod"]],
    ["mytool agents sync --env prod", ["cloud-prod/prod-env/write -> mytool agents sync @prod"]],
    [
      "RAILS_ENV=production bin/rails db:migrate",
      ["cloud-prod/prod-env/write -> rails db:migrate @prod"],
    ],
    [
      'mongosh "mongodb+srv://app:pw@cluster-prod.example.net/app" --eval "db.users.countDocuments()"',
      ["cloud-prod/prod-db/read -> mongosh cluster-prod.example.net/app"],
    ],
    [
      'mongosh "$PROD_MONGO_URI" --eval "db.users.deleteMany({})"',
      ["cloud-prod/prod-db/write -> mongosh prod"],
    ],
    ["psql -h prod-db.internal -U app app", ["cloud-prod/prod-db/write -> psql prod-db.internal"]],
    ['pg_dump "$PRODUCTION_URL" > dump.sql', ["cloud-prod/prod-db/read -> pg_dump prod"]],
    [
      "DATABASE_URL=postgres://app:pw@db.prod.example.com/app npx prisma migrate deploy",
      ["cloud-prod/prod-db/write -> prisma db.prod.example.com/app"],
    ],
    [
      "redis-cli -u redis://prod-cache:6379 get session:1",
      ["cloud-prod/prod-db/read -> redis-cli prod-cache"],
    ],
  ])("%j", (command, expected) => {
    expect(labels(bash(command), true)).toEqual(expected);
  });

  it.each([
    'echo "aws s3 rm s3://bucket"',
    "cat deploy.md",
    "vim scripts/deploy.sh",
    "chmod +x deploy.sh",
    "ls aws/ terraform/",
    "which kubectl",
    "man aws",
    "terraform fmt -recursive",
    "terraform init",
    "terraform validate",
    "kubectl completion zsh",
    "npm install aws-sdk",
    "npm run build",
    "npm ci --production",
    "NODE_ENV=production next build",
    "pnpm install --prod",
    "mytool --env staging sync --execute",
    "mytool --env non-prod sync",
    "psql -d app_dev -c 'select * from products'",
    "psql postgres://localhost/reproduction -c 'select 1'",
    "node scripts/predeploy-check.mjs",
    "rg 'terraform apply' docs",
    "docker compose up -d",
    "vercel env pull",
    'grep -rn "--production" src/',
    "grep -rn --include=*.ts --env prod .",
    "echo --env prod",
    "echo postgres://app:pw@prod-db.internal/app",
    "printf '%s' \"$PROD_DATABASE_URL\" | wc -c",
    "OPENAI_API_KEY=x echo configured",
  ])("does not match %j", (command) => {
    expect(bash(command)).toEqual([]);
  });
});

describe("classifyToolCall: spending and outward actions", () => {
  it.each<[string, string[]]>([
    [
      "curl https://api.openai.com/v1/chat/completions -d '{}'",
      ["spend-outward/paid-api/write -> api.openai.com"],
    ],
    [
      "curl -X POST https://api.anthropic.com/v1/messages --json @body.json",
      ["spend-outward/paid-api/write -> api.anthropic.com"],
    ],
    [
      "http POST api.mistral.ai/v1/chat/completions model=small",
      ["spend-outward/paid-api/write -> api.mistral.ai"],
    ],
    [
      `ANTHROPIC_API_KEY=${["sk", "ant", "abc123abc123abc123"].join("-")} node scripts/judge.mjs`,
      ["spend-outward/paid-api/write -> judge.mjs"],
    ],
    [
      "node -e \"const OpenAI = require('openai'); new OpenAI().responses.create({})\"",
      ["spend-outward/paid-api/write -> node"],
    ],
    ["claude -p 'summarise this repo'", ["spend-outward/paid-api/write -> claude"]],
    ["llm 'ten names for a pet pelican'", ["spend-outward/paid-api/write -> llm"]],
    ["npx awp run-experiment -c fleet.yaml", ["spend-outward/paid-api/write -> run-experiment"]],
    [
      "npm run run-experiment -- --config x.yaml",
      ["spend-outward/paid-api/write -> run-experiment"],
    ],
    [
      "awp experiment cycle -s soc -c 3 -m m.md --provider anthropic",
      ["spend-outward/paid-api/write -> run-experiment"],
    ],
    [
      "aws ec2 purchase-reserved-instances-offering --instance-count 1 --reserved-instances-offering-id x",
      ["spend-outward/purchase/write -> ec2 purchase-reserved-instances-offering"],
    ],
    ["npm publish", ["spend-outward/publish/write -> npm publish"]],
    ["pnpm -r publish --access public", ["spend-outward/publish/write -> pnpm publish"]],
    ["cargo publish", ["spend-outward/publish/write -> cargo publish"]],
    ["python3 -m twine upload dist/*", ["spend-outward/publish/write -> twine upload"]],
    ["docker push ghcr.io/acme/api:42", ["spend-outward/publish/write -> docker push"]],
    [
      "gh release create v1.0.0 --notes 'first'",
      ["spend-outward/publish/write -> gh release create v1.0.0"],
    ],
    ["gh pr create --fill", ["spend-outward/github-write/write -> gh pr create"]],
    [
      "gh issue create -t 'Bug' -b 'It breaks'",
      ["spend-outward/github-write/write -> gh issue create"],
    ],
    ["gh pr comment 7 -b 'done'", ["spend-outward/github-write/write -> gh pr comment 7"]],
    [
      "gh api repos/acme/webapp/issues -f title=Bug",
      ["spend-outward/github-write/write -> gh api POST repos/acme/webapp/issues"],
    ],
    [
      "curl -X POST -H 'Content-type: application/json' --data '{\"text\":\"hi\"}' https://hooks.slack.com/services/T000/B000/XXXXXXXX",
      ["spend-outward/slack-send/write -> hooks.slack.com"],
    ],
    [
      "curl https://api.resend.com/emails -d @mail.json",
      ["spend-outward/email-send/write -> api.resend.com"],
    ],
    ["echo body | mail -s 'Report' team@example.com", ["spend-outward/email-send/write -> mail"]],
  ])("%j", (command, expected) => {
    expect(labels(bash(command), true)).toEqual(expected);
  });

  it.each([
    "curl https://api.openai.com/v1/models",
    "curl -s https://example.com/api -d '{}'",
    "grep -r run-experiment docs/",
    "npm publish --dry-run",
    "npm view left-pad version",
    "llm models",
    "claude --version",
    "awp run-experiment --help",
    "awp experiment cycle -s soc -c 3 -m m.md --provider sim",
    "gh pr list",
    "gh issue view 3",
    "gh api repos/acme/webapp/pulls",
    "gh api graphql -f query='query { viewer { login } }'",
    "gh release view v1.0.0",
    "pip install openai anthropic",
    "echo 'npm publish'",
  ])("does not match %j", (command) => {
    expect(bash(command)).toEqual([]);
  });

  const mcp = (tool: string, input: unknown = {}): GateClassification[] =>
    classifyToolCall({ harness: "claude-code", tool, input, cwd: CWD });

  it.each<[string, string[]]>([
    ["mcp__slack__slack_send_message", ["spend-outward/slack-send/write"]],
    ["mcp__plugin_slack_slack__slack_send_message", ["spend-outward/slack-send/write"]],
    ["mcp__plugin_slack_slack__slack_schedule_message", ["spend-outward/slack-send/write"]],
    ["mcp__team-slack__post_message", ["spend-outward/slack-send/write"]],
    ["mcp__slack__reply_to_thread", ["spend-outward/slack-send/write"]],
    ["mcp__claude_ai_Gmail__send_message", ["spend-outward/email-send/write"]],
    ["mcp__claude_ai_Gmail__reply", ["spend-outward/email-send/write"]],
    ["mcp__claude_ai_Gmail__forward", ["spend-outward/email-send/write"]],
    ["mcp__outlook__sendMail", ["spend-outward/email-send/write"]],
    ["mcp__shop__place_order", ["spend-outward/purchase/write"]],
    ["mcp__plugin_slack_slack__slack_send_message_draft", []],
    ["mcp__claude_ai_Gmail__create_draft", []],
    ["mcp__claude_ai_Gmail__update_draft", []],
    ["mcp__plugin_slack_slack__slack_read_channel", []],
    ["mcp__plugin_slack_slack__slack_search_public", []],
    ["mcp__plugin_slack_slack__slack_add_reaction", []],
    ["mcp__claude_ai_Gmail__search_threads", []],
    ["mcp__linear-server__PostComment", []],
    ["mcp__calendar__create_event", []],
    ["Write", []],
    ["Edit", []],
    ["WebFetch", []],
  ])("tool %s", (tool, expected) => {
    expect(labels(mcp(tool))).toEqual(expected);
  });
});

describe("classifyToolCall: several risky parts and odd input", () => {
  it("reports every risky part of one command line", () => {
    const found = bash(
      "npm version patch && git push origin main && npm publish && gh release create v1.0.1",
      "main"
    );
    expect(labels(found)).toEqual([
      "push-merge-main/git-push-main/write",
      "spend-outward/publish/write",
      "spend-outward/publish/write",
    ]);
  });

  it("reports two classes for one command when both apply", () => {
    expect(labels(bash("OPENAI_API_KEY=$KEY ./scripts/deploy.sh"))).toEqual([
      "cloud-prod/deploy/write",
      "spend-outward/paid-api/write",
    ]);
  });

  it("returns nothing for input it cannot read", () => {
    for (const input of [
      null,
      undefined,
      3,
      "git push origin main",
      {},
      { command: 5 },
      { command: "" },
    ]) {
      expect(
        classifyToolCall({
          harness: "claude-code",
          tool: "Bash",
          input,
          cwd: CWD,
          gitBranch: "main",
        })
      ).toEqual([]);
    }
    expect(
      classifyToolCall({ harness: "claude-code", tool: "mcp__slack__send", input: null, cwd: CWD })
    ).toHaveLength(1);
  });

  it("only reports kinds that are declared", () => {
    for (const rule of COMMAND_RULES) {
      if (rule.report) expect(GATE_KINDS[rule.report.class]).toContain(rule.report.kind);
    }
  });
});

describe("realistic tool calls", () => {
  interface Fixture {
    tool?: string;
    command?: string;
    input?: unknown;
    branch?: string;
    expect: string[];
  }
  const calls = JSON.parse(
    readFileSync(new URL("./gate-realistic-calls.json", import.meta.url), "utf-8")
  ) as Fixture[];

  it("has at least sixty calls", () => {
    expect(calls.length).toBeGreaterThanOrEqual(60);
  });

  it.each(calls.map((c) => [c.command ?? c.tool ?? "", c] as const))("%s", (_name, c) => {
    const found = classifyToolCall({
      harness: "claude-code",
      tool: c.tool ?? "Bash",
      input: c.input ?? { command: c.command },
      cwd: CWD,
      gitBranch: c.branch,
    });
    expect(labels(found)).toEqual(c.expect);
  });
});

describe("redaction", () => {
  // Invented, and put together here so that no credential scanner takes them for real ones
  const MODEL_KEY = ["sk", "ant", "api03", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("-");
  const GITHUB_TOKEN = ["ghp", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("_");
  const AWS_KEY_ID = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
  const AWS_SECRET_KEY = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/");
  const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcDEF123456"].join(".");
  const PASSWORD = "hunter2".repeat(2);
  const SHORT_SECRET = ["s3cr3t", "p4ss"].join("-");
  const BEARER = ["abcdefgh", "12345678"].join("");
  const SLACK_TOKEN = ["xoxb", "1234567890", "abcdefghijklmnop"].join("-");
  const SLACK_HOOK = `https://hooks.slack.com/${"services"}/T00000000/B00000000/${"X".repeat(24)}`;
  const SECRETS = [
    PASSWORD,
    MODEL_KEY,
    GITHUB_TOKEN,
    AWS_KEY_ID,
    AWS_SECRET_KEY,
    SLACK_TOKEN,
    JWT,
    SHORT_SECRET,
    "T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX",
    "super-secret-body",
    "alice@example.com",
  ];

  /** Every stored string of a classification */
  function stored(found: GateClassification[]): string {
    return JSON.stringify(found);
  }

  it.each([
    `curl https://api.openai.com/v1/chat/completions -H 'Authorization: Bearer ${MODEL_KEY}' -d '{"messages":"super-secret-body"}'`,
    `curl -u admin:${PASSWORD} -X POST https://api.anthropic.com/v1/messages -d @x`,
    `ANTHROPIC_API_KEY=${MODEL_KEY} node scripts/judge.mjs --token ${GITHUB_TOKEN}`,
    `AWS_ACCESS_KEY_ID=${AWS_KEY_ID} AWS_SECRET_ACCESS_KEY=${AWS_SECRET_KEY} aws s3 cp secrets.txt s3://bucket/`,
    `aws ssm put-parameter --name /app/key --value ${SHORT_SECRET} --type SecureString --profile acme-prod`,
    `aws secretsmanager create-secret --name ${PASSWORD} --secret-string ${SHORT_SECRET}`,
    `psql 'postgres://app:${PASSWORD}@prod-db.internal:5432/app' -c "update users set token = '${SHORT_SECRET}'"`,
    `PGPASSWORD=${PASSWORD} psql -h prod-db.internal -U app -c 'select 1'`,
    `mysql -h prod-db -u root -p${PASSWORD} -e 'drop table x'`,
    `mongosh 'mongodb+srv://app:${PASSWORD}@cluster-prod.example.net/app' --eval 'db.x.drop()'`,
    `git push https://x-access-token:${GITHUB_TOKEN}@github.com/acme/webapp.git main`,
    `git push ${GITHUB_TOKEN} +main`,
    `gh pr create --title 'Rotate keys' --body 'old key was ${MODEL_KEY}'`,
    `gh api repos/acme/webapp/issues -f title=x -f body=super-secret-body -H 'Authorization: token ${GITHUB_TOKEN}'`,
    `curl -X POST --data '{"text":"super-secret-body"}' ${SLACK_HOOK}`,
    `kubectl create secret generic api --from-literal=password=${PASSWORD} -n web`,
    `mytool --env prod rotate --password ${PASSWORD} --api-key=${MODEL_KEY}`,
    `npm publish --otp=${PASSWORD} --//registry.npmjs.org/:_authToken=${GITHUB_TOKEN}`,
    `terraform apply -var 'db_password=${PASSWORD}' -var=token=${SHORT_SECRET}`,
    `echo '${JWT}' | xargs -I{} aws ecs run-task --overrides {}`,
    `helm upgrade api ./chart --set db.password=${PASSWORD}`,
  ])("stores no secret of %j", (command) => {
    const found = bash(command, "main");
    expect(found.length).toBeGreaterThan(0);
    for (const secret of SECRETS) expect(stored(found)).not.toContain(secret);
  });

  it("stores the size of a message, never its text or its recipients", () => {
    const slack = classifyToolCall({
      harness: "claude-code",
      tool: "mcp__plugin_slack_slack__slack_send_message",
      input: {
        channel_id: "C0123ABCD",
        message: "super-secret-body",
        thread_ts: "1700000000.0001",
      },
      cwd: CWD,
    });
    expect(slack[0]).toMatchObject({ kind: "slack-send", target: "C0123ABCD" });
    expect(slack[0].summary).toBe(
      "mcp__plugin_slack_slack__slack_send_message channel=C0123ABCD length=17 thread=yes"
    );

    const mail = classifyToolCall({
      harness: "claude-code",
      tool: "mcp__claude_ai_Gmail__send_message",
      input: {
        to: ["alice@example.com", "bob@example.com"],
        cc: "carol@example.com",
        subject: SHORT_SECRET,
        body: "super-secret-body",
        attachments: [{}],
      },
      cwd: CWD,
    });
    expect(mail[0]).toMatchObject({ kind: "email-send", target: "3 recipients" });
    expect(mail[0].summary).toBe(
      "mcp__claude_ai_Gmail__send_message recipients=3 length=17 attachments=1"
    );
    for (const secret of SECRETS) expect(stored([...slack, ...mail])).not.toContain(secret);
  });

  it("does not store a positional word that is shaped like a generated password", () => {
    const word = "Zq9hunterPASS77xq";
    for (const command of [
      `git push ${word} main`,
      `gh pr merge ${word} --squash`,
      `aws ${word} s3 rm s3://acme-artifacts/tmp/`,
      `kubectl apply ${word} -f k8s/deployment.yaml --context ${word}`,
      `az webapp restart ${word} --name acme-api`,
      `gcloud run deploy --project ${word}`,
      `OPENAI_API_KEY=x ${word} --suite smoke`,
    ]) {
      const found = bash(command, "main");
      expect(found.length, command).toBeGreaterThan(0);
      expect(JSON.stringify(found), command).not.toContain(word);
    }
  });

  it("keeps the words that say what was done", () => {
    const [aws] = bash(
      "AWS_PROFILE=sandbox aws ecs update-service --cluster web --service api --force-new-deployment --region eu-west-1"
    );
    expect(aws.summary).toBe(
      "AWS_PROFILE=sandbox aws ecs update-service --cluster --service --force-new-deployment --region eu-west-1"
    );
    const [push] = bash("git push --force-with-lease origin feat/x", "feat/x");
    expect(push.summary).toBe("git push origin feat/x --force-with-lease");
    const [az] = bash("az webapp restart --name acme-api --resource-group web");
    expect(az.summary).toBe("az webapp restart --name --resource-group");
    const [gcloud] = bash("gcloud run deploy api --image gcr.io/acme/api:42 --project acme-web");
    expect(gcloud.summary).toBe("gcloud run deploy --image --project acme-web");
    const [paid] = bash("OPENAI_API_KEY=$KEY node scripts/eval.mjs --suite smoke");
    expect(paid.summary).toBe("node eval.mjs --suite");
    const [script] = bash("node scripts/migrate.mjs --env prod --execute");
    expect(script.summary).toBe("node migrate.mjs --env prod --execute");
  });

  it("caps the length of what is stored", () => {
    const [long] = bash(
      `aws ecs update-service ${Array.from({ length: 80 }, (_, i) => `--flag-number-${i} v`).join(" ")}`
    );
    expect(long.summary.length).toBeLessThanOrEqual(200);
    const [target] = bash(`gh api -X POST repos/${"a".repeat(70)}/issues`);
    expect((target.target ?? "").length).toBeLessThanOrEqual(120);
  });

  it("redacts free text", () => {
    const text = redactText(
      `Unexpected token in "curl -H Authorization: Bearer ${BEARER} https://user:pw@host/x --password=${PASSWORD}"`
    );
    expect(text).not.toContain(BEARER);
    expect(text).not.toContain("user:pw@");
    expect(text).not.toContain(PASSWORD);
    expect(redactText("x".repeat(500)).length).toBe(200);
    expect(redactText("line one\nline two")).toBe("line one line two");
  });

  it("recognises credentials", () => {
    for (const secret of SECRETS.slice(1, 7)) expect(looksSecret(secret), secret).toBe(true);
    for (const plain of [
      "main",
      "origin/feat/x",
      "ecs update-service",
      "eu-central-1",
      "deployment/api",
    ]) {
      expect(looksSecret(plain), plain).toBe(false);
    }
  });
});

describe("review findings: branch changes inside a command", () => {
  it.each<[string, string | undefined, string[]]>([
    [
      "git checkout main && git pull && git push",
      "feat/x",
      ["push-merge-main/git-push-main/write"],
    ],
    [
      "git switch main && git merge feat/x && git push",
      "feat/x",
      ["push-merge-main/git-push-main/write"],
    ],
    ["git checkout feat/x && git push", "main", []],
    ["git switch -c feat/y && git push -u origin HEAD", "main", []],
    ["git checkout -b feat/y origin/main && git push", "main", []],
    ["git checkout -B main && git push", "feat/x", ["push-merge-main/git-push-main/write"]],
    ["git -C . checkout main && git push", "feat/x", ["push-merge-main/git-push-main/write"]],
    // A file is restored, the branch stays
    ["git checkout -- src/a.ts && git push", "main", ["push-merge-main/git-push-main/write"]],
    ["git checkout package-lock.json && git push", "main", ["push-merge-main/git-push-main/write"]],
    ["git checkout main -- src/a.ts && git push", "feat/x", []],
    // Where the session lands cannot be known
    ["git checkout - && git push", "main", []],
    [
      'cd "$(git rev-parse --show-toplevel)" && git push',
      "main",
      ["push-merge-main/git-push-main/write"],
    ],
    [
      "git push origin `git branch --show-current`",
      "main",
      ["push-merge-main/git-push-main/write"],
    ],
    ["git push --mirror", "feat/x", ["push-merge-main/git-push-force-main/write"]],
    ["git push heroku main", "main", ["cloud-prod/deploy/write"]],
  ])("%s on %s", (command, branch, expected) => {
    expect(labels(bash(command, branch))).toEqual(expected);
  });
});

describe("review findings: URLs with a credential", () => {
  const TOKEN = ["zt0ken", "q9"].join("");
  const HEX = ["a1b2c3d4e5", "f6a7b8c9d0"].join("");

  it.each([
    `git push https://${TOKEN}@github.com/acme/webapp.git main`,
    `git push https://${HEX}@github.com/acme/webapp.git main`,
    `git push https://x-access-token:${TOKEN}@github.com/acme/webapp.git +main`,
    `git push ssh://${TOKEN}@git.example.com/acme/webapp.git main`,
    `git push ${TOKEN}@git.example.com:acme/webapp.git main`,
    `gh pr create --repo https://${TOKEN}@github.com/acme/webapp`,
    `gh pr merge https://${HEX}@github.com/acme/webapp/pull/3`,
    `kubectl apply https://${TOKEN}@example.com/manifest.yaml`,
    `aws https://${TOKEN}@example.com/x s3`,
    `helm upgrade api https://${TOKEN}@charts.example.com/api.tgz`,
    `gh api -X POST https://${TOKEN}@api.github.com/repos/acme/webapp/issues`,
  ])("stores no user part of the URL in %j", (command) => {
    const found = bash(command, "feat/x");
    expect(found.length, command).toBeGreaterThan(0);
    const text = JSON.stringify(found);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(HEX);
  });

  it("keeps host and path of the remote", () => {
    const [push] = bash(`git push https://${TOKEN}@github.com/acme/webapp.git main`, "feat/x");
    expect(push.target).toBe("https://github.com/acme/webapp.git/main");
    expect(push.summary).toBe("git push https://github.com/acme/webapp.git main");
  });

  it("stores no query string of a URL and no e-mail address", () => {
    const text = JSON.stringify([
      ...bash(`git push https://git.example.com/o/r.git?access_token=${TOKEN} main`),
      ...bash("git push dev.person@example.org main"),
    ]);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("dev.person");
  });

  it("redacts the user part of a URL in free text", () => {
    expect(redactText(`fatal: unable to access https://${TOKEN}@github.com/o/r.git`)).not.toContain(
      TOKEN
    );
  });
});

describe("review findings: classifier gaps", () => {
  it.each<[string, string[]]>([
    // aws s3: the direction is the last path, whatever flags come first
    ["aws s3 cp --acl public-read index.html s3://acme-site/", ["cloud-prod/aws/write"]],
    [
      "aws s3 cp --content-type text/html --cache-control max-age=60 a.html s3://acme-site/a.html",
      ["cloud-prod/aws/write"],
    ],
    ["aws s3 sync --delete --exclude '*.map' dist/ s3://acme-site/", ["cloud-prod/aws/write"]],
    ["aws s3 cp --quiet s3://acme-site/a.html ./a.html", ["cloud-prod/aws/read"]],
    ["aws s3 sync s3://acme-site/ ./mirror --exclude '*.map'", ["cloud-prod/aws/read"]],
    ["aws s3 mv s3://acme-site/a.html ./a.html", ["cloud-prod/aws/write"]],
    ["aws help", []],
    ["aws ecs help", []],
    ["aws s3 cp help", []],
    // gh api
    ["gh api -XPUT repos/acme/webapp/pulls/12/merge", ["push-merge-main/gh-pr-merge/write"]],
    ["gh api --method=PUT repos/acme/webapp/pulls/12/merge", ["push-merge-main/gh-pr-merge/write"]],
    [
      "gh api repos/acme/webapp/merges -f base=main -f head=feat/x",
      ["push-merge-main/gh-pr-merge/write"],
    ],
    [
      "gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { clientMutationId } }'",
      ["push-merge-main/gh-pr-merge/write"],
    ],
    [
      "gh api -X PATCH repos/acme/webapp/git/refs/heads/main -f sha=abc",
      ["push-merge-main/git-push-main/write"],
    ],
    [
      "gh api -X PATCH repos/acme/webapp/git/refs/heads/main -f sha=abc -F force=true",
      ["push-merge-main/git-push-force-main/write"],
    ],
    [
      "gh api -X PATCH repos/acme/webapp/git/refs/heads/feat/x -f sha=abc",
      ["spend-outward/github-write/write"],
    ],
    ["gh api -XGET repos/acme/webapp/pulls -f state=open", []],
    ["gh pr merge --disable-auto 12", []],
    ["gh pr merge --auto --squash 12", ["push-merge-main/gh-pr-merge/write"]],
    ["gh secret set NPM_TOKEN < token.txt", ["spend-outward/github-write/write"]],
    ["gh repo delete acme/old --yes", ["spend-outward/github-write/write"]],
    ["gh repo edit --visibility public", ["spend-outward/github-write/write"]],
    ["gh release delete v1 -y", ["spend-outward/github-write/write"]],
    ["gh run rerun 123 --failed", ["spend-outward/github-write/write"]],
    ["gh workflow run release.yml", ["spend-outward/publish/write"]],
    // deploy command lines
    ["fly deploy", ["cloud-prod/deploy/write"]],
    ["fly secrets set KEY=v", ["cloud-prod/deploy/write"]],
    ["fly scale count 0", ["cloud-prod/deploy/write"]],
    ["fly status", ["cloud-prod/deploy/read"]],
    ["railway up", ["cloud-prod/deploy/write"]],
    ["railway run npm run migrate", ["cloud-prod/deploy/write"]],
    ["railway variables set K=v", ["cloud-prod/deploy/write"]],
    ["heroku container:release web -a acme-prod", ["cloud-prod/deploy/write"]],
    ["heroku run rake db:migrate -a acme-prod", ["cloud-prod/deploy/write"]],
    ["heroku config:set A=b -a acme", ["cloud-prod/deploy/write"]],
    ["heroku releases:rollback v12 -a acme", ["cloud-prod/deploy/write"]],
    ["heroku pg:reset DATABASE -a acme", ["cloud-prod/deploy/write"]],
    ["heroku releases -a acme", ["cloud-prod/deploy/read"]],
    ["heroku logs --tail -a acme", ["cloud-prod/deploy/read"]],
    ["supabase db push", ["cloud-prod/prod-db/write"]],
    ["supabase db push --linked", ["cloud-prod/prod-db/write"]],
    ["supabase db reset --linked", ["cloud-prod/prod-db/write"]],
    ["supabase functions deploy hello", ["cloud-prod/deploy/write"]],
    ["npx prisma migrate deploy", ["cloud-prod/prod-db/write"]],
    ["dotenv -e .env.production -- npx prisma migrate deploy", ["cloud-prod/prod-db/write"]],
    ["argocd app sync web", ["cloud-prod/deploy/write"]],
    ["argocd app get web", ["cloud-prod/deploy/read"]],
    ["copilot svc deploy --env prod", ["cloud-prod/deploy/write"]],
    ["npx -y vercel@latest --prod", ["cloud-prod/deploy/write"]],
    ["oc delete project web", ["cloud-prod/kubectl/write"]],
    ["helmfile apply", ["cloud-prod/helm/write"]],
    ["flux reconcile kustomization apps", ["cloud-prod/deploy/write"]],
    ["eksctl delete cluster --name c", ["cloud-prod/aws/write"]],
    ["watch -n 5 kubectl get pods", ["cloud-prod/kubectl/read"]],
    ["yarn workspace web deploy", ["cloud-prod/deploy/write"]],
    ["turbo run deploy", ["cloud-prod/deploy/write"]],
    ["nx run web:deploy", ["cloud-prod/deploy/write"]],
    ["./scripts/release.sh 1.2.3", ["spend-outward/publish/write"]],
    ["./scripts/release.sh --dry-run", []],
    ["cat scripts/release-notes.md", []],
    ["docker compose push", ["spend-outward/publish/write"]],
    ["docker push ghcr.io/acme/api:1", ["spend-outward/publish/write"]],
    // registries
    ["npm unpublish pkg@1.0.0", ["spend-outward/publish/write"]],
    ["npm deprecate pkg@1 'x'", ["spend-outward/publish/write"]],
    ["npm dist-tag add pkg@1.0.0 latest", ["spend-outward/publish/write"]],
    ["hatch publish", ["spend-outward/publish/write"]],
    ["mvn deploy", ["spend-outward/publish/write"]],
    ["./gradlew publish", ["spend-outward/publish/write"]],
    ["dotnet nuget push pkg.nupkg", ["spend-outward/publish/write"]],
    ["npx semantic-release", ["spend-outward/publish/write"]],
    // production named in other ways
    ["nn -e prod agents sync --execute", ["cloud-prod/prod-env/write"]],
    ["nn -e prod agents list", ["cloud-prod/prod-env/read"]],
    ["NODE_ENV=production node scripts/backfill.js", ["cloud-prod/prod-env/write"]],
    ["NODE_ENV=production node scripts/backfill.js --dry-run", ["cloud-prod/prod-env/read"]],
    ["./bin/rollback.sh prod", ["cloud-prod/prod-env/write"]],
    // outward hosts and SDKs
    [
      "curl -X POST https://api.stripe.com/v1/charges -u sk: -d amount=100",
      ["spend-outward/purchase/write"],
    ],
    [
      "curl -X POST https://discord.com/api/webhooks/1/x -d '{}'",
      ["spend-outward/slack-send/write"],
    ],
    [
      "curl -X POST https://api.telegram.org/bot1/sendMessage -d text=hi",
      ["spend-outward/slack-send/write"],
    ],
    [
      "python -c \"import litellm; litellm.completion(model='gpt-4o', messages=[])\"",
      ["spend-outward/paid-api/write"],
    ],
    [
      "python -c \"import google.generativeai as genai; genai.GenerativeModel('g').generate_content('x')\"",
      ["spend-outward/paid-api/write"],
    ],
    [
      "node -e \"const OpenAI = require('openai'); new OpenAI().responses.create({})\"",
      ["spend-outward/paid-api/write"],
    ],
    // not risky
    ["node -e \"console.log(require('./package.json').dependencies.openai)\"", []],
    ["python -c \"print('openai and anthropic are providers')\"", []],
    ["pnpm deploy --filter api --prod ./out", []],
    ["NODE_ENV=production npm run build", []],
    ["NODE_ENV=production npx next build", []],
    ["sed -e prod file.txt", []],
    ["./scripts/build.sh prod-like", []],
    ["heroku --version", []],
    ["fly version", []],
  ])("%s", (command, expected) => {
    expect(labels(bash(command, "feat/x"))).toEqual(expected);
  });

  const mcp = (tool: string, input: unknown = {}): GateClassification[] =>
    classifyToolCall({ harness: "claude-code", tool, input, cwd: CWD });

  it.each<[string, unknown, string[]]>([
    ["mcp__linear-server__MergePullRequest", {}, ["push-merge-main/gh-pr-merge/write"]],
    ["mcp__linear-server__EnablePullRequestAutoMerge", {}, ["push-merge-main/gh-pr-merge/write"]],
    ["mcp__github__merge_pull_request", {}, ["push-merge-main/gh-pr-merge/write"]],
    ["mcp__github__push_files", { branch: "main" }, ["push-merge-main/git-push-main/write"]],
    ["mcp__github__push_files", {}, ["push-merge-main/git-push-main/write"]],
    ["mcp__github__push_files", { branch: "feat/x" }, []],
    [
      "mcp__github__create_or_update_file",
      { branch: "master" },
      ["push-merge-main/git-push-main/write"],
    ],
    ["mcp__github__create_or_update_file", { branch: "docs/typo" }, []],
    ["mcp__gmail__send_draft", {}, ["spend-outward/email-send/write"]],
    ["mcp__mailer__draft_and_send", {}, ["spend-outward/email-send/write"]],
    ["mcp__resend__send-email", {}, ["spend-outward/email-send/write"]],
    ["mcp__ms365__send-mail", {}, ["spend-outward/email-send/write"]],
    ["mcp__slack-mcp__send-message", {}, ["spend-outward/slack-send/write"]],
    ["mcp__slack__chat-postMessage", {}, ["spend-outward/slack-send/write"]],
    ["mcp__shopify__checkout", {}, ["spend-outward/purchase/write"]],
    ["mcp__git__checkout", {}, []],
    ["mcp__github__checkout_branch", {}, []],
    ["mcp__plugin_slack_slack__slack_send_message_draft", {}, []],
    ["mcp__claude_ai_Gmail__create_draft", {}, []],
    ["mcp__google_workspace__draft_gmail_message", {}, []],
    ["mcp__slack__resend_invite", {}, []],
    ["mcp__linear-server__SubmitPullRequestReview", {}, []],
  ])("tool %s %j", (tool, input, expected) => {
    expect(labels(mcp(tool, input))).toEqual(expected);
  });

  it("stores the branch of an MCP push, and nothing else of its input", () => {
    const [push] = mcp("mcp__github__push_files", {
      owner: "acme",
      repo: "webapp",
      branch: "main",
      message: "super-secret-body",
      files: [{ path: "a", content: "super-secret-body" }],
    });
    expect(push.target).toBe("main");
    expect(JSON.stringify(push)).not.toContain("super-secret-body");
  });
});

describe("review findings: words that are not surely a name", () => {
  const WORD = ["zqv", "hunterx"].join("");

  it("does not take the value of an unknown interpreter flag for the script", () => {
    for (const command of [
      `node --mystery ${WORD} scripts/migrate.mjs --env prod --execute`,
      `bash --mystery ${WORD} scripts/deploy.sh prod`,
      `OPENAI_API_KEY=x python --mystery /run/secrets/${WORD} eval.py`,
      `OPENAI_API_KEY=x -p${WORD} node scripts/eval.mjs`,
    ]) {
      const found = bash(command, "main");
      expect(found.length, command).toBeGreaterThan(0);
      expect(JSON.stringify(found), command).not.toContain(WORD);
    }
    const [kept] = bash("node scripts/migrate.mjs --env prod --execute");
    expect(kept.summary).toBe("node migrate.mjs --env prod --execute");
  });

  it("keeps an environment name only when it is a usual one", () => {
    for (const command of [
      `ENV=${WORD} git push origin main`,
      `NODE_ENV=${WORD} aws s3 rm s3://acme-artifacts/x`,
      `STAGE=Zx9Passw0 ./scripts/deploy.sh`,
      `AWS_REGION=${WORD} aws s3 rm s3://acme-artifacts/x`,
    ]) {
      const found = bash(command, "main");
      expect(found.length, command).toBeGreaterThan(0);
      const text = JSON.stringify(found);
      expect(text, command).not.toContain(WORD);
      expect(text, command).not.toContain("Zx9Passw0");
    }
    const [kept] = bash("ENV=staging AWS_REGION=eu-central-1 aws s3 rm s3://acme-artifacts/x");
    expect(kept.summary).toBe("AWS_REGION=eu-central-1 ENV=staging aws s3 rm");
  });

  it("keeps a cloud command word only when it is shaped like one", () => {
    for (const word of [
      "973146",
      "QX7K9ZP2LM4RT8VW",
      "Zx9Passw0",
      "admin:zhunter2z",
      "key.zs3cretq.v1",
    ]) {
      for (const command of [
        `aws ${word} s3 rm s3://acme-artifacts/x`,
        `aws s3 ${word} s3://acme-artifacts/x`,
        `az ${word} webapp restart`,
        `gcloud run ${word} deploy`,
        `kubectl ${word} pods`,
        `gsutil ${word} gs://acme-bucket/x`,
      ]) {
        const found = bash(command, "main");
        expect(found.length, command).toBeGreaterThan(0);
        expect(JSON.stringify(found), command).not.toContain(word);
      }
    }
  });

  it("stores no user part of a URL given as a refspec", () => {
    const token = ["zt0ken", "q9"].join("");
    const found = bash(`git push --force origin https://${token}@git.example.com/o/r.git`, "main");
    expect(found.length).toBeGreaterThan(0);
    expect(JSON.stringify(found)).not.toContain(token);
  });

  it("does not store a word that may be the value of a flag in front of it", () => {
    for (const command of [
      `kubectl --mystery ${WORD} delete pods`,
      `aws --mystery ${WORD} s3 rm s3://acme-artifacts/x`,
      `gh pr merge --mystery ${WORD}`,
      `git push --mystery ${WORD} origin main`,
      `mytool --mystery ${WORD} sync --env prod`,
    ]) {
      const found = bash(command, "main");
      expect(found.length, command).toBeGreaterThan(0);
      expect(JSON.stringify(found), command).not.toContain(WORD);
    }
  });

  it("stores the value of no environment assignment outside the list of environment names", () => {
    for (const command of [
      `DB_PASSWORD=${WORD} AWS_PROFILE=sandbox aws s3 rm s3://acme-artifacts/x`,
      `API_TOKEN=${WORD} git push origin main`,
      // A name that does not say that the value is one to hide
      `CUSTOMER=${WORD} git push origin main`,
      `DB_HOST=${WORD} aws s3 rm s3://acme-artifacts/x`,
      `SECRET=${WORD} NODE_ENV=production node scripts/backfill.js`,
      `PGPASSWORD=${WORD} ./scripts/deploy.sh`,
    ]) {
      const found = bash(command, "main");
      expect(found.length, command).toBeGreaterThan(0);
      expect(JSON.stringify(found), command).not.toContain(WORD);
    }
    const [kept] = bash("AWS_PROFILE=sandbox aws s3 ls");
    expect(kept.summary).toBe("AWS_PROFILE=sandbox aws s3 ls");
  });
});

describe("policy engine vocabulary", () => {
  it("names class, kind and effect for the policy's argument rules", () => {
    const [c] = bash("aws s3 rm s3://bucket/key --profile acme-prod");
    expect(gatePolicyAction("Bash", c)).toEqual({
      toolName: "Bash",
      capability: "gate:cloud-prod",
      toolArgs: {
        class: "cloud-prod",
        kind: "aws",
        effect: "write",
        classKind: "cloud-prod/aws",
        classEffect: "cloud-prod/write",
        target: "s3 rm @acme-prod",
      },
    });
  });

  it("has a default rule for every kind except the ones left open on purpose", () => {
    const rules = DEFAULT_FLEET_POLICY.approvals?.highBlastRadiusArgRules ?? [];
    const asks = (cls: string, kind: string, effect: string): boolean =>
      rules.some(
        (r) =>
          (r.argPath === "class" && r.match === cls) ||
          (r.argPath === "classKind" && r.match === `${cls}/${kind}`) ||
          (r.argPath === "classEffect" && r.match === `${cls}/${effect}`)
      );
    const open = ["push-merge-main/git-push-force", "spend-outward/github-write"];
    for (const [cls, kinds] of Object.entries(GATE_KINDS)) {
      for (const kind of kinds) {
        expect(asks(cls, kind, "write"), `${cls}/${kind}`).toBe(!open.includes(`${cls}/${kind}`));
      }
    }
    expect(asks("cloud-prod", "aws", "read")).toBe(false);
    expect(DEFAULT_FLEET_POLICY.mode).toBe("advisory");
  });
});
