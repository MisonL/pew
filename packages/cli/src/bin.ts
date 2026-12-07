#!/usr/bin/env node
import { runMain } from "@nocoo/base-cli";
import { main } from "./cli.js";
import { withStrictOptions } from "./utils/strict-options.js";

runMain(withStrictOptions(main));
