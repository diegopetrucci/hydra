/**
 * watcher-frames.ts – frame-level fixtures for BotWatcher tests.
 *
 * The watcher's reducer is driven with the values pi-durable's observers hand it:
 * conversation view frames (`pi.live`, `pi.inbox`, appended entries) and stored
 * commits.  Timing against a real Harness is covered separately; these fixtures
 * only fix what a frame means.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import { BotWatcher } from "../src/bot-watcher.js";
import type { BotEventHooks } from "../src/bot-watcher.js";
import type { ConversationCommit } from "../src/commit-router.js";
import type { ProtocolEvent } from "../src/protocol.js";

export const CONV_ID = 7;

/** Exposes the reducer so a test can feed frames in the order the observers record them. */
export class FrameWatcher extends BotWatcher {
  /** Every view the reducer applied, whether queued or fed directly. */
  appliedViews: Array<{ value: ConversationView; inserted?: EntryRecord[] }> = [];

  protected override applyView(value: ConversationView, inserted?: EntryRecord[]): Promise<void> {
    this.appliedViews.push({ value, inserted });
    return super.applyView(value, inserted);
  }
  /** Settles once the queue is drained: the drain-completion signal for `observe`. */
  async drained(): Promise<void> {
    while (this["draining"] || this["queue"].length > 0) {
      await this["draining"];
      await Promise.resolve();
    }
  }
  seedFrame(value: ConversationView): Promise<void> {
    return this.seed(value).then(() => {
      this.seeded = true;
    });
  }
  view(value: ConversationView, inserted?: EntryRecord[]): Promise<void> {
    return this.applyView(value, inserted);
  }
  commit(commit: ConversationCommit): Promise<void> {
    // The router's sink records evidence on arrival; the helper stands in for it.
    this.recordEvidence(commit);
    return this.applyCommit(commit);
  }
  /** Apply a queued commit whose evidence the sink already recorded. */
  applyQueued(commit: ConversationCommit): Promise<void> {
    return this.applyCommit(commit);
  }
  lost(value: ConversationView | undefined): Promise<void> {
    return this.recover(value);
  }
  /** What the view observer's `advance` does with a value (sync run detection, then queueing). */
  observe(value: ConversationView, inserted: EntryRecord[] = []): void {
    const ops = inserted.length === 0 ? [] : [["p", ["entries"], 0, 0, inserted] as never];
    this.onViewCall({ kind: "value", value, ops, retired: false });
  }
}

export interface Rig {
  watcher: FrameWatcher;
  emitted: ProtocolEvent[];
  /** Previews written, in order. */
  previews: string[];
}

export function makeWatcher(
  options: {
    harness?: unknown;
    hooks?: BotEventHooks;
    onRunStart?: () => void;
    convId?: number;
  } = {},
): Rig {
  const emitted: ProtocolEvent[] = [];
  const previews: string[] = [];
  const watcher = new FrameWatcher(
    (options.harness ?? { conversation: async () => undefined }) as never,
    (options.convId ?? CONV_ID) as never,
    (event) => emitted.push(event),
    () => undefined,
    async (_id, preview) => void previews.push(preview),
    BACKGROUND_CONTEXT,
    options.onRunStart,
    options.hooks,
  );
  return { watcher, emitted, previews };
}

/** A committed assistant entry. */
export function assistantEntry(
  id: number,
  text: string,
  extra: {
    stopReason?: string;
    toolCalls?: Array<{ id: string; name: string; args: object }>;
  } = {},
): EntryRecord {
  const content: unknown[] = text === "" ? [] : [{ type: "text", text }];
  for (const call of extra.toolCalls ?? []) {
    content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.args });
  }
  return {
    id,
    conversationId: CONV_ID,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        content,
        timestamp: 1_700_000_000_000,
        provider: "anthropic",
        model: "test",
        usage: {},
        stopReason: extra.stopReason ?? "stop",
      },
    ],
  } as unknown as EntryRecord;
}

/** A user input's entry. */
export function userEntry(id: number, text: string): EntryRecord {
  return {
    id,
    conversationId: CONV_ID,
    kind: "pi.user",
    model: [{ role: "user", content: [{ type: "text", text }], timestamp: 1_700_000_000_000 }],
  } as unknown as EntryRecord;
}

export interface FrameOptions {
  entries?: EntryRecord[];
  run?: { inputs: number[] };
  failure?: { taskId: number; inputs: number[]; reason: string; detail?: string };
  /** Text of the in-flight response. */
  partial?: string;
  tools?: Array<{ callId: string; name: string; status: string }>;
  /** Inputs waiting in the inbox. */
  inbox?: Array<{ id: number; mode: string }>;
}

/** A conversation view value. */
export function frame(options: FrameOptions = {}): ConversationView {
  const live: Record<string, unknown> = {};
  if (options.run) live["run"] = { taskId: 1, turns: 0, ...options.run };
  if (options.partial !== undefined) {
    live["generation"] = {
      attempt: 1,
      message: { content: [{ type: "text", text: options.partial }] },
    };
  }
  if (options.tools) live["tools"] = options.tools;
  if (options.failure) live["runFailure"] = options.failure;
  const docs: Record<string, unknown> = { "pi.live": live };
  if (options.inbox) docs["pi.inbox"] = { items: options.inbox };
  return {
    conversation: { id: CONV_ID },
    entries: options.entries ?? [],
    docs,
  } as unknown as ConversationView;
}

/** A stored commit of this conversation. */
export function commitOf(parts: {
  submissions?: ConversationCommit["submissions"];
  entries?: EntryRecord[];
}): ConversationCommit {
  return { submissions: parts.submissions ?? [], entries: parts.entries ?? [], tasks: [] };
}

/** A placed input's submission record. */
export function placedRecord(id: number, requestId: string) {
  return {
    id,
    conversationId: CONV_ID,
    requestId,
    type: "input",
    status: "placed",
    entry: id + 100,
  } as unknown as ConversationCommit["submissions"][number];
}

/** A harness that answers `submission(id).status()` from a table of request ids. */
export function storageOf(requestIds: Record<number, string>): unknown {
  return {
    conversation: async () => undefined,
    submission: async (id: number) =>
      requestIds[id] === undefined
        ? undefined
        : { status: async () => ({ id, requestId: requestIds[id] }) },
  };
}
