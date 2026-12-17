import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CodexCleanupFailed, CodexCleanupRefused, EngineerRouter, type EngineerConversation } from '../src/hub/engineer-router.ts';
import type { SessionRecord } from '../src/hub/sessions.ts';
import { tempDir } from './helpers.ts';

// Router-level contract of /mode, /info, /compact and /cleanup under Codex, with a conversation that reports what the
// real app-server reports (checked against the installed app-server by probe/codex-app-server.probe.test.ts).
type Fake = Partial<EngineerConversation> & { closed: boolean };
function setup(options: { rollout?: boolean; compaction?: { before?: number; after?: number } | Error; tokens?: { used: number; window: number | null }; provider?: string } = {}) {
  const dir = tempDir('engineer-controls-');
  const cwd = join(dir, 'work'); mkdirSync(cwd);
  const rollout = join(dir, 'rollout-thread.jsonl');
  writeFileSync(rollout, 'line 1\nline 2\n');
  const records: Record<string, SessionRecord> = { s: { title: 'topic', project: 'p', enabled: true, cwd } };
  let now = Date.parse('2026-12-17T10:00:00Z');
  const started: { config?: Record<string, unknown> }[] = [];
  const modes: string[] = [];
  const conversations: Fake[] = [];
  let tokens = options.tokens;
  let compactCalls = 0;
  const router = new EngineerRouter({
    rigDir: dir,
    clock: () => now++,
    sessions: { get: id => records[id], patch: (id, fields) => { records[id] = { ...records[id], ...fields }; } },
    createConversation: o => {
      let current: 'default' | 'plan' = 'default';
      const fake: Fake = {
        closed: false,
        ...(options.rollout === false ? {} : { rolloutPath: rollout }),
        modelProvider: options.provider,
        start: async p => { started.push({ config: p.config }); await o.onThreadId?.(p.threadId ?? 'thread'); return p.threadId ?? 'thread'; },
        turn: async () => 'answer',
        tokens: () => tokens,
        compact: async () => {
          compactCalls++;
          const result = options.compaction ?? { before: 90000, after: 20000 };
          if (result instanceof Error) throw result;
          if (result.after !== undefined && tokens) tokens = { ...tokens, used: result.after };
          return result;
        },
        mode: async requested => { if (requested) { modes.push(requested); current = requested; } return current; },
        info: async () => ({ threadId: 'thread', cwd, model: 'gpt-x', active: false, tokens, limits: [{ windowMinutes: 300, usedPercent: 12, resetsAt: null }] }),
        interrupt: async () => {},
        close: () => { fake.closed = true; },
      };
      conversations.push(fake);
      return fake as EngineerConversation;
    },
  });
  return { dir, cwd, rollout, records, router, started, modes, conversations, compactCalls: () => compactCalls, advance: (ms: number) => { now += ms; } };
}

test('a plain compaction reports the sizes before and after and keeps the connection', async () => {
  const f = setup({ tokens: { used: 90000, window: 258400 } });
  const result = await f.router.compact('s', {});
  expect(result).toMatchObject({ before: 90000, after: 20000 });
  expect(f.conversations[0].closed).toBe(false);
  expect(f.records.s.codexStatus?.tokens).toEqual({ used: 20000, window: 258400 });
  f.router.close();
});

test('cleanup copies the thread file first, compacts, releases the session and says where the backup is', async () => {
  const f = setup({ tokens: { used: 90000, window: 258400 } });
  const result = await f.router.compact('s', { cleanup: true });
  expect(result.released).toBe(true);
  expect(result).toMatchObject({ before: 90000, after: 20000 });
  expect(result.backup?.startsWith(join(f.dir, 'codex-backups', 's'))).toBe(true);
  expect(readFileSync(result.backup!, 'utf8')).toBe('line 1\nline 2\n');
  expect(f.conversations[0].closed).toBe(true);
  expect(f.records.s.codexThreadId).toBe('thread');
  f.router.close();
});

test('cleanup whose compaction did not shrink the context releases nothing and keeps the thread usable', async () => {
  const f = setup({ tokens: { used: 90000, window: 258400 }, compaction: { before: 90000, after: 95000 } });
  const refusal = await f.router.compact('s', { cleanup: true }).catch(error => error);
  expect(refusal).toBeInstanceOf(CodexCleanupRefused);
  expect(refusal).toMatchObject({ before: 90000, after: 95000 });
  expect(existsSync(refusal.backup)).toBe(true);
  expect(f.conversations).toHaveLength(1);
  expect(f.conversations[0].closed).toBe(false);
  expect(await f.router.run('s', 'k1', 'next request')).toBe('answer');
  expect(f.conversations).toHaveLength(1);
  f.router.close();
});

test('cleanup of a compaction that reports no size afterwards is refused, never trusted', async () => {
  const f = setup({ compaction: { before: 90000 } });
  const refusal = await f.router.compact('s', { cleanup: true }).catch(error => error);
  expect(refusal).toBeInstanceOf(CodexCleanupRefused);
  expect(refusal.after).toBeUndefined();
  expect(f.conversations[0].closed).toBe(false);
  f.router.close();
});

test('a failed cleanup compaction keeps the connection, the stored history and the backup, and names the backup', async () => {
  const f = setup({ compaction: new Error('Compaction quota exhausted') });
  f.records.s.codexHistory = [{ role: 'user', text: 'earlier' }];
  const failure = await f.router.compact('s', { cleanup: true }).catch(error => error);
  expect(failure).toBeInstanceOf(CodexCleanupFailed);
  expect(failure.message).toBe('Compaction quota exhausted');
  expect(existsSync(failure.backup)).toBe(true);
  expect(f.conversations[0].closed).toBe(false);
  expect(f.records.s.codexHistory).toEqual([{ role: 'user', text: 'earlier' }]);
  f.router.close();
});

test('cleanup without a thread file to back up compacts nothing', async () => {
  const f = setup({ rollout: false });
  await expect(f.router.compact('s', { cleanup: true })).rejects.toThrow('thread file');
  expect(f.compactCalls()).toBe(0);
  expect(f.conversations[0].closed).toBe(false);
  f.router.close();
});

test('only the newest three cleanup backups of a session are kept', async () => {
  const f = setup({ tokens: { used: 90000, window: null } });
  for (let i = 0; i < 5; i++) await f.router.compact('s', { cleanup: true });
  expect(readdirSync(join(f.dir, 'codex-backups', 's'))).toHaveLength(3);
  f.router.close();
});

test('a custom instruction reports whether the compaction ran on the remote backend that ignores it', async () => {
  for (const [provider, remote] of [['openai', true], ['local-stub', false], [undefined, undefined]] as const) {
    const f = setup({ provider });
    const result = await f.router.compact('s', { prompt: 'Keep the migration notes' });
    expect(result.remote).toBe(remote);
    f.router.close();
  }
});

test('an autocompact threshold above what Codex allows is reported with the effective limit; auto clears it', async () => {
  const f = setup({ tokens: { used: 1000, window: 100000 } });
  // 90% of the window is the cap Codex puts on the limit (probe: usage over it compacts although the limit is 10M).
  expect(await f.router.compact('s', { window: '1000000' })).toEqual({ window: { requested: 1000000, effective: 90000 } });
  expect(f.records.s.codexAutocompact).toBe(1000000);
  expect(await f.router.compact('s', { window: '50000' })).toEqual({ window: { requested: 50000, effective: 50000 } });
  expect(await f.router.compact('s', { window: 'auto' })).toEqual({ window: { requested: null } });
  expect(f.records.s.codexAutocompact).toBeUndefined();
  f.router.close();
});

test('the autocompact threshold and the mode are applied again when the thread is reopened after a restart', async () => {
  const f = setup();
  await f.router.compact('s', { window: '80000' });
  await f.router.mode('s', 'plan');
  f.router.close();
  const reopened = new EngineerRouter((f.router as any).options);
  expect(await reopened.mode('s')).toBe('plan');
  expect(f.started.at(-1)?.config).toEqual({ model_auto_compact_token_limit: 80000 });
  expect(f.modes).toEqual(['plan', 'plan']);
  reopened.close();
});

test('info of a connected thread carries the autocompact threshold and is remembered for a released session', async () => {
  const f = setup({ tokens: { used: 90000, window: 258400 } });
  await f.router.compact('s', { window: '200000' });
  const live = await f.router.info('s');
  expect(live).toMatchObject({ model: 'gpt-x', tokens: { used: 90000, window: 258400 }, autocompact: 200000, limits: [{ windowMinutes: 300, usedPercent: 12 }] });
  expect(live.lastKnown).toBeUndefined();
  await f.router.compact('s', { cleanup: true });
  const released = await f.router.info('s');
  expect(released).toMatchObject({ threadId: 'thread', active: false, model: 'gpt-x', tokens: { used: 20000, window: 258400 }, autocompact: 200000, limits: [{ windowMinutes: 300, usedPercent: 12 }] });
  expect(released.lastKnown?.at).toMatch(/^2026-12-17T/);
  expect(f.conversations).toHaveLength(1);
  f.router.close();
});

