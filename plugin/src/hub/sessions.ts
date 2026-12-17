import type { Messages } from "../shared/i18n/index.ts";
import type { Platform } from "../shared/platform.ts";

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import { z } from "zod";
import { PLATFORM } from "../shared/platform.ts";

const MAX_TOPIC_NAME = 128;
const SEP = " · ";
// How many renewals a topic can have passed through when a write follows them; far above any real chain.
const MAX_RENEWAL_HOPS = 64;
// A cswap profile folder: <number>-<email>.
const CSWAP_PROFILE = /^(\d+)-/;

// topicId: absent until the session first writes to Telegram (the topic is made then);
// disabledByUser: the user turned the mode off (tg_disable), so an interactive window does not turn it back on.
// cwd and account: where and on which cswap account the session last ran;
// transcript: its transcript file, as Claude Code's hook named it.
// launchedMode and launchedModeOffset: the mode and transcript size at the last mode-specific launch.
export type SessionRecord = {
  codexThreadId?: string;
  codexMode?: 'default' | 'plan';
  codexAutocompact?: number;
  // The last model, context size and account limits read from the thread, for /info while no process of it runs.
  codexStatus?: CodexStoredStatus;
  codexContextImported?: boolean;
  codexClaudeHistoryHash?: string;
  claudeHandoffPending?: boolean;
  codexCheckpoint?: CodexCheckpoint;
  codexLatestOwnerKey?: string;
  codexReview?: CodexPendingReview;
  codexPollAnswers?: Record<string, CodexPollAnswers>;
  // Keep idempotency keys even after later messages complete: replay must never execute an older input again.
  codexCheckpoints?: Record<string, CodexCheckpoint>;
  codexHistory?: { role: "user" | "assistant"; text: string }[];
  topicId?: number;
  title: string;
  project: string;
  enabled: boolean;
  disabledByUser?: boolean;
  cwd?: string;
  account?: string;
  transcript?: string;
  launchedMode?: string;
  launchedModeOffset?: number;
  // The session that took this one's topic when it was renewed; this one has no topic of its own any more.
  renewedTo?: string;
};

export type CodexStoredStatus = {
  at: string;
  model?: string;
  tokens?: { used: number; window: number | null };
  limits?: { windowMinutes: number; usedPercent: number; resetsAt: string | null }[];
  limitsAt?: string;
};
const codexStatusSchema = z.object({
  at: z.string(), model: z.string().optional(),
  tokens: z.object({ used: z.number(), window: z.number().nullable() }).optional(),
  limits: z.array(z.object({ windowMinutes: z.number(), usedPercent: z.number(), resetsAt: z.string().nullable() })).optional(),
  limitsAt: z.string().optional(),
});
export type CodexCheckpoint = { key: string; text: string; state: "pending" | "complete"; answer?: string; deferred?: boolean };
export type CodexPollAnswers = { turnKey: string; answers: Record<string, string>; complete?: boolean };
export type CodexPendingReview = {
  ownerKey: string;
  threadId: string;
  turnId: string;
  ownerText: string;
  answer: string;
  items: readonly Record<string, unknown>[];
  history: NonNullable<SessionRecord["codexHistory"]>;
  feedback?: string;
};
const codexCheckpointSchema = z.object({ key: z.string(), text: z.string(), state: z.enum(["pending", "complete"]),
  answer: z.string().optional(), deferred: z.boolean().optional() });
const codexHistorySchema = z.array(z.object({role: z.enum(["user", "assistant"]), text: z.string()}));
const codexReviewSchema = z.object({
  ownerKey: z.string(), threadId: z.string(), turnId: z.string(), ownerText: z.string(), answer: z.string(),
  items: z.array(z.record(z.string(), z.unknown())), history: codexHistorySchema, feedback: z.string().optional(),
});

const dataSchema: z.ZodType<Record<string, SessionRecord>> = z.record(
  z.string(),
  z.object({
    codexThreadId: z.string().optional(),
    codexMode: z.enum(['default', 'plan']).optional(),
    codexAutocompact: z.number().int().positive().optional(),
    codexStatus: codexStatusSchema.optional(),
    codexContextImported: z.boolean().optional(),
    codexClaudeHistoryHash: z.string().optional(),
    claudeHandoffPending: z.boolean().optional(),
    codexCheckpoint: codexCheckpointSchema.optional(),
    codexLatestOwnerKey: z.string().optional(),
    codexReview: codexReviewSchema.optional(),
    codexPollAnswers: z.record(z.string(), z.object({
      turnKey: z.string(), answers: z.record(z.string(), z.string()), complete: z.boolean().optional(),
    })).optional(),
    codexCheckpoints: z.record(z.string(), codexCheckpointSchema).optional(),
    codexHistory: codexHistorySchema.optional(),
    topicId: z.number().optional(),
    title: z.string(),
    project: z.string(),
    enabled: z.boolean(),
    disabledByUser: z.boolean().optional(),
    cwd: z.string().optional(),
    account: z.string().optional(),
    transcript: z.string().optional(),
    launchedMode: z.string().optional(),
    launchedModeOffset: z.number().optional(),
    renewedTo: z.string().optional(),
  }),
);

// The cswap account of a Claude Code config dir (…\sessions\1-me_gmail.com → "1").
export function accountOf(configDir: string | undefined, platform: Platform = PLATFORM): string | undefined {
  return configDir ? platform.pathBase(configDir).match(CSWAP_PROFILE)?.[1] : undefined;
}

// The persisted Telegram mode of a session, for a process that cannot ask the hub (the question hook with
// the hub down). Read only: unlike the store, it never moves an unreadable file aside. undefined: the file
// is missing or unreadable, or has no such session.
export function readSessionMode(file: string, sessionId: string): boolean | undefined {
  try {
    return dataSchema.parse(JSON.parse(readFileSync(file, "utf8")))[sessionId]?.enabled;
  } catch {
    return undefined;
  }
}

// sessionId → topic. Only the hub writes it; a session keeps its topic until a renewed session takes it over.
export class SessionStore {
  private data: Record<string, SessionRecord> = {};

  constructor(private file: string) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      return;
    }
    try {
      this.data = dataSchema.parse(JSON.parse(raw));
    } catch {
      try {
        renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch {}
    }
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.data[sessionId];
  }

  codexReviews(): [string, CodexPendingReview][] {
    return Object.entries(this.data).flatMap(([id, record]) => record.codexReview && !record.renewedTo ? [[id, record.codexReview]] : []);
  }

  // Persistence succeeds before in-memory state becomes visible to a model dispatch.
  patch(sessionId: string, fields: Partial<SessionRecord>): void {
    const previous = this.data[sessionId];
    if (!previous) throw new Error(`Unknown session: ${sessionId}`);
    this.data[sessionId] = { ...previous, ...fields };
    try { this.save(); } catch (error) { this.data[sessionId] = previous; throw error; }
  }

  // A renewed session never owns a topic, even if a stale record still names one.
  findByTopic(topicId: number): string | undefined {
    for (const [id, rec] of Object.entries(this.data)) if (rec.topicId === topicId && rec.renewedTo === undefined) return id;
    return undefined;
  }

  // The session whose topic this session writes to: itself, or, after a renewal, the session that took its topic
  // (through every later renewal). Bounded so a corrupt file with a loop cannot hang the hub.
  topicHolder(sessionId: string): string {
    let id = sessionId;
    for (let hops = 0; hops < MAX_RENEWAL_HOPS; hops++) {
      const next = this.data[id]?.renewedTo;
      if (next === undefined || !this.data[next]) return id;
      id = next;
    }
    return sessionId;
  }

  // A renewal: `toId` takes the topic of `fromId` and `fromId` loses it, in one write. `fallback` is the record
  // `toId` gets when it has none yet; an existing one keeps its own title, mode and place.
  moveTopic(fromId: string, toId: string, fallback: SessionRecord): void {
    const from = this.data[fromId];
    if (!from || from.topicId === undefined || fromId === toId) return;
    const { topicId, ...rest } = from;
    const to = this.data[toId] ?? fallback;
    this.data[toId] = { ...to, topicId, project: from.project, title: to.title || from.title };
    this.data[fromId] = { ...rest, renewedTo: toId };
    this.save();
  }

  set(sessionId: string, rec: SessionRecord): void {
    this.data[sessionId] = rec;
    this.save();
  }

  setTopicId(sessionId: string, topicId: number): void {
    const rec = this.data[sessionId];
    if (!rec) return;
    this.data[sessionId] = { ...rec, topicId };
    this.save();
  }

  setTitle(sessionId: string, title: string): void {
    const rec = this.data[sessionId];
    if (!rec || rec.title === title) return;
    this.data[sessionId] = { ...rec, title };
    this.save();
  }

  // Remembers where the session runs now; unknown values keep the old ones.
  setWhere(sessionId: string, cwd: string | undefined, account: string | undefined): void {
    const rec = this.data[sessionId];
    if (!rec) return;
    const next = { ...rec, ...(cwd ? { cwd } : {}), ...(account ? { account } : {}) };
    if (next.cwd === rec.cwd && next.account === rec.account) return;
    this.data[sessionId] = next;
    this.save();
  }

  setTranscript(sessionId: string, path: string): void {
    const rec = this.data[sessionId];
    if (!rec || rec.transcript === path) return;
    this.data[sessionId] = { ...rec, transcript: path };
    this.save();
  }

  // A start without a mode forgets the last one: the window no longer runs it.
  setLaunchedMode(sessionId: string, mode: string | undefined, offset: number | undefined): void {
    const rec = this.data[sessionId];
    if (!rec) return;
    const { launchedMode: _mode, launchedModeOffset: _offset, ...rest } = rec;
    this.data[sessionId] = mode ? { ...rest, launchedMode: mode, launchedModeOffset: offset } : rest;
    this.save();
  }

  // byUser: the user's own tg_disable. It is kept until the mode is turned on again.
  setEnabled(sessionId: string, on: boolean, byUser = false): void {
    const rec = this.data[sessionId];
    if (!rec) return;
    const next: SessionRecord = { ...rec, enabled: on };
    if (on) delete next.disabledByUser;
    else if (byUser) next.disabledByUser = true;
    if (next.enabled === rec.enabled && next.disabledByUser === rec.disabledByUser) return;
    this.data[sessionId] = next;
    this.save();
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n");
    renameSync(tmp, this.file);
  }
}

export function topicName(project: string, title: string, m: Messages): string {
  const t = title.trim() || m.untitledTopic;
  const name = `${project}${SEP}${t}`;
  if (name.length <= MAX_TOPIC_NAME) return name;
  return name.slice(0, MAX_TOPIC_NAME - 1) + "…";
}
