/**
 * routines-rules.test.ts – pure rule tests for routines.
 *
 * The time zone is pinned to Europe/London so DST claims are deterministic:
 * spring-forward is 2027-03-28 (01:00 → 02:00) and autumn fold is 2026-10-25
 * (02:00 BST → 01:00 GMT).
 *
 * Covered: next-slot computation for every/weekly/monthly/once, week wrap and
 * month ends (monthly is limited to day 1–28, so a leap year's Feb 29 can never
 * be a monthly slot), the DST gap moving forward for recurring rules and a
 * one-off rejected in it (both an explicit date-time and the day an HH:MM
 * selects), the fold running once at the earlier time, and the exact due/grace
 * boundaries (59/60/61 minutes late and landing on the next slot).
 */

const _originalTZ = process.env.TZ;
process.env.TZ = "Europe/London";

import { afterAll, describe, expect, it } from "vitest";
import {
  MISSED_GRACE_MS,
  MIN_INTERVAL_MINUTES,
  decideWake,
  fmtLocalTime,
  nextOccurrence,
  parseOnceAt,
  parseTimeOfDay,
  validateRule,
  whenSummary,
} from "../src/routines-rules.js";
import type { RoutineRule } from "../src/routines-rules.js";

afterAll(() => {
  if (_originalTZ === undefined) delete process.env.TZ;
  else process.env.TZ = _originalTZ;
});

/** Local epoch ms, month 1-based. */
const local = (y: number, mo: number, d: number, h = 0, mi = 0): number =>
  new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

const limits = { minIntervalMinutes: MIN_INTERVAL_MINUTES };
const permissive = { minIntervalMinutes: 0 };

/** Collect occurrences of a rule in [from, until). */
function occurrences(rule: RoutineRule, from: number, until: number): number[] {
  const result: number[] = [];
  let next = nextOccurrence(rule, from);
  while (next !== null && next < until) {
    result.push(next);
    next = nextOccurrence(rule, next);
  }
  return result;
}

// ─── Guard: the TZ pin is in effect ──────────────────────────────────────────

describe("TZ guard (Europe/London)", () => {
  it("spring-forward normalises 01:30 to 02:30", () => {
    expect(new Date(2027, 2, 28, 1, 30).getHours()).toBe(2);
  });

  it("winter is UTC+0 and summer is UTC+1", () => {
    expect(local(2027, 1, 1, 9)).toBe(Date.UTC(2027, 0, 1, 9));
    expect(local(2027, 6, 1, 9)).toBe(Date.UTC(2027, 5, 1, 8));
  });

  it("the autumn fold resolves 01:30 to the earlier (BST) occurrence", () => {
    // 01:30 BST is 00:30 UTC; the later (GMT) reading would be 01:30 UTC.
    expect(local(2026, 10, 25, 1, 30)).toBe(Date.UTC(2026, 9, 25, 0, 30));
  });
});

// ─── every ───────────────────────────────────────────────────────────────────

describe("every", () => {
  const rule: RoutineRule = { kind: "every", minutes: 15, anchor: local(2027, 1, 15, 10, 0) };

  it("returns the first slot after `from`, anchored explicitly", () => {
    expect(nextOccurrence(rule, rule.anchor)).toBe(rule.anchor + 15 * 60_000);
    expect(nextOccurrence(rule, rule.anchor + 1)).toBe(rule.anchor + 15 * 60_000);
    expect(nextOccurrence(rule, rule.anchor + 15 * 60_000 - 1)).toBe(rule.anchor + 15 * 60_000);
  });

  it("skips missed slots instead of catching up", () => {
    // Three hours of downtime on a 15-minute rule: the next slot is the first
    // one after now, not the first one after the missed due time.
    const now = rule.anchor + 3 * 60 * 60_000 + 7 * 60_000;
    const next = nextOccurrence(rule, now)!;
    expect(next).toBe(rule.anchor + ((3 * 60 + 15) / 15) * 15 * 60_000);
    expect(next - now).toBeLessThanOrEqual(15 * 60_000);
  });

  it("uses an anchor before `from`", () => {
    expect(nextOccurrence(rule, rule.anchor - 60 * 60_000)).toBe(rule.anchor);
  });

  it("validation enforces the injected minimum and the one-year cap", () => {
    expect(validateRule({ kind: "every", minutes: 4 }, 0, limits)).toEqual({
      error: "The minimum interval is 5 minutes.",
    });
    expect(validateRule({ kind: "every", minutes: 5 }, 0, limits)).toHaveProperty("rule");
    expect(validateRule({ kind: "every", minutes: 1 / 60 }, 0, permissive)).toHaveProperty("rule");
    expect(validateRule({ kind: "every", minutes: 525_601 }, 0, permissive)).toHaveProperty(
      "error",
    );
    expect(validateRule({ kind: "every", minutes: 0 }, 0, permissive)).toHaveProperty("error");
  });

  it("keeps an explicit anchor and defaults it to now", () => {
    const withAnchor = validateRule({ kind: "every", minutes: 30, anchor: 1234 }, 9999, limits);
    expect(withAnchor).toEqual({ rule: { kind: "every", minutes: 30, anchor: 1234 } });
    const withoutAnchor = validateRule({ kind: "every", minutes: 30 }, 9999, limits);
    expect(withoutAnchor).toEqual({ rule: { kind: "every", minutes: 30, anchor: 9999 } });
  });
});

// ─── weekly ──────────────────────────────────────────────────────────────────

describe("weekly", () => {
  it("finds the next listed weekday at HH:MM", () => {
    // 2027-01-15 is a Friday. Monday 09:00 and Wednesday 09:00 next.
    const rule: RoutineRule = { kind: "weekly", days: [1, 3], time: "09:00" };
    expect(nextOccurrence(rule, local(2027, 1, 15, 12, 0))).toBe(local(2027, 1, 18, 9, 0));
    expect(nextOccurrence(rule, local(2027, 1, 18, 9, 0))).toBe(local(2027, 1, 20, 9, 0));
  });

  it("wraps around the week", () => {
    const rule: RoutineRule = { kind: "weekly", days: [1], time: "09:00" };
    // Tuesday → next Monday, a full week later.
    expect(nextOccurrence(rule, local(2027, 1, 19, 10, 0))).toBe(local(2027, 1, 25, 9, 0));
  });

  it("deduplicates and sorts days, and rejects an empty list", () => {
    expect(validateRule({ kind: "weekly", days: [3, 1, 3], time: "07:05" }, 0, limits)).toEqual({
      rule: { kind: "weekly", days: [1, 3], time: "07:05" },
    });
    expect(validateRule({ kind: "weekly", days: [], time: "07:05" }, 0, limits)).toHaveProperty(
      "error",
    );
    expect(validateRule({ kind: "weekly", days: [7], time: "07:05" }, 0, limits)).toHaveProperty(
      "error",
    );
    expect(validateRule({ kind: "weekly", days: [1], time: "7:5" }, 0, limits)).toHaveProperty(
      "error",
    );
    expect(validateRule({ kind: "weekly", days: [1], time: "24:00" }, 0, limits)).toHaveProperty(
      "error",
    );
  });

  it("moves a spring-gap time forward and keeps the requested hour afterwards", () => {
    const rule: RoutineRule = { kind: "weekly", days: [0], time: "01:30" };
    // Eve of the 2027 spring-forward Sunday.
    const first = nextOccurrence(rule, local(2027, 3, 27, 23, 0))!;
    expect(new Date(first).getDate()).toBe(28);
    expect(new Date(first).getHours()).toBe(2);
    expect(new Date(first).getMinutes()).toBe(30);
    // The following Sunday is back at the requested local hour.
    const second = nextOccurrence(rule, first)!;
    expect(new Date(second).getDate()).toBe(4);
    expect(new Date(second).getMonth()).toBe(3); // April
    expect(new Date(second).getHours()).toBe(1);
    expect(new Date(second).getMinutes()).toBe(30);
  });
});

// ─── monthly ─────────────────────────────────────────────────────────────────

describe("monthly", () => {
  const rule: RoutineRule = { kind: "monthly", day: 28, time: "09:00" };

  it("hits the requested day in February, leap year or not", () => {
    // From just after January's slot, the next one is February's 28th: never
    // the 29th, because day 29 is not an allowed monthly rule.
    expect(nextOccurrence(rule, local(2028, 1, 28, 9, 0))).toBe(local(2028, 2, 28, 9, 0));
    expect(nextOccurrence(rule, local(2027, 1, 28, 9, 0))).toBe(local(2027, 2, 28, 9, 0));
  });

  it("rolls over month ends", () => {
    expect(nextOccurrence(rule, local(2028, 1, 28, 9, 0))).toBe(local(2028, 2, 28, 9, 0));
    expect(nextOccurrence(rule, local(2028, 2, 28, 9, 0))).toBe(local(2028, 3, 28, 9, 0));
    expect(nextOccurrence(rule, local(2028, 12, 28, 9, 0))).toBe(local(2029, 1, 28, 9, 0));
  });

  it("is limited to day 1–28", () => {
    expect(validateRule({ kind: "monthly", day: 28, time: "09:00" }, 0, limits)).toHaveProperty(
      "rule",
    );
    for (const day of [0, 29, 30, 31]) {
      expect(validateRule({ kind: "monthly", day, time: "09:00" }, 0, limits)).toHaveProperty(
        "error",
      );
    }
  });

  it("moves a spring-gap time forward", () => {
    const spring: RoutineRule = { kind: "monthly", day: 28, time: "01:30" };
    const at = nextOccurrence(spring, local(2027, 3, 1, 0, 0))!;
    expect(new Date(at).getDate()).toBe(28);
    expect(new Date(at).getHours()).toBe(2);
  });
});

// ─── once ────────────────────────────────────────────────────────────────────

describe("once", () => {
  it("returns its timestamp only while it is still future", () => {
    const at = local(2027, 5, 1, 12, 0);
    expect(nextOccurrence({ kind: "once", at }, at - 1)).toBe(at);
    expect(nextOccurrence({ kind: "once", at }, at)).toBeNull();
  });

  it("accepts HH:MM, YYYY-MM-DDTHH:MM and epoch ms", () => {
    const now = local(2027, 1, 15, 10, 0);
    expect(parseOnceAt("14:30", now)).toEqual({ ms: local(2027, 1, 15, 14, 30) });
    expect(parseOnceAt("09:00", now)).toEqual({ ms: local(2027, 1, 16, 9, 0) });
    expect(parseOnceAt("2027-06-15T14:30", now)).toEqual({ ms: local(2027, 6, 15, 14, 30) });
    expect(validateRule({ kind: "once", at: local(2027, 2, 1) }, now, limits)).toEqual({
      rule: { kind: "once", at: local(2027, 2, 1) },
    });
  });

  it("rejects a one-off at a non-existent local time and an impossible date", () => {
    const now = local(2027, 1, 1, 10, 0);
    expect(parseOnceAt("2027-03-28T01:30", now)).toHaveProperty("error");
    expect((parseOnceAt("2027-03-28T01:30", now) as { error: string }).error).toMatch(
      /does not exist because clocks spring forward/i,
    );
    expect(parseOnceAt("2027-02-30T09:00", now)).toHaveProperty("error");
    expect(parseOnceAt("2027-13-01T09:00", now)).toHaveProperty("error");
    expect(parseOnceAt("tomorrow", now)).toHaveProperty("error");
  });

  it("rejects an HH:MM one-off whose chosen day falls in the spring gap", () => {
    // 00:10 on the gap day: the next 01:30 is that day's, which clocks skip.
    const now = local(2027, 3, 28, 0, 10);
    const parsed = parseOnceAt("01:30", now);
    expect(parsed).toHaveProperty("error");
    expect((parsed as { error: string }).error).toMatch(
      /does not exist because clocks spring forward/i,
    );
    expect(validateRule({ kind: "once", at: "01:30" }, now, limits)).toHaveProperty("error");
    // The day before, the same HH:MM exists and is accepted.
    expect(parseOnceAt("01:30", local(2027, 3, 27, 0, 10))).toEqual({
      ms: local(2027, 3, 27, 1, 30),
    });
    // A time after the gap on the gap day is unaffected.
    expect(parseOnceAt("02:30", now)).toEqual({ ms: local(2027, 3, 28, 2, 30) });
  });

  it("rejects a past and a too-distant one-off", () => {
    const now = local(2027, 1, 15, 10, 0);
    expect(
      validateRule({ kind: "once", at: local(2027, 1, 15, 9, 0) }, now, limits),
    ).toHaveProperty("error");
    expect(validateRule({ kind: "once", at: now + 60_000 }, now, limits)).toHaveProperty("rule");
    expect(
      validateRule({ kind: "once", at: now + 2 * 365 * 24 * 60 * 60_000 }, now, limits),
    ).toHaveProperty("error");
  });
});

// ─── DST: fold runs once, at the earlier occurrence ─────────────────────────

describe("autumn fold", () => {
  it("runs a weekly time once at the earlier occurrence, not twice", () => {
    const rule: RoutineRule = { kind: "weekly", days: [0], time: "01:30" };
    const found = occurrences(rule, local(2026, 10, 24, 0, 0), local(2026, 10, 27, 0, 0));
    expect(found).toEqual([Date.UTC(2026, 9, 25, 0, 30)]);
    expect(new Date(found[0]!).getHours()).toBe(1);
  });

  it("skips the second (GMT) reading of a folded hour", () => {
    const rule: RoutineRule = { kind: "weekly", days: [0], time: "01:30" };
    // 01:15 GMT on the fold day is after the earlier reading and before the
    // later one: the occurrence already ran, so the next slot is next week.
    const next = nextOccurrence(rule, Date.UTC(2026, 9, 25, 1, 15))!;
    expect(new Date(next).getDate()).toBe(1);
    expect(new Date(next).getMonth()).toBe(10); // November
  });
});

describe("fall-back one-off HH:MM", () => {
  it("uses the second reading of a repeated local time while it is still ahead", () => {
    // 01:15 GMT: the 01:30 BST reading has passed, 01:30 GMT is 15 minutes away.
    expect(parseOnceAt("01:30", Date.UTC(2026, 9, 25, 1, 15))).toEqual({
      ms: Date.UTC(2026, 9, 25, 1, 30),
    });
    // Before the first reading, the first one is still chosen.
    expect(parseOnceAt("01:30", Date.UTC(2026, 9, 24, 23, 0))).toEqual({
      ms: Date.UTC(2026, 9, 25, 0, 30),
    });
    // After both readings, it rolls to tomorrow.
    expect(parseOnceAt("01:30", Date.UTC(2026, 9, 25, 1, 45))).toEqual({
      ms: local(2026, 10, 26, 1, 30),
    });
  });
});

describe("fall-back one-off HH:MM with a half-hour shift", () => {
  it("uses the real offset change, not an hour, for Lord Howe", () => {
    const previous = process.env.TZ;
    process.env.TZ = "Australia/Lord_Howe";
    try {
      // Clocks go back 30 minutes at 02:00 local on 2026-04-05: 01:45 happens at
      // 14:45Z (+11:00) and again at 15:15Z (+10:30).
      expect(parseOnceAt("01:45", Date.UTC(2026, 3, 4, 14, 50))).toEqual({
        ms: Date.UTC(2026, 3, 4, 15, 15),
      });
    } finally {
      process.env.TZ = previous;
    }
  });
});

describe("fall-back one-off HH:MM with a large shift", () => {
  it("finds the second occurrence when the clock goes back more than 2 hours (Casey)", () => {
    const previous = process.env.TZ;
    process.env.TZ = "Antarctica/Casey";
    try {
      // Clocks go back 3 hours (+11 -> +08) in the early hours of 2023-03-09:
      // 00:30 happens at 13:30Z (+11) and again at 16:30Z (+08).
      expect(parseOnceAt("00:30", Date.UTC(2023, 2, 8, 14, 0))).toEqual({
        ms: Date.UTC(2023, 2, 8, 16, 30),
      });
    } finally {
      process.env.TZ = previous;
    }
  });
});

describe("every-rule anchors", () => {
  it("returns no occurrence instead of spinning on a huge anchor", () => {
    const rule: RoutineRule = { kind: "every", minutes: 5, anchor: -(300000 * 2 ** 86) };
    expect(nextOccurrence(rule, 1_800_000_000_000)).toBeNull();
  });

  it("rejects out-of-range and fractional anchors", () => {
    for (const anchor of [-(300000 * 2 ** 86), 1e15, 1234.5]) {
      expect(validateRule({ kind: "every", minutes: 30, anchor }, 0, limits)).toHaveProperty(
        "error",
      );
    }
  });

  it("rounds a fractional stored anchor to whole milliseconds", () => {
    const rule: RoutineRule = { kind: "every", minutes: 5, anchor: 1000.5 };
    expect(nextOccurrence(rule, 0)).toBe(1001);
  });
});

describe("fractional-minute intervals", () => {
  it("returns whole-millisecond slots strictly after the reference", () => {
    const rule: RoutineRule = { kind: "every", minutes: 5.000003, anchor: 1_800_000_000_000 };
    let at = rule.anchor;
    for (let i = 0; i < 50; i++) {
      const next = nextOccurrence(rule, at)!;
      expect(Number.isInteger(next)).toBe(true);
      expect(next).toBeGreaterThan(at);
      at = next;
    }
  });

  it("keeps an exact 5-minute cadence unchanged", () => {
    const rule: RoutineRule = { kind: "every", minutes: 5, anchor: 1_800_000_000_000 };
    expect(nextOccurrence(rule, rule.anchor)).toBe(rule.anchor + 300_000);
    expect(nextOccurrence(rule, rule.anchor + 300_000)).toBe(rule.anchor + 600_000);
  });
});

// ─── due and grace boundaries ────────────────────────────────────────────────

describe("decideWake", () => {
  const every: RoutineRule = { kind: "every", minutes: 5, anchor: local(2027, 1, 15, 10, 0) };
  const due = every.anchor;

  it("runs exactly on time and within the window", () => {
    expect(decideWake(every, due, due, MISSED_GRACE_MS)).toEqual({ kind: "run" });
    expect(decideWake(every, due, due + 59_000, MISSED_GRACE_MS)).toEqual({ kind: "run" });
  });

  it("treats landing on the next slot as missed, not as a backlog", () => {
    expect(decideWake(every, due, due + 4 * 60_000, MISSED_GRACE_MS)).toEqual({ kind: "run" });
    expect(decideWake(every, due, due + 5 * 60_000, MISSED_GRACE_MS)).toEqual({
      kind: "missed",
      reason: "next_slot",
    });
    expect(decideWake(every, due, due + 6 * 60_000, MISSED_GRACE_MS)).toEqual({
      kind: "missed",
      reason: "next_slot",
    });
  });

  it("has exact 59/60/61-minute boundaries when no next slot intervenes", () => {
    const daily: RoutineRule = { kind: "weekly", days: [1, 2, 3, 4, 5, 6, 0], time: "09:00" };
    const dailyDue = local(2027, 1, 15, 9, 0);
    expect(decideWake(daily, dailyDue, dailyDue + 59 * 60_000, MISSED_GRACE_MS)).toEqual({
      kind: "run",
    });
    expect(decideWake(daily, dailyDue, dailyDue + 60 * 60_000, MISSED_GRACE_MS)).toEqual({
      kind: "run",
    });
    expect(decideWake(daily, dailyDue, dailyDue + 61 * 60_000, MISSED_GRACE_MS)).toEqual({
      kind: "missed",
      reason: "late",
    });
  });

  it("treats a once rule's past grace as missed", () => {
    const once: RoutineRule = { kind: "once", at: local(2027, 1, 15, 10, 0) };
    expect(decideWake(once, once.at, once.at + 60 * 60_000, MISSED_GRACE_MS)).toEqual({
      kind: "run",
    });
    expect(decideWake(once, once.at, once.at + 60 * 60_000 + 1, MISSED_GRACE_MS)).toEqual({
      kind: "missed",
      reason: "late",
    });
  });
});

// ─── derived summary ─────────────────────────────────────────────────────────

describe("whenSummary", () => {
  it("derives every kind from the rule", () => {
    expect(whenSummary({ kind: "every", minutes: 1, anchor: 0 })).toBe("every 1 minute");
    expect(whenSummary({ kind: "every", minutes: 30, anchor: 0 })).toBe("every 30 minutes");
    expect(whenSummary({ kind: "weekly", days: [3, 1], time: "09:00" })).toBe(
      "weekly on Mon, Wed at 09:00",
    );
    expect(whenSummary({ kind: "monthly", day: 5, time: "07:05" })).toBe(
      "monthly on day 5 at 07:05",
    );
    expect(whenSummary({ kind: "once", at: local(2027, 1, 15, 10, 0) })).toBe(
      `once at ${fmtLocalTime(local(2027, 1, 15, 10, 0))}`,
    );
  });
});

// ─── misc ────────────────────────────────────────────────────────────────────

describe("helpers", () => {
  it("formats local time locale-independently", () => {
    expect(fmtLocalTime(local(2026, 10, 9, 19, 31))).toBe("Fri 9 Oct 2026, 19:31");
  });

  it("parses HH:MM strictly", () => {
    expect(parseTimeOfDay("00:00")).toEqual({ h: 0, m: 0 });
    expect(parseTimeOfDay("23:59")).toEqual({ h: 23, m: 59 });
    expect(parseTimeOfDay("24:00")).toBeNull();
    expect(parseTimeOfDay("9:5")).toBeNull();
    expect(parseTimeOfDay("09:60")).toBeNull();
  });

  it("rejects unknown rule kinds", () => {
    expect(validateRule({ kind: "cron", expr: "* * * * *" }, 0, limits)).toHaveProperty("error");
    expect(validateRule(null, 0, limits)).toHaveProperty("error");
  });
});
