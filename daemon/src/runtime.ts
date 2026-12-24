/**
 * Keep the Node 22 and 24 security minimums. Node 26 needs the V8 JSON
 * parser fix for CVE-2026-143945 before the daemon reads input.
 */
export const NODE_FLOORS = [
  [22, 23, 4],
  [24, 22, 1],
  [26, 15, 1],
] as const satisfies readonly [major: number, minor: number, patch: number][];

export const NODE_REQUIREMENT = NODE_FLOORS.map(
  ([major, minor, patch]) => `>=${major}.${minor}.${patch} <${major + 1}`,
).join(" || ");

export function isSupportedNode(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const floor = NODE_FLOORS.find(([line]) => line === major);
  if (!floor) return false;
  const [, minMinor, minPatch] = floor;
  return minor > minMinor || (minor === minMinor && patch >= minPatch);
}
