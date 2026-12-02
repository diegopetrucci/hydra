/**
 * device-id.ts
 *
 * The stable installation id Sign in with ChatGPT sends to OpenAI as the agent
 * host id: a UUID in `<dataDir>/device-id`, mode 0600, created on first use. Not a
 * secret, but private to this installation; never logged.
 */

import { randomUUID } from "node:crypto";
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One initialisation per data directory at a time, so overlapping first logins share an id. */
const inflight = new Map<string, Promise<string>>();

/**
 * Load the installation's device id, creating it when the file is missing and
 * replacing it (atomically) when it is not a UUID. A valid existing file is made
 * 0600. Resolves before a login starts because pi-ai's `getDeviceId` is
 * synchronous. Overlapping calls for one directory share a single initialisation.
 */
export function loadOrCreateDeviceId(dataDir: string): Promise<string> {
  const running = inflight.get(dataDir);
  if (running) return running;
  const started = initDeviceId(dataDir).finally(() => inflight.delete(dataDir));
  inflight.set(dataDir, started);
  return started;
}

async function initDeviceId(dataDir: string): Promise<string> {
  const path = join(dataDir, "device-id");
  try {
    const existing = (await readFile(path, "utf-8")).trim();
    if (UUID_PATTERN.test(existing)) {
      await chmod(path, 0o600);
      return existing.toLowerCase();
    }
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const id = randomUUID();
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${id}\n`, { mode: 0o600 });
  await rename(tmp, path);
  await chmod(path, 0o600);
  return id;
}
