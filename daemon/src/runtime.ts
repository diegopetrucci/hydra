/**
 * Keep the Node 22 and 24 security minimums. Node 26 needs the V8 JSON
 * parser fix for CVE-2026-143945 before the daemon reads input.
 */
export const NODE_REQUIREMENT = ">=22.23.4 <23 || >=24.22.1 <25 || >=26.15.1 <27";

export function isSupportedNode(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const floor = new Map<number, [number, number]>([
    [22, [23, 4]],
    [24, [22, 1]],
    [26, [15, 1]],
  ]).get(major);
  if (!floor) return false;
  const [minMinor, minPatch] = floor;
  return minor > minMinor || (minor === minMinor && patch >= minPatch);
}
