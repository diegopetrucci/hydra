import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import type { SessionEnd, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createTestModels } from "../src/models.js";
import { createShutdown } from "../src/shutdown.js";
import { exitOnSessionFailure } from "../src/session-failure.js";

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

function make(over: Partial<Parameters<typeof createShutdown>[0]> = {}) {
  const order: string[] = [];
  const lines: string[] = [];
  const codes: number[] = [];
  const forceExit = vi.fn();
  const shutdown = createShutdown({
    writeStderr: (l) => lines.push(l),
    inFlight: () => [],
    closeCore: async () => void order.push("core"),
    closeHarness: async () => void order.push("harness"),
    setExitCode: (c) => void codes.push(c),
    forceExit,
    ...over,
  });
  return { shutdown, order, lines, codes, forceExit };
}

afterEach(() => vi.useRealTimers());

describe("shutdown", () => {
  it("keeps the first cleanup but uses the highest exit code requested", async () => {
    let release!: () => void;
    const pending = new Promise<void>((r) => (release = r));
    const t = make({ inFlight: () => [pending] });
    const first = t.shutdown(0, "stdin closed\n");
    const later = t.shutdown(1, "session failed\n");
    expect(later).toBe(first);
    release();
    await first;
    expect(t.codes).toEqual([1]);
    expect(t.lines).toEqual(["stdin closed\n"]);
  });

  it("force-exits with the raised code when the backstop fires", async () => {
    vi.useFakeTimers();
    const t = make({ inFlight: () => [new Promise<void>(() => {})], backstopMs: 10 });
    void t.shutdown(0, "x\n");
    void t.shutdown(1, "y\n");
    await vi.advanceTimersByTimeAsync(20);
    expect(t.forceExit).toHaveBeenCalledWith(1);
  });

  it("drains in-flight, then closes core and harness, then sets the exit code", async () => {
    let release!: () => void;
    const pending = new Promise<void>((r) => (release = r));
    const t = make({ inFlight: () => [pending] });
    const done = t.shutdown(0, "stdin closed\n");
    await flush();
    expect(t.lines).toEqual(["stdin closed\n"]);
    expect(t.order).toEqual([]);
    release();
    await done;
    expect(t.order).toEqual(["core", "harness"]);
    expect(t.codes).toEqual([0]);
  });

  it("session failure calls shutdown(1)", async () => {
    const shutdown = vi.fn();
    exitOnSessionFailure(Promise.resolve({ kind: "failed", error: new Error("disk secret") }), {
      shutdown,
    });
    await flush();
    expect(shutdown).toHaveBeenCalledOnce();
    const [code, line] = shutdown.mock.calls[0] as [number, string];
    expect(code).toBe(1);
    expect(line).toMatch(/Session failed/);
    expect(line).not.toMatch(/secret/);
  });

  it("a failing Storage commit settles harness.closed as failed and shuts the daemon down", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hydra-shutdown-"));
    try {
      const inner = await openNodeSqliteStorage(join(dir, "harness.sqlite"));
      let failing = false;
      const commit = inner.commit.bind(inner);
      const storage: Storage = inner;
      storage.commit = (...args) =>
        failing ? Promise.reject(new Error("disk secret")) : commit(...args);
      const { models } = await createTestModels();
      const harness = await Harness.open(
        storage,
        { models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
      );

      const shutdown = vi.fn();
      exitOnSessionFailure(harness.closed, { shutdown });
      await flush();
      expect(shutdown).not.toHaveBeenCalled();

      failing = true;
      await expect(
        harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: { model: { provider: "faux", modelId: "faux-1" }, instructions: "x" },
          },
          BACKGROUND_CONTEXT,
        ),
      ).rejects.toBeDefined();

      const end: SessionEnd = await harness.closed;
      expect(end.kind).toBe("failed");
      await flush();
      expect(shutdown).toHaveBeenCalledOnce();
      const [code, line] = shutdown.mock.calls[0] as [number, string];
      expect(code).toBe(1);
      expect(line).toMatch(/Session failed/);
      expect(line).not.toMatch(/secret/);
      failing = false;
      await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("session failure ignores a normal close", async () => {
    const shutdown = vi.fn();
    exitOnSessionFailure(Promise.resolve({ kind: "closed" }), { shutdown });
    await flush();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("is idempotent: first code wins and a later stdin close keeps 1", async () => {
    const t = make();
    await t.shutdown(1, "failed\n");
    await t.shutdown(0, "stdin closed\n");
    expect(t.codes).toEqual([1]);
    expect(t.lines).toEqual(["failed\n"]);
    expect(t.order).toEqual(["core", "harness"]);
  });

  it("completes with the exit code when closes reject (SessionFailed)", async () => {
    const t = make({
      closeCore: () => Promise.reject(new Error("SessionFailed")),
      closeHarness: () => Promise.reject(new Error("SessionFailed")),
    });
    await expect(t.shutdown(1, "failed\n")).resolves.toBeUndefined();
    expect(t.codes).toEqual([1]);
  });

  it("backstop force-exits with the code passed in", async () => {
    vi.useFakeTimers();
    const t = make({ inFlight: () => [new Promise(() => {})] });
    void t.shutdown(1, "failed\n");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(t.forceExit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.forceExit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
