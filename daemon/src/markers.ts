/**
 * markers.ts – the shared prefixes that say a submission was the daemon's, and
 * what each of them means for the turn it starts.
 *
 * A user entry whose text starts with HYDRA_MARKER_PREFIX is not something
 * the human typed: bots.history hides it, and user-input.ts treats it as a
 * non-human turn.  Every trigger marker must start with that prefix.
 *
 * A submission whose requestId starts with HYDRA_REQUEST_PREFIX is one the
 * daemon minted itself (intro, routine run, CI wake, bot message, bot reply).
 * Everything else is a client message id the app generated for something a person
 * typed.  The watcher uses that to mark a failed background run on bot.error, and
 * `runOriginOfRequestId` uses it to say which of those triggers a run belongs to —
 * the one place a protocol event can carry that, because the trigger text itself
 * is hidden from the app.
 *
 * Every namespace lives here so one classifier can name them all: the modules that
 * mint a request id import theirs from this file, so a prefix cannot drift out of
 * the list below without failing to compile.
 */

/**
 * Shared prefix that covers every Hydra hidden trigger message
 * (intro, routine run and CI wake).  bots.history hides any user entry whose
 * text starts with this string, so a single check covers them all — including
 * the routine marker Run Now runs use, and the retired check-in one.
 */
export const HYDRA_MARKER_PREFIX = "[Hydra ";

/**
 * Shared prefix of every request id the daemon mints for its own submissions.
 * `bots.send` passes the app's client message id instead (a UUID), so a request
 * id starting with this prefix was never typed by a person.
 */
export const HYDRA_REQUEST_PREFIX = "hydra-";

/**
 * The intro's request id.  It has no suffix: pi-durable scopes a request id to
 * one conversation, so each bot is admitted its intro at most once.
 */
export const INTRO_REQUEST_ID = "hydra-intro";

/** Request-id namespace of routine runs, scheduled and Run Now alike. */
export const ROUTINE_REQUEST_PREFIX = "hydra-routine-";

/** Request-id namespace of CI wakes. */
export const CI_REQUEST_PREFIX = "hydra-ci-";

/** Request-id namespace of bot-message deliveries. */
export const BOT_MESSAGE_REQUEST_PREFIX = "hydra-message-";

/** Request-id namespace of bot-message reports (an answer, or a notice there is none). */
export const BOT_REPLY_REQUEST_PREFIX = "hydra-reply-";

/** The one-off namespaces in this file, each of which must stay a daemon id. */
const REQUEST_NAMESPACES: ReadonlyArray<readonly [string, string]> = [
  ["INTRO_REQUEST_ID", INTRO_REQUEST_ID],
  ["ROUTINE_REQUEST_PREFIX", ROUTINE_REQUEST_PREFIX],
  ["CI_REQUEST_PREFIX", CI_REQUEST_PREFIX],
  ["BOT_MESSAGE_REQUEST_PREFIX", BOT_MESSAGE_REQUEST_PREFIX],
  ["BOT_REPLY_REQUEST_PREFIX", BOT_REPLY_REQUEST_PREFIX],
];
for (const [name, value] of REQUEST_NAMESPACES) {
  if (!value.startsWith(HYDRA_REQUEST_PREFIX)) {
    throw new Error(`${name} must start with HYDRA_REQUEST_PREFIX`);
  }
}

/**
 * Who started the turn a run is answering.
 *
 * `person` is a message the user typed.  The other five are the daemon's own
 * triggers, each with its own request-id namespace: a routine run (scheduled or
 * Run Now), a CI wake, the intro, a message another bot delivered (`botRequest`)
 * and a reply or notice another bot sent back (`botReply`).  A client uses this to
 * decide what may disturb the person — B's own turn on a bot message notifies
 * nobody, while a routine run and A's relay still do.
 *
 * Absent is a real answer: a run whose request id the daemon could not read —
 * before a restart's recovery, or a trigger from a version that no longer has a
 * namespace here — is unknown, and a client must fall back to its old behaviour
 * rather than guess.
 */
export type RunOrigin = "person" | "routine" | "ci" | "intro" | "botRequest" | "botReply";

/**
 * The origin of the turn one submission's request id started, or undefined when
 * it cannot be named: no request id at all, or a daemon id from a namespace this
 * version does not know (the retired check-in one, for instance).
 */
export function runOriginOfRequestId(requestId: string | undefined): RunOrigin | undefined {
  if (requestId === undefined) return undefined;
  if (requestId === INTRO_REQUEST_ID) return "intro";
  if (requestId.startsWith(ROUTINE_REQUEST_PREFIX)) return "routine";
  if (requestId.startsWith(CI_REQUEST_PREFIX)) return "ci";
  if (requestId.startsWith(BOT_MESSAGE_REQUEST_PREFIX)) return "botRequest";
  if (requestId.startsWith(BOT_REPLY_REQUEST_PREFIX)) return "botReply";
  // Anything else the daemon minted names no origin this version knows.
  if (isBackgroundRequestId(requestId)) return undefined;
  return "person";
}

/**
 * Whether a submission's request id belongs to one of the daemon's own hidden
 * triggers — the intro, a routine run (scheduled or Run Now), a CI wake, a bot
 * message or reply, or a retired check-in — rather than to a message a person
 * sent.
 */
export function isBackgroundRequestId(requestId: string): boolean {
  return requestId.startsWith(HYDRA_REQUEST_PREFIX);
}
