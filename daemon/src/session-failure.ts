/**
 * session-failure.ts – reacts to a pi-durable Session failure.
 *
 * Any Storage error closes the Session for good: `harness.closed` settles
 * with `{ kind: "failed", error }` (pi-durable's `SessionEnd`) and later calls
 * reject with SessionFailed. The daemon cannot recover in-process, so it logs
 * one stderr line and exits with code 1; the app's reconnect restarts it.
 */

import type { SessionEnd } from "@earendil-works/pi-durable";
import { describeError } from "./describe-error.js";

export function exitOnSessionFailure(
  closed: Promise<SessionEnd>,
  deps: { shutdown: (code: number, logLine: string) => void | Promise<void> },
): void {
  closed.then(
    (end) => {
      if (end.kind !== "failed") return;
      void deps.shutdown(
        1,
        `[hydra-daemon] Session failed: ${describeError(end.error)}. Exiting.\n`,
      );
    },
    () => {
      // `closed` is not expected to reject; treat it as a failure too.
      void deps.shutdown(1, "[hydra-daemon] Session closed promise rejected. Exiting.\n");
    },
  );
}
