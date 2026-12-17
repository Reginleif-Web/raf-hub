import { expect, test } from "bun:test";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EngineerRouter, type EngineerTurnReview } from "../src/hub/engineer-router.ts";
import type { CodexTurnReport } from "../src/hub/codex-conversation.ts";
import type { SessionRecord } from "../src/hub/sessions.ts";
import { tempDir } from "./helpers.ts";

test("reflection can follow its completed owner message once and expires when the owner moves on", async () => {
  const dir = tempDir(), sessionId = "session", threadId = "codex-thread";
  writeFileSync(join(dir, "chief-engineer.json"), JSON.stringify({ version: 1, provider: "codex" }));
  let session: SessionRecord = { title: "Test", project: "Test", enabled: true, cwd: dir };
  const inputs: string[] = [];
  const router = new EngineerRouter({
    rigDir: dir,
    sessions: { get: () => session, patch: (_id, fields) => { session = { ...session, ...fields }; } },
    createConversation: () => ({
      start: async () => threadId,
      turn: async (text: string, _images?: readonly string[], report?: (turn: CodexTurnReport) => void) => {
        inputs.push(text);
        report?.({ threadId, turnId: String(inputs.length), items: [] });
        return "reply";
      },
      interrupt: async () => {}, close: () => {},
    }),
  });
  try {
    const reports: EngineerTurnReview[] = [];
    await router.run(sessionId, "1", "First owner message", [], turn => reports.push(turn));
    expect(reports.map(turn => turn.turnId)).toEqual(["1"]);
    expect(session.codexReview).toMatchObject({ ownerKey: "1", threadId, turnId: "1" });
    await router.runSystemReport(sessionId, "background", "Background result");
    expect(await router.reflect(sessionId, "1", threadId, "Clarify the reply")).toBe("reply");
    expect(inputs[2]).toContain("feedback supplies no owner request");
    expect(session.codexHistory?.filter(entry => entry.role === "user").map(entry => entry.text)).toEqual(["First owner message"]);
    expect(await router.reflect(sessionId, "1", threadId, "Clarify the reply")).toBe("reply");
    await router.run(sessionId, "2", "Second owner message");
    await router.run(sessionId, "3", "Newest owner message");
    expect(await router.reflect(sessionId, "2", threadId, "A stale correction")).toBeUndefined();
    expect(inputs).toHaveLength(5);
  } finally { router.close(); rmSync(dir, { recursive: true, force: true }); }
});
