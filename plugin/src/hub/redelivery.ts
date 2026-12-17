import type { Engineer } from "./terminal-inbox.ts";
import type { SessionRecord } from "./sessions.ts";

// When may a message that was handed to the chief engineer be handed to it again? One definition, for both engineers.
//
// A message the engine certainly did not read may be given again, to the same engineer, once its connection is back:
// nothing of it can have happened. One the engine may have read is never run again (its actions may have taken effect);
// the owner is told instead. What "read" means is the engine's own durable record of the message:
//   Claude - its transcript names the message (the plugin reports `seen` from the same record, so a window that died
//            between writing it and reporting it is told apart from one that never took the message);
//   Codex  - a checkpoint of the session names the message: the turn was started for it.
export type ReadEvidence = {
  /** Telegram message ids the Claude transcript of the session names. */
  transcript: ReadonlySet<number>;
  /** Telegram message ids a Codex turn was started for. */
  started: ReadonlySet<number>;
};

export function mayHaveBeenRead(engineer: Engineer, messageId: number, evidence: ReadEvidence): boolean {
  return engineer === "claude" ? evidence.transcript.has(messageId) : evidence.started.has(messageId);
}

/** The key of a Codex turn made from these messages. A turn of one message is keyed by its id alone. */
export const turnKey = (ids: readonly number[]): string => ids.join(",");

/** The messages a turn key names; empty for the keys of other turns (a review correction, a shell report). */
export const keyMessageIds = (key: string): number[] => /^\d+(,\d+)*$/.test(key) ? key.split(",").map(Number) : [];

/** Every checkpoint of the session, whatever its state: a turn was started for the messages in it. */
export function checkpointKeys(record: SessionRecord | undefined): string[] {
  if (!record) return [];
  return [...Object.values(record.codexCheckpoints ?? {}).map(checkpoint => checkpoint.key), ...(record.codexCheckpoint ? [record.codexCheckpoint.key] : [])];
}

export const startedMessageIds = (record: SessionRecord | undefined): Set<number> => new Set(checkpointKeys(record).flatMap(keyMessageIds));
