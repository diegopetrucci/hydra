/**
 * memory.ts – bot memory, the shared "about you" facts, and their prompt sections.
 *
 * Design (gnosis fvydub, 13 Nov 2026):
 *  - Each bot has its own memory: entries of kind preference, rule or fact in a
 *    conversation-scoped MemoryDoc, exactly one per bot.
 *  - Every bot of the same person also sees a very short shared AboutYouDoc
 *    (session-scoped): three fixed fields only — name, role, working hours —
 *    one line each, no free text, so the shared store cannot become a leak path
 *    between bots.
 *  - Both documents bump a revision on every committed change, and the service
 *    reports each change through `onChanged` after the commit (never inside it),
 *    like routines.ts.  The protocol ticket turns those reports into events.
 *  - A bot writes memory with the tools in memory-tools.ts; nothing else writes
 *    it.  Those tools refuse turns nobody started, so a routine run, Run Now, a
 *    CI wake or the intro can never plant a memory — unattended runs read
 *    untrusted content, and a planted entry would reach every future prompt.
 *  - Limits are a trial: 50 entries of up to 300 characters per bot, and 100
 *    characters per about-you field.
 *
 * The two prompt sections are rendered from the committed documents through the
 * section input's `read`, so they cost tokens only when their text changes.
 * Their stored text is escaped at render time (see `escapeSectionText`), because
 * pi-durable wraps a section in its tag without escaping what it wraps.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import { defineDoc, defineExtension, section } from "@earendil-works/pi-durable";
import type {
  ConversationDocToken,
  ConversationId,
  Extension,
  Harness,
  PromptInput,
  SessionDocToken,
  Tx,
} from "@earendil-works/pi-durable";
import { describeError } from "./describe-error.js";
import { memoryTools } from "./memory-tools.js";

// ─── Limits ───────────────────────────────────────────────────────────────────

/** At most this many memory entries per bot (a trial limit). */
export const MAX_MEMORY_ENTRIES = 50;

/** Longest text of one memory entry, after trimming. */
export const MAX_MEMORY_ENTRY_CHARS = 300;

/** Longest text of one about-you field, after trimming. */
export const MAX_ABOUT_YOU_CHARS = 100;

// ─── Doc shapes ───────────────────────────────────────────────────────────────

/** What a bot memory entry is for: how the user likes things, a standing rule, or a fact. */
export type MemoryEntryKind = "preference" | "rule" | "fact";

export const MEMORY_ENTRY_KINDS: readonly MemoryEntryKind[] = ["preference", "rule", "fact"];

/** The shared about-you fields, as the model names them. */
export type AboutYouField = "name" | "role" | "working_hours";

export const ABOUT_YOU_FIELDS: readonly AboutYouField[] = ["name", "role", "working_hours"];

/** How each about-you field is stored and shown. */
const FIELD_KEY: Readonly<Record<AboutYouField, "name" | "role" | "workingHours">> = {
  name: "name",
  role: "role",
  working_hours: "workingHours",
};

const FIELD_LABEL: Readonly<Record<AboutYouField, string>> = {
  name: "Name",
  role: "Role",
  working_hours: "Working hours",
};

/** How each entry kind is grouped in <memory>, in render order. */
const KIND_GROUP: Readonly<Record<MemoryEntryKind, string>> = {
  preference: "Preferences",
  rule: "Rules",
  fact: "Facts",
};

/** One bot memory entry.  Dates are ISO strings; the prompt shows the date part only. */
export type MemoryEntry = {
  id: string;
  kind: MemoryEntryKind;
  text: string;
  savedAt: string;
  updatedAt: string;
};

/** Latest committed memory document of one bot. */
export type MemoryDocValue = {
  entries: Record<string, MemoryEntry>;
  /** Last entry number handed out; ids are never reused after a forget. */
  nextId: number;
  /**
   * Bumped by every committed change of this document.  The change listener
   * reports it so a client can refetch and ignore a stale read, like routines.
   */
  revision: number;
};

/**
 * Latest committed about-you document, shared by all of the person's bots.
 * A field is absent until it is set; `workingHours` is the stored name of the
 * `working_hours` field the model sees.
 */
export type AboutYouDocValue = {
  name?: string;
  role?: string;
  workingHours?: string;
  updatedAt?: string;
  revision: number;
};

/** Conversation-scoped: one MemoryDoc per bot, latest state only. */
export const MemoryDoc: ConversationDocToken<MemoryDocValue> = defineDoc<MemoryDocValue>({
  kind: "hydra.memory",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  checkpointWhen: () => false,
  initial: () => ({ entries: {}, nextId: 1, revision: 0 }),
});

/** Session-scoped: one AboutYouDoc per person, shared by every bot. */
export const AboutYouDoc: SessionDocToken<AboutYouDocValue> = defineDoc<AboutYouDocValue>({
  kind: "hydra.about-you",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ revision: 0 }),
});

// ─── Text rules ───────────────────────────────────────────────────────────────

/** Whether a model-supplied kind names a bot memory entry. */
export function isMemoryEntryKind(value: string): value is MemoryEntryKind {
  return (MEMORY_ENTRY_KINDS as readonly string[]).includes(value);
}

/** Whether a model-supplied field names a shared about-you field. */
export function isAboutYouField(value: string): value is AboutYouField {
  return (ABOUT_YOU_FIELDS as readonly string[]).includes(value);
}

/** Collapse newlines and other whitespace runs to single spaces, then trim. */
export function normaliseText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/** How long a normalised text is, in characters. */
function lengthOf(text: string): number {
  return [...text].length;
}

/**
 * Clean one model-supplied text against a character limit.
 *
 * `what` names the thing being saved, so the refusal tells the model what to
 * shorten: "a memory entry" or "an about-you field".
 */
export function cleanText(
  raw: unknown,
  maxChars: number,
  what: string,
): { text: string } | { error: string } {
  const text = typeof raw === "string" ? normaliseText(raw) : "";
  if (text === "") return { error: '"text" is empty: write what to remember in one line.' };
  const length = lengthOf(text);
  if (length > maxChars) {
    return {
      error: `That text is ${length} characters; ${what} can be at most ${maxChars}. Shorten it.`,
    };
  }
  return { text };
}

// ─── Prompt sections ──────────────────────────────────────────────────────────

/** An ISO timestamp's date part, for the prompt: dates only, never times or relative days. */
function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Escape stored text before it goes into a prompt section.
 *
 * pi-durable wraps a section's text as `<key>\n…\n</key>` and does not escape
 * it, so stored text containing `</memory>` (or any other tag-like markup)
 * could close the section early and spoof the prompt's boundaries.  Escaping
 * `&`, `<` and `>` — in that order, so an escaped `&` is not escaped twice — at
 * render time only: storage and `memory.list` keep the raw text, which is what
 * the app shows.
 */
function escapeSectionText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The value of one about-you field, or "" when it is not set. */
export function aboutYouFieldValue(
  doc: AboutYouDocValue | undefined,
  field: AboutYouField,
): string {
  return doc?.[FIELD_KEY[field]] ?? "";
}

/**
 * Render <about-you>: the set fields, one line each.  Undefined when none is
 * set, so the section is omitted entirely.
 */
export function aboutYouSection(doc: AboutYouDocValue | undefined): string | undefined {
  const lines: string[] = [];
  for (const field of ABOUT_YOU_FIELDS) {
    const value = aboutYouFieldValue(doc, field);
    if (value !== "") lines.push(`- ${FIELD_LABEL[field]}: ${escapeSectionText(value)}`);
  }
  if (lines.length === 0) return undefined;
  return `Shared by every one of the user's bots:\n${lines.join("\n")}`;
}

/** One memory entry as the prompt shows it: id, text, and both dates. */
function entryLine(entry: MemoryEntry): string {
  return `- [${entry.id}] ${escapeSectionText(entry.text)} (saved ${dateOnly(entry.savedAt)}, updated ${dateOnly(entry.updatedAt)})`;
}

/**
 * Render <memory>: entries grouped by kind, oldest id first inside a group.
 * Undefined when there are no entries, so the section is omitted entirely.
 *
 * The text depends only on the stored entries, never on the clock, so
 * pi-durable re-sends this section exactly when memory changes.
 */
export function memorySection(doc: MemoryDocValue | undefined): string | undefined {
  if (!doc) return undefined;
  const groups: string[] = [];
  for (const kind of MEMORY_ENTRY_KINDS) {
    const entries = Object.values(doc.entries)
      .filter((entry) => entry.kind === kind)
      .sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));
    if (entries.length === 0) continue;
    groups.push(`${KIND_GROUP[kind]}:\n${entries.map(entryLine).join("\n")}`);
  }
  if (groups.length === 0) return undefined;
  return groups.join("\n\n");
}

// ─── Service ──────────────────────────────────────────────────────────────────

export type MemoryOptions = {
  /** Clock for the stored timestamps. Default `Date.now`. */
  now?: () => number;
  /** Entries per bot. Default 50; tests inject less. */
  maxEntries?: number;
  /** Longest entry text. Default 300. */
  maxEntryChars?: number;
  /** Longest about-you field. Default 100. */
  maxFieldChars?: number;
};

/** A committed change of one memory document. */
export type MemoryChange =
  | { readonly kind: "memory"; readonly convId: ConversationId; readonly revision: number }
  | { readonly kind: "about-you"; readonly revision: number };

/** Follows committed memory changes; must not throw and must not await a commit. */
export type MemoryChangeListener = (change: MemoryChange) => void;

export type MemoryResult<T> = { ok: true; value: T } | { ok: false; message: string };

function failure(message: string): MemoryResult<never> {
  return { ok: false, message };
}

/** Deep copy of a document value or entry (a draft is a proxy, not cloneable). */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A model-supplied id, as text: the prompt shows ids as numbers, models send both. */
function idOf(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return "";
}

/**
 * The next entry id, from the persisted counter.
 *
 * Ids are never reused after a forget, so a remembered id stays meaningful in
 * the conversation and an old id can never address a newer entry.
 */
function allocateEntryId(doc: Draft<MemoryDocValue>): string {
  let highest = 0;
  for (const id of Object.keys(doc.entries)) {
    const n = Number(id);
    if (Number.isInteger(n) && n > highest) highest = n;
  }
  const stored = Number.isFinite(doc.nextId) ? doc.nextId : 0;
  const next = Math.max(stored, highest + 1);
  doc.nextId = next + 1;
  return String(next);
}

/** Bump a document's revision when it changed since `before`; 0 means unchanged. */
function bumpIfChanged(doc: { revision: number }, before: string): number {
  if (JSON.stringify(doc) === before) return 0;
  const stored = typeof doc.revision === "number" ? doc.revision : 0;
  doc.revision = stored + 1;
  return doc.revision;
}

/**
 * Owns memory and about-you writes.
 *
 * Every write is one commit that rereads the document inside the transaction,
 * so the cap, the id allocation and the change all see the same state without a
 * per-bot queue.  Each commit that actually changed a document bumps its
 * revision and reports the change afterwards, outside the commit.
 *
 * Call `setHarness()` once after `Harness.open()`; the prompt sections and the
 * tools' reads go through pi-durable, so no other wiring is needed.
 */
export class MemoryService {
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #maxEntryChars: number;
  readonly #maxFieldChars: number;
  readonly #listeners = new Set<MemoryChangeListener>();
  #harness: Harness | undefined;

  constructor(options: MemoryOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? MAX_MEMORY_ENTRIES;
    this.#maxEntryChars = options.maxEntryChars ?? MAX_MEMORY_ENTRY_CHARS;
    this.#maxFieldChars = options.maxFieldChars ?? MAX_ABOUT_YOU_CHARS;
  }

  setHarness(harness: Harness): void {
    this.#harness = harness;
  }

  /** Entries one bot may have; the tools state it. */
  get maxEntries(): number {
    return this.#maxEntries;
  }

  /** Longest entry text; the tools state it. */
  get maxEntryChars(): number {
    return this.#maxEntryChars;
  }

  /** Longest about-you field; the tools state it. */
  get maxFieldChars(): number {
    return this.#maxFieldChars;
  }

  /**
   * Follow commits that change memory or the about-you fields.
   *
   * The listener runs after the commit that changed the document, never inside
   * it, and must stay synchronous.  Returns an unsubscribe function.
   */
  onChanged(listener: MemoryChangeListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  // ── Bot memory ─────────────────────────────────────────────────────────────

  /**
   * Committed memory of one bot: the entries (oldest id first) and the revision
   * they belong to.  One read, so a caller never pairs entries with the
   * revision of a commit that landed after them.
   */
  async state(convId: ConversationId): Promise<{ entries: MemoryEntry[]; revision: number }> {
    const doc = await this.#harness!.snapshot(MemoryDoc, convId, BACKGROUND_CONTEXT);
    if (!doc) return { entries: [], revision: 0 };
    return {
      entries: Object.values(doc.entries)
        .slice()
        // Oldest id first: the order <memory> shows and a client refetch keeps.
        .sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id))
        .map(clone),
      revision: doc.revision,
    };
  }

  /** Committed entries of one bot, oldest id first. */
  async list(convId: ConversationId): Promise<MemoryEntry[]> {
    return (await this.state(convId)).entries;
  }

  /** Save one new entry, refusing when memory is full. */
  async remember(
    convId: ConversationId,
    kind: string,
    rawText: unknown,
  ): Promise<MemoryResult<MemoryEntry>> {
    if (!isMemoryEntryKind(kind)) return failure(unknownKind(kind));
    const cleaned = cleanText(rawText, this.#maxEntryChars, "a memory entry");
    if ("error" in cleaned) return failure(cleaned.error);

    const now = new Date(this.#now()).toISOString();
    let created: MemoryEntry | undefined;
    let denied: MemoryResult<never> | undefined;

    await this.#commitMemory(convId, (doc) => {
      if (Object.keys(doc.entries).length >= this.#maxEntries) {
        denied = failure(
          `This bot's memory already has ${this.#maxEntries} entries, which is the maximum. ` +
            "Merge or shorten entries with update_memory, or remove some with forget, then try again.",
        );
        return;
      }
      const id = allocateEntryId(doc);
      created = { id, kind, text: cleaned.text, savedAt: now, updatedAt: now };
      doc.entries[id] = created;
    });

    if (denied) return denied;
    return { ok: true, value: clone(created!) };
  }

  /** Replace one entry's text; refuses an unknown id. */
  async updateMemory(
    convId: ConversationId,
    rawId: unknown,
    rawText: unknown,
  ): Promise<MemoryResult<MemoryEntry>> {
    const id = idOf(rawId);
    if (id === "") return failure('"id" is required: an entry id from <memory>.');
    const cleaned = cleanText(rawText, this.#maxEntryChars, "a memory entry");
    if ("error" in cleaned) return failure(cleaned.error);

    const now = new Date(this.#now()).toISOString();
    let updated: MemoryEntry | undefined;
    let missing = false;

    await this.#commitMemory(convId, (doc) => {
      const entry = doc.entries[id];
      if (!entry) {
        missing = true;
        return;
      }
      // Keep a plain copy: the draft's nodes stop being readable once the
      // commit settles.
      updated = {
        id: entry.id,
        kind: entry.kind,
        text: cleaned.text,
        savedAt: entry.savedAt,
        updatedAt: now,
      };
      entry.text = cleaned.text;
      entry.updatedAt = now;
    });

    if (missing) return failure(noEntryText(id));
    return { ok: true, value: updated! };
  }

  /** Remove one entry.  An absent id is not an error: nothing changed. */
  async forgetEntry(
    convId: ConversationId,
    rawId: unknown,
  ): Promise<MemoryResult<{ id: string; removed: boolean }>> {
    const id = idOf(rawId);
    if (id === "") return failure('"id" is required: an entry id from <memory>.');
    let removed = false;
    await this.#commitMemory(convId, (doc) => {
      if (doc.entries[id] === undefined) return;
      delete doc.entries[id];
      removed = true;
    });
    return { ok: true, value: { id, removed } };
  }

  // ── About you ──────────────────────────────────────────────────────────────

  /** Set (or replace) one shared about-you field. */
  async setAboutYouField(
    field: string,
    rawText: unknown,
  ): Promise<MemoryResult<{ field: AboutYouField; text: string }>> {
    if (!isAboutYouField(field)) return failure(unknownField(field));
    const cleaned = cleanText(rawText, this.#maxFieldChars, "an about-you field");
    if ("error" in cleaned) return failure(cleaned.error);

    const now = new Date(this.#now()).toISOString();
    await this.#commitAboutYou((doc) => {
      doc[FIELD_KEY[field]] = cleaned.text;
      doc.updatedAt = now;
    });
    return { ok: true, value: { field, text: cleaned.text } };
  }

  /** Clear one shared about-you field.  Clearing an empty field changes nothing. */
  async clearAboutYouField(
    field: string,
  ): Promise<MemoryResult<{ field: AboutYouField; cleared: boolean }>> {
    if (!isAboutYouField(field)) return failure(unknownField(field));

    let cleared = false;
    const now = new Date(this.#now()).toISOString();
    await this.#commitAboutYou((doc) => {
      if (doc[FIELD_KEY[field]] === undefined) return;
      delete doc[FIELD_KEY[field]];
      doc.updatedAt = now;
      cleared = true;
    });
    return { ok: true, value: { field, cleared } };
  }

  /** Committed about-you document, or undefined when no field was ever set. */
  async aboutYou(): Promise<AboutYouDocValue | undefined> {
    const doc = await this.#harness!.snapshot(AboutYouDoc, BACKGROUND_CONTEXT);
    return doc === undefined ? undefined : clone(doc);
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /** One commit on a bot's memory document, reported after the commit. */
  async #commitMemory<T>(
    convId: ConversationId,
    change: (doc: Draft<MemoryDocValue>) => T,
  ): Promise<T> {
    const outcome = await this.#harness!.commit(async (tx: Tx) => {
      const doc = await tx.doc(MemoryDoc, convId);
      const before = JSON.stringify(doc);
      const value = change(doc);
      return { value, revision: bumpIfChanged(doc, before) };
    }, BACKGROUND_CONTEXT);
    if (outcome.revision !== 0)
      this.#report({ kind: "memory", convId, revision: outcome.revision });
    return outcome.value;
  }

  /** One commit on the shared about-you document, reported after the commit. */
  async #commitAboutYou<T>(change: (doc: Draft<AboutYouDocValue>) => T): Promise<T> {
    const outcome = await this.#harness!.commit(async (tx: Tx) => {
      const doc = await tx.doc(AboutYouDoc);
      const before = JSON.stringify(doc);
      const value = change(doc);
      return { value, revision: bumpIfChanged(doc, before) };
    }, BACKGROUND_CONTEXT);
    if (outcome.revision !== 0) this.#report({ kind: "about-you", revision: outcome.revision });
    return outcome.value;
  }

  /** Hand one committed change to every listener, contained. */
  #report(change: MemoryChange): void {
    for (const listener of this.#listeners) {
      try {
        listener(change);
      } catch (error) {
        process.stderr.write(
          `[hydra-daemon] memory: change listener failed (${describeError(error)})\n`,
        );
      }
    }
  }
}

function unknownKind(kind: string): string {
  return `Unknown kind "${kind}". Use "preference", "rule" or "fact".`;
}

function unknownField(field: string): string {
  return `Unknown field "${field}". Use "name", "role" or "working_hours".`;
}

/** The one sentence for an entry id that is not in memory. */
export function noEntryText(id: string): string {
  return `There is no memory entry with id ${id}.`;
}

// ─── Extension ────────────────────────────────────────────────────────────────

/**
 * Build the memory extension: the three tools plus the two prompt sections.
 *
 * Both sections read the committed documents through the section input, so
 * their text is exactly the committed state and pi-durable re-sends them only
 * when it changes.
 *
 * Forgetting is not erasing (gnosis fvydub): pi-durable sends a changed section
 * as a mid-conversation system message, so a forgotten entry's earlier copy —
 * and the chat message it came from — stay in the conversation until compaction
 * or reset, and stay in SQLite.
 */
export function createMemoryExtension(options: MemoryOptions = {}): {
  extension: Extension;
  service: MemoryService;
} {
  const service = new MemoryService(options);

  const aboutYou = section("about-you", async (input: PromptInput, context: Context) => {
    const doc = await input.read.snapshot(AboutYouDoc, context);
    return aboutYouSection(doc);
  });

  const memory = section("memory", async (input: PromptInput, context: Context) => {
    const doc = await input.read.snapshot(MemoryDoc, input.conversationId, context);
    return memorySection(doc);
  });

  const extension = defineExtension({
    name: "memory",
    tools: memoryTools(service),
    sections: [aboutYou, memory],
  });

  return { extension, service };
}
