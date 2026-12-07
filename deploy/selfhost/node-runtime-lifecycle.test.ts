import { connect, createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerServer } from "./node-runtime";

/**
 * Lifecycle branches of createWorkerServer that need a real listener: port
 * collisions, raw-socket request conversion, post-listen server errors and a
 * repeated close.
 */

const worker = {
  async fetch(): Promise<Response> {
    return Response.json({ ok: true });
  },
};

/** Send raw HTTP bytes and resolve with the whole response as text. */
function rawRequest(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = connect(port, "127.0.0.1", () => socket.end(payload));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
    socket.setTimeout(10_000, () => socket.destroy(new Error("raw request timed out")));
  });
}

describe("createWorkerServer lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects listen when the port is already taken", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as { port: number }).port;
    try {
      const server = createWorkerServer({ worker, env: {}, port, hostname: "127.0.0.1" });
      await expect(server.listen()).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("routes post-listen server errors to the injected handler", async () => {
    const errors: unknown[] = [];
    const server = createWorkerServer({ worker, env: {}, port: 0, onServerError: (error) => errors.push(error) });
    const handle = await server.listen();
    try {
      const boom = new Error("accept loop failed");
      handle.server.emit("error", boom);
      expect(errors).toEqual([boom]);
    } finally {
      await handle.close();
    }
  });

  it("falls back to console.error when no error handler is injected", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = createWorkerServer({ worker, env: {}, port: 0 });
    const handle = await server.listen();
    try {
      handle.server.emit("error", new Error("no handler"));
      const logged = spy.mock.calls.flat().map(String).join(" ");
      expect(logged).toContain("worker server error");
    } finally {
      await handle.close();
    }
  });

  it("converts a raw HTTP/1.0 request without a Host header and duplicate headers", async () => {
    // fetch() always sends Host; a raw client (curl --http1.0, a script) need
    // not. The Request bridge must still build a valid URL from the localhost
    // fallback, and Node hands repeated headers as an array that must be
    // appended rather than stringified.
    const echo = {
      async fetch(request: Request): Promise<Response> {
        return Response.json({ url: request.url, multi: request.headers.get("x-multi") });
      },
    };
    const server = createWorkerServer({ worker: echo, env: {}, port: 0, hostname: "127.0.0.1" });
    const handle = await server.listen();
    try {
      const raw = await rawRequest(handle.port, "GET /hello HTTP/1.0\r\nX-Multi: a\r\nX-Multi: b\r\n\r\n");
      expect(raw).toContain("200 OK");
      expect(raw).toContain("http://localhost/hello");
      expect(raw).toContain("a, b");
    } finally {
      await handle.close();
    }
  });

  it("rejects a second close instead of resolving a server that is gone", async () => {
    const server = createWorkerServer({ worker, env: {}, port: 0 });
    const handle = await server.listen();
    await handle.close();
    await expect(handle.close()).rejects.toMatchObject({ code: "ERR_SERVER_NOT_RUNNING" });
  });
});
