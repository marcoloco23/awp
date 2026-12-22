# Quick start

## Build the checkout

Use Node.js 22.13 or later and npm. Run these commands from a new checkout.

```sh
git clone https://github.com/marcoloco23/awp.git
cd awp
npm ci
npm run build
```

## Create a local workspace

Choose an empty directory for the example. Keep the source checkout separate from live agent data.

```sh
export AWP_WORKSPACE="$PWD/../awp-demo"
node_modules/.bin/awp init "$AWP_WORKSPACE" --with-examples
(cd "$AWP_WORKSPACE" && node "$OLDPWD/packages/awp-cli/dist/index.js" validate)
```

Inspect the workspace manifest under `.awp/`, the agent identity in `IDENTITY.md` and the governance rules in `SOUL.md`. Run `node_modules/.bin/awp --help` in the checkout to see the CLI commands.

## Open the dashboard

```sh
npm run start -w packages/awp-dashboard
```

Visit [the dashboard](http://localhost:3000) for workspace data or [the observatory](http://localhost:3000/observatory?view=evidence) for a recorded fleet. Neither step requires model credentials.

## Run a study

Follow the [operations study instructions](../examples/experiments/operations.md). The study writes snapshots under the checkout. Start the dashboard with AWP_WORKSPACE set to the checkout root to follow them. Give OPENAI_API_KEY only to the runner.

For offline verification, run `node examples/experiments/audit-operations.mjs` in the built checkout.
