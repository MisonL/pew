#!/usr/bin/env bun
/**
 * Pre-commit static-gate self-test: negative probes in an isolated worktree
 * with read-only node_modules reuse, optional timing on the invoking
 * repository.
 *
 * The hook runs only the index-snapshot static gate (strict tsc across five
 * packages, Biome with --error-on-warnings, and the AST gates). Unit tests and
 * coverage belong to the CI `quality` job, so this self-test proves the static
 * gate rejects — it does not assert that a test suite ran.
 *
 * Usage:
 *   bun scripts/l1-gate-selftest.ts           # probes only
 *   bun scripts/l1-gate-selftest.ts --measure # add cold/warm pre-commit timing
 */

import { spawnSync } from "node:child_process";
import {
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { probePassed } from "./l1-gate-selftest-lib.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hook = join(repoRoot, ".husky", "pre-commit");
const probeSource = join(repoRoot, "packages/core/src/l1-probe.ts");
const probeTest = join(repoRoot, "packages/core/src/l1-probe.test.ts");

const PROBE_REL_SOURCE = "packages/core/src/l1-probe.ts";
const PROBE_REL_TEST = "packages/core/src/l1-probe.test.ts";

type ProbeResult = {
	id: string;
	expectReject: boolean;
	status: number | null;
	signal: NodeJS.Signals | null;
	ok: boolean;
	detail: string;
};

type MeasureResult = {
	coldMs: number;
	warmMs: number;
	coldExit: number | null;
	warmExit: number | null;
};

function git(args: string[], cwd: string) {
	return spawnSync("git", args, { cwd, encoding: "utf8" });
}

function bunDir(): string {
	const which = spawnSync("sh", ["-c", "command -v bun"], {
		encoding: "utf8",
	}).stdout.trim();
	if (!which) {
		throw new Error("bun is required on PATH for l1-gate-selftest");
	}
	return dirname(which);
}

function runHook(
	cwd: string,
	env: NodeJS.ProcessEnv = {},
	timeoutMs?: number,
): spawnSync.SpawnSyncReturns<string> {
	return spawnSync("/bin/sh", ["-e", hook], {
		cwd,
		env: {
			...process.env,
			PATH: `${bunDir()}:${repoRoot}/node_modules/.bin:${process.env.PATH ?? ""}`,
			// A caller env may override the environment (the missing-bun probe
			// replaces PATH), but never the probe identity: a hook that commits
			// must not be able to fall back to the repository's own identity.
			...env,
			GIT_AUTHOR_NAME: "l1-gate-selftest",
			GIT_AUTHOR_EMAIL: "l1-selftest@pew.local",
			GIT_COMMITTER_NAME: "l1-gate-selftest",
			GIT_COMMITTER_EMAIL: "l1-selftest@pew.local",
		},
		encoding: "utf8",
		timeout: timeoutMs,
	});
}

function readProbeBaseline(): { source: string; test: string } {
	return {
		source: readFileSync(probeSource, "utf8"),
		test: readFileSync(probeTest, "utf8"),
	};
}

function stageFile(wt: string, rel: string, body: string): void {
	writeFileSync(join(wt, rel), body);
	const r = git(["add", rel], wt);
	if (r.status !== 0) {
		throw new Error(`git add failed: ${r.stderr}`);
	}
}

function stageIndexOnlyGoodWorktree(
	wt: string,
	rel: string,
	stagedBody: string,
	worktreeBody: string,
): void {
	writeFileSync(join(wt, rel), stagedBody);
	git(["add", rel], wt);
	writeFileSync(join(wt, rel), worktreeBody);
}

function resetProbe(wt: string, baseline: { source: string; test: string }): void {
	writeFileSync(join(wt, PROBE_REL_SOURCE), baseline.source);
	writeFileSync(join(wt, PROBE_REL_TEST), baseline.test);
	git(["reset", "HEAD", "--", PROBE_REL_SOURCE, PROBE_REL_TEST], wt);
	git(["checkout", "--", PROBE_REL_SOURCE, PROBE_REL_TEST], wt);
}

function setupWorktree(): { wt: string; cleanup: () => void } {
	const owned = mkdtempSync(join(tmpdir(), "pew-l1-selftest-"));
	const wt = join(owned, "wt");
	// The teardown below runs `git worktree remove --force`; assert the paths
	// it can touch are the ones this script created, so a future refactor
	// cannot aim it at another worktree.
	if (!owned.startsWith(tmpdir()) || !wt.startsWith(`${owned}/`)) {
		throw new Error(`probe worktree path ${wt} is not inside the probe temp directory ${owned}`);
	}
	// `git -C <worktree> config user.*` writes the SHARED .git/config: the
	// probe identity used to leak into the invoking repository and every
	// later commit of the maintainer's ran as l1-gate-selftest. No current
	// hook path commits, so the GIT_AUTHOR_*/GIT_COMMITTER_* that runHook
	// pins are reserved for a future hook that does; the teardown below fails
	// the run if the repo's own identity changed anyway.
	const configBefore = {
		email: git(["-C", repoRoot, "config", "--get", "user.email"], repoRoot).stdout,
		name: git(["-C", repoRoot, "config", "--get", "user.name"], repoRoot).stdout,
	};
	// Everything that must happen whether setup, probes or cleanup went wrong:
	// remove the probe worktree and temp directory, then verify the shared
	// identity was not touched. Problems are returned instead of thrown so a
	// caller's original error is never replaced by its own teardown.
	const settle = (): string[] => {
		const problems: string[] = [];
		const removed = git(["-C", repoRoot, "worktree", "remove", "--force", wt], repoRoot);
		if (removed.status !== 0) {
			// A locked worktree needs the double force; anything that still
			// fails here must be reported — a dangling registration is
			// exactly what this teardown exists to prevent.
			const forced = git(
				["-C", repoRoot, "worktree", "remove", "--force", "--force", wt],
				repoRoot,
			);
			if (forced.status !== 0) {
				problems.push(
					`removing the probe worktree registration failed: ${forced.stderr.trim()}`,
				);
			}
		}
		try {
			rmSync(owned, { recursive: true, force: true });
		} catch (e) {
			problems.push(`removing the probe temp directory failed: ${String(e)}`);
		}
		const configAfter = {
			email: git(["-C", repoRoot, "config", "--get", "user.email"], repoRoot).stdout,
			name: git(["-C", repoRoot, "config", "--get", "user.name"], repoRoot).stdout,
		};
		if (configAfter.email !== configBefore.email || configAfter.name !== configBefore.name) {
			problems.push(
				`l1-gate-selftest changed the repository's git identity: user.email ${JSON.stringify(configBefore.email)} -> ${JSON.stringify(configAfter.email)}, user.name ${JSON.stringify(configBefore.name)} -> ${JSON.stringify(configAfter.name)}`,
			);
		}
		return problems;
	};
	try {
		const add = git(["-C", repoRoot, "worktree", "add", "--detach", wt, "HEAD"], repoRoot);
		if (add.status !== 0) {
			throw new Error(`worktree add failed: ${add.stderr}`);
		}
		const link = spawnSync(
			"sh",
			[join(repoRoot, "scripts/snapshot-node-modules.sh"), repoRoot, wt],
			{ encoding: "utf8" },
		);
		if (link.status !== 0) {
			throw new Error(`snapshot-node-modules failed: ${link.stderr}`);
		}
	} catch (e) {
		// A half-set-up probe must not leak its worktree registration or its
		// temp directory into the invoking repository, and it must not touch
		// the shared identity: settle checks both before the setup failure is
		// rethrown.
		const problems = settle();
		if (problems.length > 0) {
			throw new AggregateError(
				[e, ...problems],
				"l1-gate-selftest: setup failed and teardown reported problems",
			);
		}
		throw e;
	}
	return {
		wt,
		cleanup: () => {
			const problems = settle();
			if (problems.length > 0) {
				throw new Error(problems.join("; "));
			}
		},
	};
}

function runProbes(wt: string, baseline: { source: string; test: string }): ProbeResult[] {
	const results: ProbeResult[] = [];
	const push = (
		id: string,
		expectReject: boolean,
		run: ReturnType<typeof runHook>,
		extraOk = true,
		detail = "",
	) => {
		results.push({
			id,
			expectReject,
			status: run.status,
			signal: run.signal,
			ok: probePassed(expectReject, run.status, run.signal, extraOk),
			detail,
		});
	};

	push("healthy", false, runHook(wt), true, "full gate");
	resetProbe(wt, baseline);

	stageFile(wt, "packages/core/src/l1-probe-lint.ts", "var l1ProbeLintBad = 1;\nexport {};\n");
	const lint = runHook(wt);
	push("lint-error", true, lint, true, "biome var");
	git(["reset", "HEAD", "--", "packages/core/src/l1-probe-lint.ts"], wt);
	rmSync(join(wt, "packages/core/src/l1-probe-lint.ts"), { force: true });
	resetProbe(wt, baseline);

	const biomeBase = JSON.parse(readFileSync(join(repoRoot, "biome.json"), "utf8")) as {
		overrides?: unknown[];
	};
	const biomeWarn = {
		...biomeBase,
		overrides: [
			...(biomeBase.overrides ?? []),
			{
				includes: ["packages/core/src/l1-probe-lint-warn.ts"],
				linter: { rules: { suspicious: { noConsole: "warn" } } },
			},
		],
	};
	stageFile(wt, "biome.json", `${JSON.stringify(biomeWarn, null, "\t")}\n`);
	stageFile(wt, "packages/core/src/l1-probe-lint-warn.ts", 'console.log("warn");\nexport {};\n');
	const lw = runHook(wt);
	push("lint-warning-only", true, lw, true, "warn escalated");
	git(["reset", "HEAD", "--", "biome.json", "packages/core/src/l1-probe-lint-warn.ts"], wt);
	git(["checkout", "--", "biome.json"], wt);
	rmSync(join(wt, "packages/core/src/l1-probe-lint-warn.ts"), { force: true });
	resetProbe(wt, baseline);

	stageFile(wt, PROBE_REL_SOURCE, `${baseline.source}\nexport const l1TypeBroken: number = "x";\n`);
	push("type-error", true, runHook(wt), true, "parallel tsc");
	resetProbe(wt, baseline);

	stageFile(wt, PROBE_REL_TEST, baseline.test.replace("it(", "it.only("));
	push("focused-only", true, runHook(wt), true, "noFocusedTests");
	resetProbe(wt, baseline);

	stageFile(wt, PROBE_REL_TEST, baseline.test.replace("it(", "it.skip("));
	push("skipped-test", true, runHook(wt), true, "noSkippedTests");
	resetProbe(wt, baseline);

	// The static gate must judge the INDEX, not the worktree: a type error is
	// staged while the worktree keeps the good copy. A wrong test expectation
	// would no longer do here — the hook does not run the suite.
	stageIndexOnlyGoodWorktree(
		wt,
		PROBE_REL_SOURCE,
		`${baseline.source}\nexport const l1IndexOnly: number = "x";\n`,
		baseline.source,
	);
	push("index-bad-worktree-good", true, runHook(wt), true, "checkout-index");
	resetProbe(wt, baseline);

	stageFile(
		wt,
		PROBE_REL_TEST,
		baseline.test.replace("expect(l1ProbeOk()).toBe(true)", "expect(l1ProbeOk()).toBe(false)"),
	);
	push("missing-bun", true, runHook(wt, { PATH: "/usr/bin:/bin" }), true, "PATH without bun");
	resetProbe(wt, baseline);

	const interrupted = runHook(wt, {}, 3_000);
	push(
		"timeout-interrupt",
		true,
		interrupted,
		interrupted.status !== 0 ||
			interrupted.signal === "SIGTERM" ||
			interrupted.error?.message.includes("ETIMEDOUT") === true,
		interrupted.error?.message ?? interrupted.signal ?? String(interrupted.status),
	);
	resetProbe(wt, baseline);

	return results;
}

function clearRunnerCaches(): void {
	for (const dir of [
		join(repoRoot, "node_modules/.cache/vitest"),
		join(repoRoot, "node_modules/.cache/xdg"),
	]) {
		rmSync(dir, { recursive: true, force: true });
	}
}

function measurePreCommit(): MeasureResult {
	clearRunnerCaches();
	const coldT0 = Date.now();
	const coldRun = runHook(repoRoot);
	const coldMs = Date.now() - coldT0;
	const warmT0 = Date.now();
	const warmRun = runHook(repoRoot);
	const warmMs = Date.now() - warmT0;
	return {
		coldMs,
		warmMs,
		coldExit: coldRun.status,
		warmExit: warmRun.status,
	};
}

function main(): void {
	const measure = process.argv.includes("--measure");
	const baseline = readProbeBaseline();
	const { wt, cleanup } = setupWorktree();
	// Ctrl-C / CI timeouts must not leave the probe worktree registered: the
	// in-process try/catch cannot see a signal kill, so tear down here and
	// exit with the conventional status.
	let cleanedUp = false;
	const runCleanup = (): unknown => {
		if (cleanedUp) return undefined;
		cleanedUp = true;
		try {
			cleanup();
			return undefined;
		} catch (e) {
			return e;
		}
	};
	const onSignal = (signal: NodeJS.Signals): void => {
		const error = runCleanup();
		if (error !== undefined) {
			console.error(String(error));
		}
		process.exit(signal === "SIGINT" ? 130 : 143);
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	let probeResults: ProbeResult[] = [];
	let probeError: unknown;
	let probesThrew = false;
	try {
		probeResults = runProbes(wt, baseline);
	} catch (e) {
		probesThrew = true;
		probeError = e;
	}
	const cleanupError = runCleanup();
	const cleanupThrew = cleanupError !== undefined;
	if (probesThrew && cleanupThrew) {
		// Report both: a cleanup failure (for example the identity guard) must
		// not hide why the probes themselves stopped.
		throw new AggregateError(
			[probeError, cleanupError],
			"l1-gate-selftest: probes threw and cleanup failed",
		);
	}
	if (probesThrew) {
		throw probeError;
	}
	if (cleanupThrew) {
		throw cleanupError;
	}

	const failures = probeResults.filter((p) => !p.ok);
	if (failures.length > 0) {
		for (const f of failures) {
			console.error(`PROBE FAIL ${f.id}: ${f.detail} status=${f.status} signal=${f.signal}`);
		}
		process.exit(1);
	}

	const timings = measure ? measurePreCommit() : null;
	const report = { probes: probeResults, measure: timings };
	console.log(JSON.stringify(report, null, 2));

	if (timings && (timings.coldExit !== 0 || timings.warmExit !== 0)) {
		console.error("measure: pre-commit did not pass on the invoking worktree");
		process.exit(1);
	}
}

main();
