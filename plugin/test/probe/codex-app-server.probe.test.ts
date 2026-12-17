import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CodexConversation } from '../../src/hub/codex-conversation.ts';
import { CodexCleanupRefused, EngineerRouter } from '../../src/hub/engineer-router.ts';
import type { SessionRecord } from '../../src/hub/sessions.ts';
import { tempDir, waitFor } from '../helpers.ts';
import { developerText, spawnIn, startStub, stubHome, type Stub } from './codex-stub.ts';

// Probe category: drives the INSTALLED Codex app-server (a stub model, a throw-away CODEX_HOME) to check what the hub
// relies on for /mode, /rename, /info, /compact and /cleanup. Opt-in: RAF_HUB_CODEX_PROBE=1 bun test test/probe
// Facts below were read from Codex 0.172.0; a different Codex may change them, which is what this probe is for.
const enabled = process.env.RAF_HUB_CODEX_PROBE === '1';
const probe = enabled ? test : test.skip;
const PROFILE = 'RAF-PROFILE-MARKER delegate to executors';

let stub: Stub;
let home: string;
let cwd: string;
const open: CodexConversation[] = [];
beforeEach(() => {
  stub = startStub();
  const dir = tempDir('codex-probe-');
  home = join(dir, 'home');
  cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  stubHome(home, stub.url);
});
afterEach(() => { for (const client of open.splice(0)) client.close(); stub?.stop(); });

const conversation = () => {
  const client = new CodexConversation({ spawn: spawnIn(home), developerInstructions: async () => PROFILE });
  open.push(client);
  return client;
};
const read = (client: CodexConversation, threadId: string) => (client as any).request('thread/read', { threadId, includeTurns: false }).then((result: any) => result.thread);

probe('plan mode keeps the RAF profile, adds the plan instructions, and is restored when the thread is reopened', async () => {
  const first = conversation();
  const threadId = await first.start({ cwd });
  await first.turn('hello');
  expect(developerText(stub.bodies[0])).toContain(PROFILE);
  expect(developerText(stub.bodies[0])).not.toContain('collaboration_mode');
  expect(await first.mode('plan')).toBe('plan');
  await first.turn('plan it');
  expect(developerText(stub.bodies[1])).toContain(PROFILE);
  expect(developerText(stub.bodies[1])).toMatch(/<collaboration_mode># Plan Mode/);
  first.close();
  const second = conversation();
  await second.start({ cwd, threadId });
  expect(await second.mode()).toBe('plan');
  await second.turn('after the restart');
  expect(developerText(stub.bodies[2])).toContain(PROFILE);
  expect(developerText(stub.bodies[2])).toMatch(/# Plan Mode/);
  expect(await second.mode('default')).toBe('default');
  await second.turn('back to default');
  expect(developerText(stub.bodies[3])).toContain(PROFILE);
});

probe('a name given to a thread with no turns is stored in the thread and survives a new process', async () => {
  const first = conversation();
  const threadId = await first.start({ cwd });
  await first.rename('Planned changes');
  expect((await read(first, threadId)).name).toBe('Planned changes');
  first.close();
  const second = conversation();
  await second.start({ cwd, threadId });
  expect(second.threadName).toBe('Planned changes');
  expect((await read(second, threadId)).name).toBe('Planned changes');
});

probe('a reopened thread reports its context size again, and the thread file is the one the app-server names', async () => {
  const first = conversation();
  const threadId = await first.start({ cwd });
  stub.usage.total = 4000;
  await first.turn('hello');
  expect(first.tokens()?.used).toBe(4005);
  expect(first.rolloutPath && existsSync(first.rolloutPath)).toBe(true);
  first.close();
  const second = conversation();
  await second.start({ cwd, threadId });
  expect(await waitFor(() => second.tokens(), 10_000)).toMatchObject({ used: 4005 });
  expect(second.modelProvider).toBe('stub');
});

probe('a local compaction applies the custom instructions and reports a real size afterwards', async () => {
  const client = conversation();
  await client.start({ cwd, config: { compact_prompt: 'CUSTOM-COMPACT-PROMPT keep decisions' } });
  stub.usage.total = 60000;
  await client.turn('a long discussion');
  stub.reply.text = 'SUMMARY';
  const before = stub.bodies.length;
  const result = await client.compact();
  expect(stub.bodies.length - before).toBe(1);
  expect(JSON.stringify(stub.bodies.at(-1))).toContain('CUSTOM-COMPACT-PROMPT');
  expect(result.before).toBe(60005);
  expect(result.after).toBeDefined();
  expect(result.after).toBe(client.tokens()!.used);
});

probe('the autocompact threshold given at reopening compacts by itself, and a limit above 90% of the window is capped', async () => {
  const first = conversation();
  const threadId = await first.start({ cwd });
  await first.turn('hello');
  first.close();
  const capped = conversation();
  await capped.start({ cwd, threadId, config: { model_auto_compact_token_limit: 2000 } });
  stub.usage.total = 3000;
  await capped.turn('goes over the threshold');
  const before = stub.bodies.length;
  await capped.turn('next');
  expect(stub.bodies.length - before).toBe(2); // a compaction, then the turn
  capped.close();
  // 10M is far above the window; the turn after one that ended over 90% of the window still compacts.
  const huge = conversation();
  await huge.start({ cwd, threadId, config: { model_auto_compact_token_limit: 10_000_000 } });
  stub.usage.total = 250_000;
  await huge.turn('fill the window');
  const afterFill = stub.bodies.length;
  await huge.turn('next');
  expect(stub.bodies.length - afterFill).toBe(2);
  expect(huge.tokens()!.window).toBeLessThan(260_000);
  // 90% of it is what the router reports as the limit in force.
  expect(Math.floor(huge.tokens()!.window! * 0.9)).toBeLessThan(250_000);
});

function realRouter() {
  const dir = tempDir('codex-probe-router-');
  const records: Record<string, SessionRecord> = { s: { title: 'topic', project: 'p', enabled: true, cwd } };
  const router = new EngineerRouter({
    rigDir: dir,
    sessions: { get: id => records[id], patch: (id, fields) => { records[id] = { ...records[id], ...fields }; } },
    createConversation: options => {
      const client = new CodexConversation({ ...options, spawn: spawnIn(home), developerInstructions: async () => PROFILE });
      open.push(client);
      return client;
    },
  });
  return { dir, records, router };
}

probe('cleanup on the real app-server backs the thread file up, compacts, and releases only when the context really shrank', async () => {
  const { dir, router } = realRouter();
  try {
    stub.usage.total = 60000;
    await router.run('s', 'k1', 'a long discussion');
    stub.reply.text = 'SUMMARY';
    const result = await router.compact('s', { cleanup: true });
    expect(result.released).toBe(true);
    expect(result.before).toBe(60005);
    expect(result.after!).toBeLessThan(result.before!);
    expect(result.backup!.startsWith(join(dir, 'codex-backups', 's'))).toBe(true);
    const backup = readFileSync(result.backup!);
    expect(backup.length).toBeGreaterThan(0);
    // Compaction only appends to the thread file: the copy is a prefix of it, so nothing of the history is erased.
    const thread = readFileSync(open[0].rolloutPath!);
    expect(thread.length).toBeGreaterThan(backup.length);
    expect(thread.subarray(0, backup.length).equals(backup)).toBe(true);
    // The released thread answers again with its history, and the cleanup left the thread file intact.
    stub.reply.text = 'back';
    expect(await router.run('s', 'k2', 'still there?')).toBe('back');
  } finally { router.close(); }
});

probe('cleanup of a context too small to gain from compaction is refused and the thread stays connected', async () => {
  const { router } = realRouter();
  try {
    stub.usage.total = 2000;
    await router.run('s', 'k1', 'short');
    const refusal = await router.compact('s', { cleanup: true }).catch(error => error);
    expect(refusal).toBeInstanceOf(CodexCleanupRefused);
    expect(existsSync(refusal.backup)).toBe(true);
    expect(router.busy('s')).toBe(false);
    expect(await router.run('s', 'k2', 'continue')).toBe('stub answer');
  } finally { router.close(); }
});
