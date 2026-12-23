#!/usr/bin/env node

/**
 * Fast entry of `awp gate hook`: the same hook without loading the rest of the
 * CLI, which costs more start-up time than a tool call should wait for.
 * Without an argument it is the shadow hook, which never blocks.
 * `awp gate install` points a project's Claude Code settings at this file.
 */

import { gateEnforceMain, gateHookMain, gatePostMain } from "./lib/gate-hook.js";

// `--enforce`: the synchronous hook that can stop a call. `--post`: its PostToolUse side.
// `--user`: installed in the user's settings; acts only in the fleet's installed projects.
const userScope = process.argv.includes("--user");
if (process.argv.includes("--enforce")) void gateEnforceMain({ userScope });
else if (process.argv.includes("--post")) void gatePostMain();
else void gateHookMain({ userScope });
