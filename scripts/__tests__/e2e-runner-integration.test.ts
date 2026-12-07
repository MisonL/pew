import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { ensurePortFree } from "../e2e-utils";

/**
 * Real-runner integration cases: each spawns `scripts/run-e2e.ts` as a real
 * child (one of them boots the actual `next dev` server) to verify the
 * runner's own cleanup paths — owned D1 directory removal, listener release
 * and signal handling. Split out of the unit suite (excluded in
 * vitest.config.ts, run by vitest.runner.config.ts): measured alone these
 * took 99–305 s on an idle machine and dominated the whole L1 lane.
 */
describe("E2E runner integration", () => {
  it("cleans migrated state when interrupted before binding startup", async () => {
    const root = mkdtempSync(join(tmpdir(), "pew-signal-test-"));
    const child = spawn("bun", ["--no-env-file", "scripts/run-e2e.ts"], { env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, E2E_PORT: "37020", PEW_E2E_DIST_DIR: ".next-e2e-unit" }, stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise<number | null>((done) => child.once("exit", done));
    try {
      let output = "";
      child.stdout.on("data", (data) => { output += data; });
      child.stderr.on("data", (data) => { output += data; });
      const started = Date.now();
      while (!readdirSync(root).some((name) => name.startsWith("pew-e2e-"))) {
        if (child.exitCode !== null || Date.now() - started > 10_000) throw new Error(`No owned state created: ${output}`);
        await new Promise((done) => setTimeout(done, 50));
      }
      child.kill("SIGTERM");
      expect(await exited, output).not.toBe(0);
      expect(readdirSync(root).filter((name) => name.startsWith("pew-e2e-")), output).toEqual([]);
      expect(existsSync(root)).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exited; }
      rmSync(root, { recursive: true, maxRetries: 3, retryDelay: 100 });
    }
    // Outer budget must exceed the inner legal worst case: 10s state poll +
    // SIGTERM cleanup (5s server kill wait + 30s dispose + 30s forced exit).
    // A wedged child would otherwise fail this test on vitest's timeout
    // instead of producing its own diagnostic.
  }, 90_000);

  it("cleans D1 and the listener after a started server is interrupted", async () => {
    const root = mkdtempSync(join(tmpdir(), "pew-started-test-"));
    const child = spawn("bun", ["--no-env-file", "scripts/run-e2e.ts"], { env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, E2E_PORT: "37021", PEW_E2E_DIST_DIR: ".next-e2e-unit" }, stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise<number | null>((done) => child.once("exit", done));
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    try {
      // Poll budget is a hang detector, not a performance budget, and it must
      // sit above the runner's own 900s readiness deadline: a slower inner
      // deadline would make this report "Server did not start" instead of
      // the runner's own diagnostic.
      const started = Date.now();
      while (!output.includes("Local:")) {
        if (child.exitCode !== null || Date.now() - started > 900_000) throw new Error(`Server did not start: ${output}`);
        await new Promise((done) => setTimeout(done, 50));
      }
      child.kill("SIGTERM");
      expect(await exited, output).not.toBe(0);
      expect(readdirSync(root).filter((name) => name.startsWith("pew-e2e-")), output).toEqual([]);
      await expect(ensurePortFree("37021")).resolves.toBeUndefined();
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exited; }
      rmSync(root, { recursive: true, maxRetries: 3, retryDelay: 100 });
    }
    // Outer budget above the inner legal worst case: 900s readiness poll +
    // SIGTERM cleanup (5s kill wait + 30s dispose + 30s forced exit).
  }, 1_200_000);

  it("cleans D1 when the Next process fails to start", async () => {
    const root = mkdtempSync(join(tmpdir(), "pew-start-failure-"));
    // Pick the port from the kernel instead of pinning 37022. A fixed port
    // collides with whatever else the test process has bound at that moment —
    // CI failed this case with `EADDRINUSE 127.0.0.1:37022`, and the message
    // surfaced as "E2E server exited 23" because the runner's own pre-flight
    // probe was what failed, not the fake Next that exits 23. Binding and
    // releasing first is not enough on its own; ask the kernel for a free one
    // and give the child that.
    const port = await new Promise<number>((done, reject) => {
      const srv = createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const address = srv.address();
        const assigned = typeof address === "object" && address !== null ? address.port : 0;
        srv.close((error) => (error ? reject(error) : done(assigned)));
      });
    });
    expect(port).toBeGreaterThanOrEqual(1024);
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), `#!/bin/sh\ncase "$1" in */next/dist/bin/next) exit 23;; esac\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
    const child = spawn("bun", ["--no-env-file", "scripts/run-e2e.ts"], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, TMPDIR: root, E2E_PORT: String(port), PEW_E2E_DIST_DIR: ".next-e2e-unit" }, stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise<number | null>((done) => child.once("exit", done));
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    try {
      expect(await exited, output).not.toBe(0);
      expect(output).toContain("E2E server exited 23");
      expect(readdirSync(root).filter((name) => name.startsWith("pew-e2e-")), output).toEqual([]);
      await expect(ensurePortFree(String(port))).resolves.toBeUndefined();
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exited; }
      rmSync(root, { recursive: true, maxRetries: 3, retryDelay: 100 });
    }
    // Inner worst case: the startup budget (900s) + 30s dispose + 30s forced
    // exit; keep the outer budget strictly above it so a wedged child surfaces
    // its own "startup timed out" diagnostic instead of a vitest timeout.
  }, 1_200_000);
});
