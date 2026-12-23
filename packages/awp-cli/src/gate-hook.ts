#!/usr/bin/env node

/**
 * Fast entry of `awp gate hook`: the same hook without loading the rest of the
 * CLI, which costs more start-up time than a tool call should wait for.
 * `awp gate install` points a project's Claude Code settings at this file.
 */

import { gateHookMain } from "./lib/gate-hook.js";

void gateHookMain();
