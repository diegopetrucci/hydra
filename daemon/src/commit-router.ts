/**
 * commit-router.ts
 *
 * One `observeCommits` observer for the whole daemon, fanned out to the bot
 * watchers by conversation.
 *
 * pi-durable 1.7.0 has no event stream: the stored records a watcher needs that
 * the conversation view does not carry (submissions, non-assistant entries and
 * task records) come from stored-commit publications.  `advance` must only
 * record, synchronously, and never throw, so a sink is called inside a
 * try/catch and does nothing but queue.
 */

import type {
  CommitObservation,
  CommitPublication,
  ConversationId,
  EntryRecord,
  Harness,
  SubmissionRecord,
  TaskRecord,
} from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { describeError } from "./describe-error.js";

/** What one publication stored for one conversation. */
export interface ConversationCommit {
  /** In the order the commit stored them (submission ids ascend). */
  readonly submissions: readonly SubmissionRecord[];
  /** In entry id order: the publication's own change order is unspecified. */
  readonly entries: readonly EntryRecord[];
  readonly tasks: readonly TaskRecord<JsonValue, JsonValue, JsonValue>[];
}

export type CommitSink = (commit: ConversationCommit) => void;

export class CommitRouter {
  private readonly sinks = new Map<ConversationId, CommitSink>();
  private observation?: CommitObservation;

  constructor(private readonly harness: Pick<Harness, "observeCommits">) {}

  /** Start observing.  Idempotent. */
  install(): void {
    if (this.observation) return;
    this.observation = this.harness.observeCommits({
      advance: (publication) => this.route(publication),
      // The Session closed: every watcher learns it from its own view's end.
      end: () => undefined,
    });
  }

  /** Send a conversation's commits to `sink`; frames for a conversation without one are dropped. */
  register(convId: ConversationId, sink: CommitSink): void {
    this.sinks.set(convId, sink);
  }

  unregister(convId: ConversationId, sink: CommitSink): void {
    if (this.sinks.get(convId) === sink) this.sinks.delete(convId);
  }

  /** Stop observing.  Idempotent; no frame follows. */
  detach(): void {
    this.observation?.detach();
    this.observation = undefined;
    this.sinks.clear();
  }

  private route(publication: CommitPublication): void {
    const byConversation = new Map<
      ConversationId,
      {
        submissions: SubmissionRecord[];
        entries: EntryRecord[];
        tasks: TaskRecord<JsonValue, JsonValue, JsonValue>[];
      }
    >();
    const slot = (convId: ConversationId) => {
      let found = byConversation.get(convId);
      if (!found) {
        found = { submissions: [], entries: [], tasks: [] };
        byConversation.set(convId, found);
      }
      return found;
    };
    for (const change of publication.changes) {
      switch (change.type) {
        case "submission":
          if (this.sinks.has(change.value.conversationId)) {
            slot(change.value.conversationId).submissions.push(change.value);
          }
          break;
        case "entry":
          if (this.sinks.has(change.value.conversationId)) {
            slot(change.value.conversationId).entries.push(change.value);
          }
          break;
        case "task":
          if (this.sinks.has(change.value.conversationId)) {
            slot(change.value.conversationId).tasks.push(change.value);
          }
          break;
        default:
          break;
      }
    }
    for (const [convId, commit] of byConversation) {
      commit.submissions.sort((a, b) => Number(a.id) - Number(b.id));
      commit.entries.sort((a, b) => Number(a.id) - Number(b.id));
      try {
        this.sinks.get(convId)?.(commit);
      } catch (error) {
        process.stderr.write(
          `[hydra-daemon] commit sink failed (bot ${String(convId)}): ${describeError(error)}\n`,
        );
      }
    }
  }
}
