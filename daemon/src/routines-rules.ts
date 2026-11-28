/**
 * routines-rules.ts – pure rule model for Hydra routines.
 *
 * A routine's schedule is a validated rule in Mac local time:
 *  - `every`   N minutes (N >= the configured minimum, explicit anchor)
 *  - `weekly`  weekdays[] + HH:MM
 *  - `monthly` day 1–28 + HH:MM
 *  - `once`    an absolute timestamp
 *
 * Everything here is pure: no storage, no harness, no clock of its own.  All
 * occurrences are computed on the host's local time, and the DST handling is
 * the behaviour schedules.ts relied on:
 *  - spring gap: a recurring time that does not exist moves forward (the local
 *    Date is normalised by the runtime, e.g. 01:30 → 02:30);
 *  - autumn fold: a recurring time that happens twice runs once, at the earlier
 *    occurrence (the runtime resolves ambiguous local times to the first one);
 *  - a one-off at a non-existent local time is rejected, not moved.
 */

/** One routine rule.  Stored as-is in the routines document. */
export type RoutineRule =
  | { kind: "every"; minutes: number; anchor: number }
  | { kind: "weekly"; days: number[]; time: string }
  | { kind: "monthly"; day: number; time: string }
  | { kind: "once"; at: number };

/** Production minimum interval; tests inject a shorter one. */
export const MIN_INTERVAL_MINUTES = 5;

/** One year, as for schedules: no interval or one-off may exceed it. */
export const MAX_INTERVAL_MINUTES = 525_600;

/**
 * How late a due run may start: more than this after its due time, or at/after
 * the following slot, records the occurrence as missed instead of running it.
 */
export const MISSED_GRACE_MS = 60 * 60_000;

// ─── Local time helpers ───────────────────────────────────────────────────────

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Locale-independent local-time formatter.
 * Output: "Fri 9 Oct 2026, 19:31"
 */
export function fmtLocalTime(ms: number): string {
  const d = new Date(ms);
  const wday = WEEKDAYS[d.getDay()]!;
  const day = d.getDate();
  const mon = MONTHS[d.getMonth()]!;
  const year = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${wday} ${day} ${mon} ${year}, ${hh}:${mm}`;
}

/** Parse and range-check a local 'HH:MM' time. */
export function parseTimeOfDay(time: string): { h: number; m: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return { h, m };
}

// ─── Once parsing ─────────────────────────────────────────────────────────────

/**
 * Parse a one-off local time.
 * Accepts:
 *   - 'HH:MM'            → next occurrence today or tomorrow (local time)
 *   - 'YYYY-MM-DDTHH:MM' → exact local date-time
 *
 * A date-time that does not exist (Feb 30) is rejected, and so is a local time
 * skipped by the spring-forward gap: a one-off must never be silently moved.
 * The gap applies to 'HH:MM' too, on the day it selects.
 */
function repeatedLocalTime(d: Date, h: number, m: number, nowMs: number): number | null {
  const base = d.getTime();
  const offsets = new Set<number>();
  // Wall-clock offsets seen in the next day cover every fall-back shift.
  for (let hours = 0; hours <= 24; hours++) {
    offsets.add(new Date(base + hours * 3_600_000).getTimezoneOffset());
  }
  const first = d.getTimezoneOffset();
  const candidates: number[] = [];
  for (const off of offsets) {
    if (off <= first) continue;
    const t = base + (off - first) * 60_000;
    const c = new Date(t);
    if (t > nowMs && c.getDate() === d.getDate() && c.getHours() === h && c.getMinutes() === m) {
      candidates.push(t);
    }
  }
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

export function parseOnceAt(at: string, nowMs: number): { ms: number } | { error: string } {
  const hm = /^(\d{1,2}):(\d{2})$/.exec(at);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    if (h > 23 || m > 59) {
      return { error: `Invalid time '${at}': hours must be 0–23, minutes 0–59.` };
    }
    const now = new Date(nowMs);
    const candidate = (dayOffset: number): Date =>
      new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, m, 0, 0);
    let d = candidate(0);
    if (d.getTime() <= nowMs) {
      // DST fall-back repeats a local time; the first pass is behind us but a
      // later one may still be ahead today. The repeat is as far ahead as the
      // clock went back (not always an hour, and up to several), so every
      // possible instant of the local time is tried, earliest first.
      const second = repeatedLocalTime(d, h, m, nowMs);
      if (second !== null) return { ms: second };
      d = candidate(1);
    }
    // DST gap check: the chosen day has no such local time (clocks spring
    // forward), so the next occurrence must be rejected, not normalised.
    if (d.getHours() !== h || d.getMinutes() !== m) {
      return {
        error:
          `The time ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")} ` +
          `on ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ` +
          `does not exist because clocks spring forward at that hour. Please choose a different time.`,
      };
    }
    return { ms: d.getTime() };
  }

  const dt = /^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2})$/.exec(at);
  if (dt) {
    const yr = Number(dt[1]);
    const mo = Number(dt[2]);
    const dy = Number(dt[3]);
    const h = Number(dt[4]);
    const mn = Number(dt[5]);

    if (mo < 1 || mo > 12) {
      return { error: `Invalid date-time '${at}': month must be 1–12.` };
    }
    if (h > 23) {
      return { error: `Invalid date-time '${at}': hour must be 0–23.` };
    }
    if (mn > 59) {
      return { error: `Invalid date-time '${at}': minute must be 0–59.` };
    }

    const d = new Date(yr, mo - 1, dy, h, mn, 0, 0);
    // Round-trip check: a normalised calendar field means the day doesn't exist.
    if (d.getFullYear() !== yr || d.getMonth() !== mo - 1 || d.getDate() !== dy) {
      return {
        error: `Invalid date-time '${at}': day ${dy} does not exist in ${yr}-${String(mo).padStart(2, "0")}.`,
      };
    }
    // DST gap check: the requested local time doesn't exist that day.
    if (d.getHours() !== h || d.getMinutes() !== mn) {
      return {
        error:
          `The time ${String(h).padStart(2, "0")}:${String(mn).padStart(2, "0")} ` +
          `on ${yr}-${String(mo).padStart(2, "0")}-${String(dy).padStart(2, "0")} ` +
          `does not exist because clocks spring forward at that hour. Please choose a different time.`,
      };
    }
    return { ms: d.getTime() };
  }

  return {
    error: `'at' must be 'HH:MM' (next occurrence today or tomorrow) or 'YYYY-MM-DDTHH:MM', got '${at}'.`,
  };
}

// ─── Occurrences ──────────────────────────────────────────────────────────────

/**
 * The first occurrence strictly after `afterMs`, or null when the rule has none
 * left (`once` already due).
 *
 * Recurring calendar rules rebuild every candidate from its calendar fields, so
 * a DST-normalised hour never leaks into the following occurrences.
 */
export function nextOccurrence(rule: RoutineRule, afterMs: number): number | null {
  if (rule.kind === "every") {
    const step = rule.minutes * 60_000;
    if (!(step > 0)) throw new Error("nextOccurrence: 'every' needs a positive interval");
    // Slots are whole milliseconds, the anchor included.
    const anchor = Math.ceil(rule.anchor);
    if (afterMs < anchor) return anchor;
    // A fractional step must never yield a slot that is not strictly after
    // `afterMs`. A huge anchor can make `++k` stop changing the slot, so the
    // search is bounded and gives up (no occurrence) instead of spinning.
    let k = Math.floor((afterMs - anchor) / step) + 1;
    for (let tries = 0; tries < 8; tries++, k++) {
      const slot = Math.ceil(anchor + k * step);
      if (slot > afterMs) return slot;
    }
    return null;
  }

  if (rule.kind === "once") {
    return rule.at > afterMs ? rule.at : null;
  }

  const time = parseTimeOfDay(rule.time);
  if (!time) throw new Error(`nextOccurrence: invalid time '${rule.time}'`);
  const { h, m } = time;
  const from = new Date(afterMs);

  if (rule.kind === "weekly") {
    const days = new Set(rule.days);
    // At most one full week plus today; normalisation never leaves the day.
    for (let i = 0; i <= 8; i++) {
      const candidate = new Date(
        from.getFullYear(),
        from.getMonth(),
        from.getDate() + i,
        h,
        m,
        0,
        0,
      );
      if (candidate.getTime() <= afterMs) continue;
      if (!days.has(candidate.getDay())) continue;
      return candidate.getTime();
    }
    return null;
  }

  // monthly: day 1–28 always exists, so three candidate months always suffice.
  for (let i = 0; i <= 3; i++) {
    const candidate = new Date(from.getFullYear(), from.getMonth() + i, rule.day, h, m, 0, 0);
    if (candidate.getTime() <= afterMs) continue;
    if (candidate.getDate() !== rule.day) continue;
    return candidate.getTime();
  }
  return null;
}

// ─── Missed-run decision ──────────────────────────────────────────────────────

export type WakeDecision = { kind: "run" } | { kind: "missed"; reason: "late" | "next_slot" };

/**
 * Decide whether a due occurrence should run now or be recorded as missed.
 *
 * It runs only when it starts within `graceMs` of its due time and before the
 * next slot.  At exactly the grace boundary it still runs; one millisecond
 * later it is missed.  Landing exactly on the next slot is missed: that slot is
 * due, so this one is a backlog.
 */
export function decideWake(
  rule: RoutineRule,
  scheduledAt: number,
  nowMs: number,
  graceMs: number,
): WakeDecision {
  if (nowMs - scheduledAt > graceMs) return { kind: "missed", reason: "late" };
  const next = nextOccurrence(rule, scheduledAt);
  if (next !== null && nowMs >= next) return { kind: "missed", reason: "next_slot" };
  return { kind: "run" };
}

// ─── Derived summary ──────────────────────────────────────────────────────────

/** One-line description of the rule. Always derived, never stored. */
export function whenSummary(rule: RoutineRule): string {
  if (rule.kind === "every") {
    const m = rule.minutes;
    return `every ${m} minute${m === 1 ? "" : "s"}`;
  }
  if (rule.kind === "weekly") {
    const days = [...rule.days]
      .sort((a, b) => a - b)
      .map((d) => WEEKDAYS[d]!)
      .join(", ");
    return `weekly on ${days} at ${rule.time}`;
  }
  if (rule.kind === "monthly") {
    return `monthly on day ${rule.day} at ${rule.time}`;
  }
  return `once at ${fmtLocalTime(rule.at)}`;
}

// ─── Validation ───────────────────────────────────────────────────────────────

export interface RuleLimits {
  /** Minimum `every` interval in minutes (production 5). */
  minIntervalMinutes: number;
}

export type ValidatedRule = { rule: RoutineRule } | { error: string };

/**
 * Validate and normalise an untrusted rule (tool args or protocol input).
 * Weekly days are deduplicated and sorted; everything else is range-checked.
 */
const MAX_ANCHOR_MS = 1e14;

export function validateRule(input: unknown, nowMs: number, limits: RuleLimits): ValidatedRule {
  if (!input || typeof input !== "object") return { error: "A routine rule must be an object." };
  const raw = input as Record<string, unknown>;
  const kind = raw["kind"];

  if (kind === "every") {
    const minutes = raw["minutes"];
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
      return { error: "'every' needs a positive 'minutes' number." };
    }
    if (minutes > MAX_INTERVAL_MINUTES) {
      return {
        error: `'minutes' must be at most ${MAX_INTERVAL_MINUTES} (one year). Got ${minutes}.`,
      };
    }
    if (minutes < limits.minIntervalMinutes) {
      return { error: `The minimum interval is ${limits.minIntervalMinutes} minutes.` };
    }
    const anchorRaw = raw["anchor"];
    let anchor = nowMs;
    if (anchorRaw !== undefined) {
      if (typeof anchorRaw !== "number" || !Number.isFinite(anchorRaw)) {
        return { error: "'anchor' must be an epoch-milliseconds number." };
      }
      if (!Number.isSafeInteger(anchorRaw) || Math.abs(anchorRaw) > MAX_ANCHOR_MS) {
        return { error: "'anchor' must be a whole number of epoch milliseconds within ±1e14." };
      }
      anchor = anchorRaw;
    }
    return { rule: { kind: "every", minutes, anchor } };
  }

  if (kind === "weekly") {
    const daysRaw = raw["days"];
    if (!Array.isArray(daysRaw) || daysRaw.length === 0) {
      return { error: "'weekly' needs a non-empty 'days' array (0 = Sunday … 6 = Saturday)." };
    }
    const days = new Set<number>();
    for (const d of daysRaw) {
      if (typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > 6) {
        return { error: `'days' must contain whole numbers 0–6, got ${String(d)}.` };
      }
      days.add(d);
    }
    const time = raw["time"];
    if (typeof time !== "string" || !parseTimeOfDay(time)) {
      return { error: "'weekly' needs a 'time' in 'HH:MM' 24-hour local time." };
    }
    return { rule: { kind: "weekly", days: [...days].sort((a, b) => a - b), time } };
  }

  if (kind === "monthly") {
    const day = raw["day"];
    if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 28) {
      return { error: "'monthly' needs a whole 'day' from 1 to 28." };
    }
    const time = raw["time"];
    if (typeof time !== "string" || !parseTimeOfDay(time)) {
      return { error: "'monthly' needs a 'time' in 'HH:MM' 24-hour local time." };
    }
    return { rule: { kind: "monthly", day, time } };
  }

  if (kind === "once") {
    const at = raw["at"];
    let ms: number;
    if (typeof at === "number" && Number.isFinite(at)) {
      ms = at;
    } else if (typeof at === "string") {
      const parsed = parseOnceAt(at, nowMs);
      if ("error" in parsed) return { error: parsed.error };
      ms = parsed.ms;
    } else {
      return { error: "'once' needs an 'at' epoch-milliseconds number or local date-time string." };
    }
    if (ms <= nowMs) {
      return { error: `The scheduled time is in the past (${fmtLocalTime(ms)}).` };
    }
    if (ms > nowMs + MAX_INTERVAL_MINUTES * 60_000) {
      return { error: `The scheduled time is more than one year from now (${fmtLocalTime(ms)}).` };
    }
    return { rule: { kind: "once", at: ms } };
  }

  return { error: `Unknown rule kind '${String(kind)}'. Must be every, weekly, monthly or once.` };
}
