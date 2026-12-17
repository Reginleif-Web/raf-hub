import { afterEach, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hub, type HubOptions } from '../src/hub/hub.ts';
import { memLogger, offlineApi, tempDir } from './helpers.ts';
import { manualClock, turn } from './manual-clock.ts';
import { platformFor } from '../src/shared/platform.ts';

// A message handed to one chief engineer counts as delivered for the topic: a hub restart or a switch never gives it
// to the other engineer as a fresh command. Telegram message ids and the on-disk terminal inbox are the real ones;
// the Codex connection and the Claude window are fakes.
const SESSION = '22222222-2222-4222-8222-222222222222';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture() {
  const hubs: Hub[] = [];
  const dir = tempDir();
  const clock = manualClock();
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ [SESSION]: { topicId: 12, title: 'project', project: 'project', enabled: true, cwd: dir } }));
  let provider: 'claude' | 'codex' = 'codex';
  let codexFails: Error | undefined;
  const actions: string[] = [];
  const router = {
    provider: () => provider,
    prepare: async () => {},
    run: async (_id: string, key: string, text: string) => {
      actions.push(`codex:${key}:${text}`);
      // As the real router does before a turn: the checkpoint says the turn was started, whatever becomes of it.
      const checkpoint = { key, text, state: 'pending' as const };
      hubs.at(-1)!['store'].patch(SESSION, { codexCheckpoint: checkpoint });
      if (codexFails) throw codexFails;
      hubs.at(-1)!['store'].patch(SESSION, { codexCheckpoint: { ...checkpoint, state: 'complete' as const, answer: 'Codex response' } });
      return 'Codex response';
    },
    handoff: async () => 'Historical context, not a new instruction',
    busy: () => false,
    stop: () => false,
    close: () => {},
    disconnect: () => {},
  };
  const api = offlineApi();
  api.sendMessage = async () => ({ message_id: 1 });
  const options = {
    port: 0, sessionsFile: join(dir, 'sessions.json'), outboxFile: join(dir, 'outbox.json'), filesDir: join(dir, 'files'), inboxDir: join(dir, 'inbox'),
    api, config: () => ({ groupId: '-1001', allowFrom: ['1234'], turnEndChime: '' }), idleMs: 0, timers: clock, readyDelayMs: 0, platform: platformFor('linux'),
    log: memLogger(), onExit() {}, engineerRouter: router, rigDir: '/unused-rig', hubCommit: () => 'invented-commit', repository: dir,
    findRig: () => '/bin/raf', runRig: async () => ({ code: 0, stdout: '{}', stderr: '' }),
  } as unknown as HubOptions;
  const start = () => { const hub = new Hub(options); hub['running'] = true; hubs.push(hub); return hub; };
  cleanups.push(() => { for (const hub of hubs) hub['running'] = false; clock.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const message = (id: number, text: string) => ({ message_id: id, date: 1, chat: { id: -1001, type: 'supergroup' as const }, from: { id: 1234, is_bot: false, first_name: 'owner' }, message_thread_id: 12, is_topic_message: true as const, text });
  const intake = async (hub: Hub, id: number, text: string) => {
    await hub['processUpdate'](api, { update_id: id, message: message(id, text) });
    // The quiet window of a Claude batch passes on the manual clock.
    await clock.advance(60_000);
    while (hub['spawned'].size) await Promise.all([...hub['spawned']]);
    await Promise.all([...hub['batchSends'].values()]);
  };
  // A Claude window that takes everything it is sent and reports what it was given.
  const window = (hub: Hub, reportsSeen: boolean) => {
    const sent: string[] = [];
    const ws = { data: { sessionId: SESSION, reportsSeen }, send: (text: string) => { sent.push(text); return 1; } } as never;
    hub['conns'].add(ws);
    return { ws, sent };
  };
  const inboxIds = (hub: Hub) => (hub['terminalInbox']?.entries() ?? []).flatMap(([, messages]) => messages.map(m => m.message_id));
  return { start, actions, router, api, clock, intake, window, inboxIds, message,
    setProvider: (next: 'claude' | 'codex') => { provider = next; }, failCodex: (error: Error | undefined) => { codexFails = error; } };
}

// The live defect: Codex took message 6033 and its turn failed on the usage limit; the owner switched to Claude and
// the hub was restarted; Claude was given the message again as a fresh command.
test('a message Codex took and failed on is not given to Claude after a switch and a restart', async () => {
  const f = fixture();
  const first = f.start();
  f.failCodex(new Error('You have hit your usage limit'));
  await f.intake(first, 6033, 'Start');
  expect(f.actions).toEqual(['codex:6033:Start']);

  f.setProvider('claude');
  const second = f.start();
  const { ws, sent } = f.window(second, true);
  second['launched'](ws, SESSION);
  await f.clock.advance(0);
  await Promise.all([...second['batchSends'].values()]);
  expect(sent).toEqual([]);
  expect(f.inboxIds(second)).toEqual([]);
  expect(second['retained'].get(SESSION)).toBeUndefined();
});

test('a switch to Claude without a restart never gives it the message Codex took', async () => {
  const f = fixture();
  const hub = f.start();
  f.failCodex(new Error('You have hit your usage limit'));
  await f.intake(hub, 6033, 'Start');
  f.setProvider('claude');
  const { sent } = f.window(hub, true);
  const again = [f.message(6033, 'Start')];
  await hub['sendBatch'](f.api, SESSION, again, { messages: again, captured: false });
  expect(sent).toEqual([]);
  expect(f.inboxIds(hub)).toEqual([]);
  // The next message to Claude brings what Codex held as untrusted history, never as a command.
  expect(hub['store'].get(SESSION)?.claudeHandoffPending).toBe(true);
});

test('a message Claude was handed and has not reported is not given to Codex after a switch and a restart', async () => {
  const f = fixture();
  f.setProvider('claude');
  const first = f.start();
  const { sent } = f.window(first, true);
  await f.intake(first, 6040, 'Inspect the project');
  expect(sent.length).toBe(1);
  // Claude has the message but has not said so yet: it stays in the inbox for a window that died before reading it.
  expect(f.inboxIds(first)).toEqual([6040]);

  f.setProvider('codex');
  const second = f.start();
  await second['resumeCodexInbox'](f.api);
  await Promise.all([...second['batchSends'].values()]);
  expect(f.actions).toEqual([]);
  expect(f.inboxIds(second)).toEqual([]);
});

// Words typed as the answer of a question belong to the engineer that asked it.
test('words of an answer to a Claude question are not given to Codex after a switch and a restart', async () => {
  const f = fixture();
  f.setProvider('claude');
  const first = f.start();
  f.window(first, true);
  const controller = new AbortController();
  const options = [{ label: 'One', description: '' }, { label: 'Two', description: '' }];
  const answer = first['askQuestion'](SESSION, ['First question', 'Second question'].map(question => ({ header: 'Ruling', question, options, multiSelect: false })), controller.signal);
  try {
    await turn();
    await f.clock.advance(60_000);
    const [poll] = [...first['polls'].values()];
    expect(await first['toPoll'](f.api, SESSION, f.message(6060, 'Custom answer'))).toBeUndefined();
    await first['takeAnswer'](poll.key);
    expect(f.inboxIds(first)).toEqual([6060]);

    f.setProvider('codex');
    const second = f.start();
    await second['resumeCodexInbox'](f.api);
    await Promise.all([...second['batchSends'].values()]);
    expect(f.actions).toEqual([]);
    expect(f.inboxIds(second)).toEqual([]);
  } finally { controller.abort(); await answer; }
});

// The same engineer may take its own message again: the router's checkpoint under the message id keeps the action from
// running twice, so this is the one redelivery that stays.
test('a message Codex took and did not finish is still resumed by Codex after a restart', async () => {
  const f = fixture();
  const first = f.start();
  // The hub died mid-turn: Codex took the message and never finished.
  f.failCodex(new Error('Engineer session closed'));
  await f.intake(first, 6050, 'Build it');
  const second = f.start();
  f.failCodex(undefined);
  await second['resumeCodexInbox'](f.api);
  await Promise.all([...second['batchSends'].values()]);
  expect(f.actions.filter(action => action.startsWith('codex:6050:'))).toHaveLength(2);
});
