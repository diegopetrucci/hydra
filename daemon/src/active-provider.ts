/**
 * active-provider.ts
 *
 * Which signed-in provider the bots run on, and the file that remembers it.
 *
 * The rules (pure, in `nextState` and `repairState`):
 *  - A sign-in makes its provider active, unless the user explicitly picked a
 *    provider that is still signed in: a pick sticks, re-auth does not change it.
 *  - Without a pick, the most recent sign-in wins (re-auth of the older provider
 *    included).
 *  - Signing out of the active provider moves to the other signed-in provider
 *    (the pick is dropped), or to none when nothing is signed in.
 *
 * `active: null` means the app is signed out; the bots stay where they are.
 */

import { randomUUID } from "node:crypto";
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type ProviderState = {
  readonly version: 1;
  readonly active: string | null;
  readonly explicit: boolean;
};

export const EMPTY_PROVIDER_STATE: ProviderState = { version: 1, active: null, explicit: false };

export type ProviderEvent =
  | { readonly kind: "signedIn"; readonly providerId: string }
  | { readonly kind: "pick"; readonly providerId: string }
  | { readonly kind: "signedOut"; readonly providerId: string };

/**
 * The state after `event`. `signedIn` is the set of signed-in providers AFTER the
 * event's credential change; `order` breaks ties deterministically (the default
 * provider first). A `pick` of a provider that is not signed in changes nothing:
 * callers reject it before they get here.
 */
export function nextState(
  state: ProviderState,
  event: ProviderEvent,
  signedIn: ReadonlySet<string>,
  order: readonly string[],
): ProviderState {
  const { providerId } = event;
  switch (event.kind) {
    case "signedIn": {
      // Re-auth of the picked provider keeps the pick too (it is still signed in).
      const keepsPick = state.explicit && state.active !== null && signedIn.has(state.active);
      return keepsPick ? state : { version: 1, active: providerId, explicit: false };
    }
    case "pick":
      return signedIn.has(providerId) ? { version: 1, active: providerId, explicit: true } : state;
    case "signedOut":
      // The provider can still be signed in (an ambient key remains): nothing moves.
      if (state.active !== providerId || signedIn.has(providerId)) return state;
      return repairState(state, signedIn, order);
  }
}

/**
 * A state that is consistent with who is signed in: an active provider that is
 * not signed in falls back to another signed-in one, and no active provider with
 * someone signed in (an old data dir, an environment key) picks the first in
 * `order`. A pick that is not signed in is dropped.
 */
export function repairState(
  state: ProviderState,
  signedIn: ReadonlySet<string>,
  order: readonly string[],
): ProviderState {
  if (state.active !== null && signedIn.has(state.active)) return state;
  const fallback = order.find((id) => signedIn.has(id)) ?? null;
  return { version: 1, active: fallback, explicit: false };
}

export function sameState(a: ProviderState, b: ProviderState): boolean {
  return a.active === b.active && a.explicit === b.explicit;
}

/** Parse a stored state; undefined when it is not a well-formed state. */
export function parseProviderState(
  raw: unknown,
  known: readonly string[],
): ProviderState | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (r["version"] !== 1 || typeof r["explicit"] !== "boolean") return undefined;
  const active = r["active"];
  if (active !== null && (typeof active !== "string" || !known.includes(active))) return undefined;
  if (active === null && r["explicit"]) return undefined;
  return { version: 1, active, explicit: r["explicit"] };
}

/**
 * `<dataDir>/provider-state.json`, mode 0600, written atomically. Without a data
 * directory (tests) the state lives in memory.
 *
 * A missing or malformed file reads as "no pick" (one log line, no contents); any
 * other I/O error, a permission problem included, throws.
 */
export class ProviderStateStore {
  private readonly path: string | undefined;
  private memory: ProviderState | undefined;

  constructor(dataDir?: string) {
    this.path = dataDir === undefined ? undefined : join(dataDir, "provider-state.json");
  }

  async load(known: readonly string[]): Promise<ProviderState | undefined> {
    if (this.path === undefined) return this.memory;
    let raw: string;
    try {
      raw = await readFile(this.path, "utf-8");
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const state = parseProviderState(parsed, known);
    if (!state) {
      process.stderr.write("[hydra-daemon] provider-state.json is malformed; ignoring it.\n");
    }
    return state;
  }

  async save(state: ProviderState): Promise<void> {
    if (this.path === undefined) {
      this.memory = state;
      return;
    }
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    // Private before it is put in place: nothing after the rename can fail the save.
    await chmod(tmp, 0o600);
    await rename(tmp, this.path);
  }
}

/** Runs tasks one after another; a failed task does not block the next. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.catch(() => {});
    return result;
  }
}
