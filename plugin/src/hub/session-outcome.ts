import type { Messages } from "../shared/i18n/index.ts";
import type { MessageKind } from "../shared/notification.ts";
import type { RigError } from "./rig.ts";
import type { CodexCleanupFailed, CodexCleanupRefused, EngineerCompactResult } from "./engineer-router.ts";
import type { RigAutocompact, RigCleanup, RigCompact, RigRename, RigStop } from "./rig-session.ts";

import { literal } from "../shared/markdown.ts";
import { tokens } from "../shared/tokens.ts";
import { rigErrorText } from "./rig.ts";

// What the topic is told when a `rig session` call ends: the text and how loud it is.
export type SessionOutcome = { text: string; kind: MessageKind };

// rig's code for a session whose Claude Code does not have the hooks module loaded: only a restart helps.
const NO_MODULE_CODE = "session-no-module";

function compactedLine(c: { tokensBefore: number; tokensAfter: number } | { skip: string } | { error: string }, m: Messages): SessionOutcome {
  if ("skip" in c) return { text: m.compactSkipped({ reason: literal(c.skip) }), kind: "warning" };
  if ("error" in c) return { text: m.compactFailed({ error: literal(c.error) }), kind: "warning" };
  return { text: m.compactDoneTokens({ before: tokens(c.tokensBefore), after: tokens(c.tokensAfter) }), kind: "info" };
}

export function compactOutcome(value: RigCompact, m: Messages): SessionOutcome {
  return compactedLine(value, m);
}

export function renameOutcome(value: RigRename, m: Messages): SessionOutcome {
  return { text: m.renameDone({ name: literal(value.name) }), kind: "info" };
}

// rig's own words when it said any, otherwise the window that was set.
export function autocompactOutcome(value: RigAutocompact, m: Messages): SessionOutcome {
  const text = value.text?.trim();
  return { text: text ? literal(text) : m.autocompactDone({ window: String(value.window) }), kind: "info" };
}

export function cleanupOutcome(value: RigCleanup, m: Messages): SessionOutcome {
  const sizes = { before: tokens(value.compacted.tokensBefore), after: tokens(value.compacted.tokensAfter) };
  return { text: value.skillsRemoved > 0 ? m.cleanupDoneSkills({ ...sizes, skills: value.skillsRemoved }) : m.cleanupDone(sizes), kind: "info" };
}

// What a Codex /compact, /compact N and /cleanup ended with. The router gives sizes the app-server reported, never the
// success of the call: a compaction with no size after it is shown as unverified, not as done.
export type CodexControlValue =
  | { kind: "done"; result: EngineerCompactResult }
  | { kind: "refused"; error: CodexCleanupRefused }
  | { kind: "failed"; error: CodexCleanupFailed };
export type CodexControlRequest = { cleanup: boolean; prompt: boolean; window?: string };

export function codexControlOutcome(value: CodexControlValue, request: CodexControlRequest, m: Messages): SessionOutcome {
  const size = (n: number | undefined) => (n === undefined ? m.infoNoData : tokens(n));
  if (value.kind === "refused") {
    return { text: m.engineerCodexCleanupRefused({ before: size(value.error.before), after: size(value.error.after), backup: literal(value.error.backup) }), kind: "warning" };
  }
  if (value.kind === "failed") return { text: m.engineerCodexCleanupFailed({ reason: literal(value.error.message), backup: literal(value.error.backup) }), kind: "warning" };
  const { result } = value;
  if (request.window !== undefined) {
    const set = result.window;
    if (set?.requested != null && set.effective !== undefined && set.effective < set.requested) {
      return { text: m.engineerCodexAutocompactCapped({ window: String(set.requested), effective: String(set.effective) }), kind: "warning" };
    }
    return { text: m.autocompactDone({ window: String(set?.requested ?? "auto") }), kind: "info" };
  }
  if (request.cleanup && result.released && result.backup && result.before !== undefined && result.after !== undefined) {
    return { text: m.engineerCodexCleanupDone({ before: tokens(result.before), after: tokens(result.after), backup: literal(result.backup) }), kind: "info" };
  }
  let head: SessionOutcome;
  if (result.before === undefined || result.after === undefined) head = { text: m.engineerCodexCompactUnverified, kind: "warning" };
  else if (result.after >= result.before) head = { text: m.engineerCodexCompactNoChange({ before: tokens(result.before), after: tokens(result.after) }), kind: "warning" };
  else head = { text: m.compactDoneTokens({ before: tokens(result.before), after: tokens(result.after) }), kind: "info" };
  if (!request.prompt) return head;
  const note = result.remote === true ? m.engineerCodexCompactIgnored : result.remote === false ? m.engineerCodexCompactApplied : m.engineerCodexCompactPrompt;
  return { text: `${head.text}\n${note}`, kind: result.remote === true ? "warning" : head.kind };
}

// A stop reports its compaction even when another stop ended the session while it was compacting.
export function stopOutcome(value: RigStop, m: Messages): SessionOutcome {
  if (!value.stopped && value.compacted === undefined) return { text: m.sessionNotRunning, kind: "info" };
  if (value.compacted === null || value.compacted === undefined) return { text: m.sessionEnded, kind: "info" };
  const compacted = compactedLine(value.compacted, m);
  return { text: `${m.sessionEnded}\n${compacted.text}`, kind: compacted.kind };
}

// rig's own message goes as it is; a session without the module also learns what to do about it.
export function failureOutcome(error: RigError, m: Messages): SessionOutcome {
  const text = literal(rigErrorText(error, m));
  const needsRestart = error.kind === "rig" && error.code === NO_MODULE_CODE;
  return { text: needsRestart ? `${text}\n${m.sessionRestartHint}` : text, kind: "error" };
}
