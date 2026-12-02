/**
 * accounts.ts
 *
 * Who is signed in and which provider the bots run on. Every change to either —
 * a login publishing its credential, an API key, a sign-out, a pick in Settings,
 * a bot being created — goes through one serial queue, so they cannot interleave
 * with the sweep that moves the bots to the active provider's model.
 *
 * The sweep itself belongs to DaemonCore (it owns the bots); this class decides
 * the state, persists it before the sweep, and reports success only once the
 * sweep has converged.
 */

import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import {
  EMPTY_PROVIDER_STATE,
  ProviderStateStore,
  SerialQueue,
  nextState,
  repairState,
  sameState,
} from "./active-provider.js";
import type { ProviderEvent, ProviderState } from "./active-provider.js";
import { hasAmbientKey, supportsCredentialType } from "./models.js";
import type { BotModel } from "./models.js";
import type { AuthStatusEntry } from "./protocol.js";

/** What DaemonCore lends the accounts. */
export interface AccountsHost {
  /** Move every bot onto `model`; resolves with how many moved. Throws when it cannot converge. */
  moveBots(
    model: BotModel,
    options: { announce: boolean; onlyUnpinned?: boolean },
  ): Promise<number>;
  /** The account state changed; called inside the serialized transition, after the bots moved. */
  changed(snapshot: AccountSnapshot): void;
}

export type AccountChange = { activeProvider: string | null; moved: number };

export type AccountSnapshot = {
  providers: AuthStatusEntry[];
  activeProvider: string | null;
};

export class NotSignedInError extends Error {
  constructor() {
    super("not_signed_in");
  }
}

export class Accounts {
  private state: ProviderState = EMPTY_PROVIDER_STATE;
  private readonly queue = new SerialQueue();
  private host: AccountsHost | undefined;
  /** A state save began and has not finished: the file may not match `state`. */
  private stateDirty = false;

  constructor(
    private readonly credentials: CredentialStore,
    /** The pinned models, the default provider's first. */
    readonly botModels: readonly BotModel[],
    private readonly store: ProviderStateStore = new ProviderStateStore(),
  ) {}

  useHost(host: AccountsHost): void {
    this.host = host;
  }

  get providerIds(): readonly string[] {
    return this.botModels.map((m) => m.provider);
  }

  get activeProvider(): string | null {
    return this.state.active;
  }

  /** The model bots are created on: the active provider's, or the default's when signed out. */
  effectiveModel(): BotModel {
    const active = this.state.active;
    return this.botModels.find((m) => m.provider === active) ?? this.botModels[0]!;
  }

  /** Run `task` after every earlier account change and bot creation has finished. */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.queue.run(task);
  }

  /** The credential's entry in `auth.status`: its type counts only when the provider accepts it. */
  private async entryFor(providerId: string): Promise<AuthStatusEntry> {
    const stored = await this.credentials.read(providerId);
    if (stored && supportsCredentialType(providerId, stored.type)) {
      return { providerId, type: stored.type, source: "stored" };
    }
    if (hasAmbientKey(providerId)) return { providerId, type: "api_key", source: "env" };
    return { providerId, type: null };
  }

  /** A coherent snapshot: read between transitions, never inside one. */
  snapshot(): Promise<AccountSnapshot> {
    return this.queue.run(() => this.snapshotNow());
  }

  private async snapshotNow(): Promise<AccountSnapshot> {
    const providers = await Promise.all(this.providerIds.map((id) => this.entryFor(id)));
    return { providers, activeProvider: this.state.active };
  }

  private async signedInSet(): Promise<Set<string>> {
    const entries = await Promise.all(this.providerIds.map((id) => this.entryFor(id)));
    return new Set(entries.filter((e) => e.type !== null).map((e) => e.providerId));
  }

  /**
   * Startup: repair the stored state against who is signed in, then converge the
   * bots. Signed out, only bots on a model that is not a pinned one move (to the
   * default's); a bot on a pinned model stays where it is. Writes nothing when
   * nothing changed.
   */
  start(): Promise<void> {
    return this.queue.run(async () => {
      const signedIn = await this.signedInSet();
      const stored = await this.store.load(this.providerIds);
      const repaired = repairState(stored ?? EMPTY_PROVIDER_STATE, signedIn, this.providerIds);
      // A fresh data directory with nobody signed in has nothing to remember yet.
      if (stored ? !sameState(stored, repaired) : repaired.active !== null) {
        await this.store.save(repaired);
      }
      this.state = repaired;
      await this.converge(false);
    });
  }

  /**
   * Store a credential as a sign-in: the credential, the next state and the bot
   * sweep, then `completed` and `auth.changed`, all inside one serialized
   * transition, so nothing interleaves with the events and results they describe.
   * `claim` is called at the credential mutation (after waiting for the queue)
   * and says whether the login is still current; when it is not, nothing is stored.
   *
   * When storing or the sweep fails, the previous credential and state are put
   * back before the error is thrown, so a failed login changes nothing.
   */
  publishCredential(
    providerId: string,
    credential: Credential,
    hooks: { claim?: () => boolean; completed?: () => void } = {},
  ): Promise<boolean> {
    return this.queue.run(async () => {
      const previousState = this.state;
      // The claim and the capture of the previous credential happen inside the
      // store's own mutation, after it has waited for its lock (a refresh may hold
      // it across the network): a login cancelled meanwhile writes nothing, and the
      // credential rollback restores is the one actually replaced.
      let captured = false;
      let previous: Credential | undefined;
      let snapshot: AccountSnapshot;
      try {
        await this.credentials.modify(providerId, async (current) => {
          if (hooks.claim && !hooks.claim()) return undefined;
          captured = true;
          previous = current;
          return credential;
        });
        if (!captured) return false;
        await this.saveNext({ kind: "signedIn", providerId });
        // Every fallible read happens before the bot sweep, so a failure rolls back
        // with no bot moved. Built before completion is declared.
        snapshot = await this.snapshotNow();
        await this.converge(true);
      } catch (e: unknown) {
        if (captured) await this.rollback(providerId, previous, previousState);
        throw e;
      }
      hooks.completed?.();
      this.host?.changed(snapshot);
      return true;
    });
  }

  /**
   * Put the previous credential and state back. Each is attempted whatever the
   * other did; an incomplete rollback is logged (no secrets) so the failure the
   * caller reports is known not to have restored everything.
   */
  private async rollback(
    providerId: string,
    previous: Credential | undefined,
    previousState: ProviderState,
  ): Promise<void> {
    const failed: string[] = [];
    try {
      if (previous) await this.credentials.modify(providerId, async () => previous);
      else await this.credentials.delete(providerId);
    } catch {
      failed.push("credential");
    }
    try {
      // A save that failed part way may have put the new state on disk while the
      // in-memory state is still the old one, so a dirty state is written back too.
      if (this.stateDirty || !sameState(previousState, this.state)) {
        this.stateDirty = true;
        await this.store.save(previousState);
        this.state = previousState;
        this.stateDirty = false;
      }
    } catch {
      failed.push("state");
    }
    if (failed.length > 0) {
      process.stderr.write(
        `[hydra-daemon] sign-in rollback incomplete (${failed.join(", ")} not restored)\n`,
      );
    }
  }

  setApiKey(providerId: string, apiKey: string): Promise<boolean> {
    return this.publishCredential(providerId, { type: "api_key", key: apiKey });
  }

  /** Sign out; resolves with the new active provider and how many bots moved. */
  logout(providerId: string): Promise<AccountChange> {
    return this.queue.run(async () => {
      const previousState = this.state;
      let previous: Credential | undefined;
      await this.credentials.modify(providerId, async (current) => {
        previous = current;
        return undefined;
      });
      try {
        await this.credentials.delete(providerId);
        const moved = await this.apply({ kind: "signedOut", providerId });
        return await this.announce(moved);
      } catch (e: unknown) {
        // A failed sign-out changes nothing: the credential and state come back.
        await this.rollback(providerId, previous, previousState);
        throw e;
      }
    });
  }

  /** Throws NotSignedInError when the provider is not signed in. */
  pick(providerId: string): Promise<AccountChange> {
    return this.queue.run(async () => {
      if (!(await this.signedInSet()).has(providerId)) throw new NotSignedInError();
      const moved = await this.apply({ kind: "pick", providerId });
      return this.announce(moved);
    });
  }

  /** Emit `auth.changed` for the state just reached; runs inside the transition. */
  private async announce(moved: number): Promise<AccountChange> {
    const snapshot = await this.snapshotNow();
    this.host?.changed(snapshot);
    return { activeProvider: snapshot.activeProvider, moved };
  }

  /** Persist the next state first, then move the bots; the state survives a failed move. */
  private async apply(event: ProviderEvent): Promise<number> {
    await this.saveNext(event);
    return this.converge(true);
  }

  private async saveNext(event: ProviderEvent): Promise<void> {
    const signedIn = await this.signedInSet();
    const next = nextState(this.state, event, signedIn, this.providerIds);
    if (!sameState(next, this.state)) {
      this.stateDirty = true;
      await this.store.save(next);
      this.state = next;
      this.stateDirty = false;
    }
  }

  /** Move every bot onto the active model, whether or not the state changed. */
  private async converge(announce: boolean): Promise<number> {
    const active = this.state.active;
    const host = this.host;
    if (!host) return 0;
    if (active === null) {
      // Nobody is signed in: bots stay on the model they have. The one exception
      // is a bot on a model that is no longer a pinned one, moved to the default
      // at startup only: that keeps the startup behaviour from before there were
      // two providers, and any later sign-in sweeps every bot again anyway.
      return announce ? 0 : host.moveBots(this.botModels[0]!, { announce, onlyUnpinned: true });
    }
    return host.moveBots(this.effectiveModel(), { announce });
  }
}
