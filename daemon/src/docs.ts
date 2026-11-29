/**
 * Custom pi-durable document definitions for Hydra, plus the shared
 * metaToBotInfo helper used by both daemon-core and bot-watcher.
 *
 * BotsRegistryDoc – session-scoped; maps conversation-id → bot metadata.
 *
 * Types use only JSON-primitive-compatible shapes so they satisfy the
 * pi-durable `JsonObject` constraint (`{ [key: string]: JsonValue }`).
 * StoredBotMeta is cast to/from the doc values at call sites.
 */

import { defineDoc } from "@earendil-works/pi-durable";
import { BOT_MODEL } from "./models.js";
import type { BotInfo } from "./protocol.js";
import { formatModelRef } from "./protocol.js";

/**
 * A bot's role: "primary" for the one main bot (BOSSMAN) every user gets, and
 * "" for every bot the app creates.  Only the daemon makes a primary bot.  A
 * record stored before roles existed has no role field and reads as "".
 */
export type BotRole = "" | "primary";

/** Typed view of one stored bot.  All values are strings so the record is a JsonValue. */
export interface StoredBotMeta {
  name: string;
  role: BotRole;
  createdAt: string;
  /** pi-ai provider id, e.g. "anthropic". */
  provider: string;
  /** pi-ai model id, e.g. "claude-sonnet-5-5". */
  modelId: string;
  instructions: string;
  lastMessagePreview: string;
  lastMessageAt: string;
}

/**
 * A flat string-to-string map satisfies JsonValue:
 *   Record<string, string> ≈ { [key: string]: string } ≈ { [key: string]: JsonValue }
 *
 * The stored value for each bot is Record<string, string>; we cast to/from
 * StoredBotMeta at call sites.
 */
export const BotsRegistryDoc = defineDoc<{ bots: Record<string, Record<string, string>> }>({
  // One record per bot, keyed by conversation id; its fields are StoredBotMeta
  // (name, role, createdAt, provider, modelId, instructions, last message).
  kind: "hydra.bots-registry",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ bots: {} }),
});

// ─── Serialisation helpers ────────────────────────────────────────────────────

/** A stored role: the one known role, or "" for a missing field and anything else. */
function botRole(value: string | undefined): BotRole {
  return value === "primary" ? "primary" : "";
}

export function metaToRecord(meta: StoredBotMeta): Record<string, string> {
  return {
    name: meta.name,
    role: meta.role,
    createdAt: meta.createdAt,
    provider: meta.provider,
    modelId: meta.modelId,
    instructions: meta.instructions,
    lastMessagePreview: meta.lastMessagePreview,
    lastMessageAt: meta.lastMessageAt,
  };
}

export function recordToMeta(rec: Record<string, string>): StoredBotMeta {
  return {
    name: rec["name"] ?? "",
    role: botRole(rec["role"]),
    createdAt: rec["createdAt"] ?? "",
    provider: rec["provider"] ?? "",
    modelId: rec["modelId"] ?? "",
    instructions: rec["instructions"] ?? "",
    lastMessagePreview: rec["lastMessagePreview"] ?? "",
    lastMessageAt: rec["lastMessageAt"] ?? "",
  };
}

/**
 * Convert stored bot metadata to the protocol's BotInfo shape.
 * Shared by daemon-core and bot-watcher so there is one source of truth
 * for fallback provider/model values.
 */
export function metaToBotInfo(id: string, meta: StoredBotMeta): BotInfo {
  return {
    id,
    name: meta.name,
    primary: meta.role === "primary",
    instructions: meta.instructions,
    model: formatModelRef(meta.provider || BOT_MODEL.provider, meta.modelId || BOT_MODEL.modelId),
    createdAt: meta.createdAt,
    lastMessagePreview: meta.lastMessagePreview,
    lastMessageAt: meta.lastMessageAt,
  };
}
