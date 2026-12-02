/**
 * active-provider.test.ts
 *
 * The active-provider rules (pure), the file that remembers them, and the device
 * id the ChatGPT sign-in sends. No network.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_PROVIDER_STATE,
  ProviderStateStore,
  nextState,
  repairState,
} from "../src/active-provider.js";
import type { ProviderState } from "../src/active-provider.js";
import { loadOrCreateDeviceId } from "../src/device-id.js";

const ORDER = ["anthropic", "openai"];
const state = (active: string | null, explicit = false): ProviderState => ({
  version: 1,
  active,
  explicit,
});
const set = (...ids: string[]) => new Set(ids);

describe("nextState", () => {
  it("the first sign-in makes its provider active", () => {
    expect(
      nextState(
        EMPTY_PROVIDER_STATE,
        { kind: "signedIn", providerId: "openai" },
        set("openai"),
        ORDER,
      ),
    ).toEqual(state("openai"));
  });

  it("without a pick the most recent sign-in wins, re-auth of the older one included", () => {
    let s = state("anthropic");
    s = nextState(s, { kind: "signedIn", providerId: "openai" }, set("anthropic", "openai"), ORDER);
    expect(s).toEqual(state("openai"));
    s = nextState(
      s,
      { kind: "signedIn", providerId: "anthropic" },
      set("anthropic", "openai"),
      ORDER,
    );
    expect(s).toEqual(state("anthropic"));
  });

  it("a pick sticks across a later sign-in and across re-auth", () => {
    const both = set("anthropic", "openai");
    let s = nextState(state("anthropic"), { kind: "pick", providerId: "openai" }, both, ORDER);
    expect(s).toEqual(state("openai", true));
    s = nextState(s, { kind: "signedIn", providerId: "anthropic" }, both, ORDER);
    expect(s).toEqual(state("openai", true));
    s = nextState(s, { kind: "signedIn", providerId: "openai" }, both, ORDER);
    expect(s).toEqual(state("openai", true));
  });

  it("a sign-in replaces a pick whose provider is no longer signed in", () => {
    const s = nextState(
      state("openai", true),
      { kind: "signedIn", providerId: "anthropic" },
      set("anthropic"),
      ORDER,
    );
    expect(s).toEqual(state("anthropic"));
  });

  it("a pick of a provider that is not signed in changes nothing", () => {
    const s = state("anthropic");
    expect(nextState(s, { kind: "pick", providerId: "openai" }, set("anthropic"), ORDER)).toBe(s);
  });

  it("signing out of the active provider falls back to the other and drops the pick", () => {
    expect(
      nextState(
        state("openai", true),
        { kind: "signedOut", providerId: "openai" },
        set("anthropic"),
        ORDER,
      ),
    ).toEqual(state("anthropic"));
  });

  it("signing out of the only provider leaves none active", () => {
    expect(
      nextState(
        state("anthropic", true),
        { kind: "signedOut", providerId: "anthropic" },
        set(),
        ORDER,
      ),
    ).toEqual(state(null));
  });

  it("signing out of a provider that is not active changes nothing", () => {
    const s = state("anthropic", true);
    expect(nextState(s, { kind: "signedOut", providerId: "openai" }, set("anthropic"), ORDER)).toBe(
      s,
    );
  });

  it("signing out while an ambient key keeps the provider signed in changes nothing", () => {
    const s = state("anthropic", true);
    expect(
      nextState(s, { kind: "signedOut", providerId: "anthropic" }, set("anthropic"), ORDER),
    ).toBe(s);
  });
});

describe("repairState", () => {
  it("keeps an active provider that is signed in", () => {
    const s = state("openai", true);
    expect(repairState(s, set("anthropic", "openai"), ORDER)).toBe(s);
  });

  it("moves an active provider that is not signed in to the other, or to none", () => {
    expect(repairState(state("openai", true), set("anthropic"), ORDER)).toEqual(state("anthropic"));
    expect(repairState(state("openai", true), set(), ORDER)).toEqual(state(null));
  });

  it("picks the first signed-in provider in order when none was active", () => {
    expect(repairState(state(null), set("anthropic", "openai"), ORDER)).toEqual(state("anthropic"));
    expect(repairState(state(null), set("openai"), ORDER)).toEqual(state("openai"));
  });
});

describe("ProviderStateStore", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "hydra-provider-state-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("round-trips a state in a 0600 file", async () => {
    const store = new ProviderStateStore(dir);
    expect(await store.load(ORDER)).toBeUndefined();
    await store.save(state("openai", true));
    expect(await new ProviderStateStore(dir).load(ORDER)).toEqual(state("openai", true));
    expect((await stat(join(dir, "provider-state.json"))).mode & 0o777).toBe(0o600);
  });

  it("reads malformed content as no pick, with one log line and no contents", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    const path = join(dir, "provider-state.json");
    for (const bad of [
      "not json SENTINEL_STATE",
      JSON.stringify({ version: 2, active: "openai", explicit: false }),
      JSON.stringify({ version: 1, active: "nope", explicit: false }),
      JSON.stringify({ version: 1, active: null, explicit: true }),
      JSON.stringify({ version: 1, active: "openai", explicit: "yes" }),
    ]) {
      await writeFile(path, bad);
      expect(await new ProviderStateStore(dir).load(ORDER)).toBeUndefined();
    }
    expect(lines).toHaveLength(5);
    expect(lines.join("")).not.toContain("SENTINEL_STATE");
  });

  it("fails loudly on a read error that is not a missing file", async () => {
    const path = join(dir, "provider-state.json");
    await writeFile(path, JSON.stringify(state("openai")));
    await chmod(path, 0o000);
    try {
      if (process.getuid?.() === 0) return; // root can read anything
      await expect(new ProviderStateStore(dir).load(ORDER)).rejects.toThrow();
    } finally {
      await chmod(path, 0o600);
    }
  });

  it("keeps the state in memory without a directory", async () => {
    const store = new ProviderStateStore();
    await store.save(state("anthropic"));
    expect(await store.load(ORDER)).toEqual(state("anthropic"));
  });
});

describe("loadOrCreateDeviceId", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "hydra-device-id-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it("creates a UUID in a 0600 file and returns the same one afterwards", async () => {
    const first = await loadOrCreateDeviceId(dir);
    expect(first).toMatch(UUID);
    expect(await loadOrCreateDeviceId(dir)).toBe(first);
    expect((await stat(join(dir, "device-id"))).mode & 0o777).toBe(0o600);
  });

  it("replaces a file that is not a UUID", async () => {
    await writeFile(join(dir, "device-id"), "not-a-uuid");
    const id = await loadOrCreateDeviceId(dir);
    expect(id).toMatch(UUID);
    expect((await readFile(join(dir, "device-id"), "utf-8")).trim()).toBe(id);
  });

  it("gives overlapping first loads one id", async () => {
    const ids = await Promise.all([1, 2, 3, 4].map(() => loadOrCreateDeviceId(dir)));
    expect(new Set(ids).size).toBe(1);
    expect(await loadOrCreateDeviceId(dir)).toBe(ids[0]);
  });

  it("makes an existing valid file private", async () => {
    const path = join(dir, "device-id");
    await writeFile(path, "0b9b7d1e-4f0a-4a55-9d57-2f6a3d3f0c11\n", { mode: 0o644 });
    await chmod(path, 0o644);
    expect(await loadOrCreateDeviceId(dir)).toBe("0b9b7d1e-4f0a-4a55-9d57-2f6a3d3f0c11");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});
