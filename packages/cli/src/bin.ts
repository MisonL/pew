#!/usr/bin/env node
import { runMain } from "@nocoo/base-cli";
import { main } from "./cli.js";
import { enforceRootArgs, withStrictOptions } from "./utils/strict-options.js";

// Reject unknown root-level flags before anything runs. The root run() only
// fires after a subcommand finishes, so checking there would let
// `pew --code login` open the interactive browser flow first and report the
// typo only when it exits.
if (enforceRootArgs(process.argv.slice(2), Object.keys(main.subCommands ?? {}))) {
  runMain(withStrictOptions(main));
}
