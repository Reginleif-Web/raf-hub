import { afterEach, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hub, type HubOptions } from '../src/hub/hub.ts';
import { rigAction } from '../src/hub/rig.ts';
import { en } from '../src/shared/i18n/en.ts';
import { memLogger, offlineApi, tempDir } from './helpers.ts';
import { manualClock } from './manual-clock.ts';
import { platformFor } from '../src/shared/platform.ts';
import { buttonPress } from './fake-telegram.ts';
import { questionButtons } from '../src/hub/questions.ts';
import { turn } from './manual-clock.ts';

const SESSION = '11111111-1111-4111-8111-111111111111';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

test('raf engineer exposes status and both provider choices', () => {
  expect(rigAction({ name: 'rig', args: 'engineer' }, en)).toEqual({ ok: true, value: { kind: 'engineer' } });
  for (const provider of ['claude', 'codex'] as const) expect(rigAction({ name: 'rig', args: `engineer ${provider}` }, en))
    .toEqual({ ok: true, value: { kind: 'engineer', provider } });
  expect(rigAction({ name: 'rig', args: 'engineer other' }, en).ok).toBe(false);
});

function fixture() {
  const dir = tempDir();
  const clock = manualClock();
  const sessionsFile = join(dir, 'sessions.json');
  writeFileSync(sessionsFile, JSON.stringify({ [SESSION]: { topicId: 12, title: 'project', project: 'project', enabled: true, cwd: dir } }));
  let provider = 'claude';
  let failPrepare = false;
  let busy = false;
  const actions: string[] = [];
  const router = {
    provider: () => provider,
    prepare: async () => { actions.push('prepare'); if (failPrepare) throw new Error('connection failed'); },
    run: async (_id: string, key: string, text: string) => { actions.push(`codex:${key}:${text}`); return 'Codex response'; },
    handoff: async () => 'Historical context, not a new instruction',
    busy: () => busy,
    interrupt: async () => { actions.push('interrupt'); },
    close: () => { actions.push('close'); },
    disconnect: () => { actions.push('disconnect'); },
  };
  const api = offlineApi();
  const texts: string[] = [];
  api.sendMessage = async (_chat, _topic, text) => { texts.push(text); return { message_id: texts.length }; };
  const options = {
    port: 0, sessionsFile, outboxFile: join(dir, 'outbox.json'), filesDir: join(dir, 'files'), inboxDir: join(dir, 'inbox'),
    api, config: () => ({ groupId: '-1001', allowFrom: ['1234'], turnEndChime: '' }), idleMs: 0, timers: clock, readyDelayMs: 0, platform: platformFor('linux'),
    log: memLogger(), onExit() {}, engineerRouter: router,
    findRig: () => '/bin/raf',
    runRig: async (invocation: { argv: string[] }) => {
      const words = invocation.argv;
      const index = words.indexOf('engineer');
      const next = words[index + 1];
      if (index >= 0 && (next === 'codex' || next === 'claude')) { provider = next; actions.push(`select:${next}`); }
      return { code: 0, stdout: JSON.stringify({ version: 1, provider }), stderr: '' };
    },
  } as unknown as HubOptions;
  const hub = new Hub(options);
  hub['running'] = true;
  cleanups.push(() => { router.close(); hub['running'] = false; clock.dispose(); rmSync(dir, { recursive: true, force: true }); });
  let nextMessage = 50;
  const message = (text: string, from = 1234) => ({ message_id: nextMessage++, date: 1, chat: { id: -1001, type: 'supergroup' as const }, from: { id: from, is_bot: false, first_name: 'owner' }, message_thread_id: 12, is_topic_message: true as const, text });
  const command = async (text: string, from?: number) => {
    await hub['processUpdate'](api, { update_id: 1, message: message(text, from) });
    while (hub['machineTasks'].size) await Promise.all([...hub['machineTasks']]);
  };
  return { hub, actions, command, api, texts, message, router, clock, setBusy: (value: boolean) => { busy = value; }, fail: () => { failPrepare = true; }, provider: () => provider };
}

test('owner switches after target is ready; foreign commands never select an engineer', async () => {
  const f = fixture();
  await f.command('/raf engineer codex', 5678);
  expect(f.actions).toEqual([]);
  await f.command('/raf engineer codex');
  expect(f.actions.slice(0, 2)).toEqual(['prepare', 'select:codex']);
  expect(f.provider()).toBe('codex');
});

test('a failed connection or a busy run leaves selection unchanged', async () => {
  const f = fixture();
  f.fail();
  await f.command('/raf engineer codex');
  expect(f.provider()).toBe('claude');
  expect(f.texts.some(text => text.includes('connection failed'))).toBe(true);
  f.setBusy(true);
  await f.command('/raf engineer codex');
  expect(f.provider()).toBe('claude');
});

test('selected Codex receives one batch instead of the Claude connection', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  const claude: string[] = [];
  f.hub['conns'].add({ data: { sessionId: SESSION }, send: (text: string) => { claude.push(text); return 1; } } as never);
  const messages = [f.message('Please inspect the project')];
  await f.hub['sendBatch'](f.api, SESSION, messages, { messages, captured: false });
  expect(f.actions.filter(action => action.startsWith('codex:')).length).toBe(1);
  expect(claude).toEqual([]);
  expect(f.hub.isConnected(SESSION)).toBe(true);
});

test('switch back keeps the topic and gives Claude historical context', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  const claude: string[] = [];
  f.hub['conns'].add({ data: { sessionId: SESSION }, send: (text: string) => { claude.push(text); return 1; } } as never);
  await f.command('/raf engineer claude');
  expect(f.provider()).toBe('claude');
  expect(f.hub['store'].get(SESSION)?.topicId).toBe(12);
  f.hub['store'].patch(SESSION, { claudeHandoffPending: true });
  const messages = [f.message('Continue the project')];
  await f.hub['sendBatch'](f.api, SESSION, messages, { messages, captured: false });
  expect(claude.some(text => text.includes('Historical context'))).toBe(true);
});

test('message arriving during preparation waits and goes only to the new engineer', async () => {
  const f = fixture();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  f.router.prepare = async () => { f.actions.push('prepare'); await ready; };
  const switching = f.command('/raf engineer codex');
  await turn();
  const claude: string[] = [];
  f.hub['conns'].add({ data: { sessionId: SESSION }, send: (text: string) => { claude.push(text); return 1; } } as never);
  const messages = [f.message('Inspect the project after the switch')];
  const delivering = f.hub['sendBatch'](f.api, SESSION, messages, { messages, captured: false });
  await turn();
  expect(claude).toEqual([]);
  expect(f.actions).toEqual(['prepare']);
  release();
  await Promise.all([switching, delivering]);
  expect(claude).toEqual([]);
  expect(f.actions.filter(action => action.startsWith('codex:')).length).toBe(1);
});

test('Codex approvals accept only an authorized owner and expire on cancellation', async () => {
  const f = fixture();
  const controller = new AbortController();
  let answer: string | undefined;
  const result = f.hub['codexApproval'](SESSION, { requestId: 7, method: 'item/commandExecution/requestApproval', threadId: 'thread', turnId: 'turn', params: { command: 'inspect files' }, signal: controller.signal }).then(value => { answer = value; });
  const key = [...f.hub['permissions'].keys()][0];
  await f.hub['processUpdate'](f.api, buttonPress({ chatId: '-1001', fromId: '5678', messageId: 1, data: `p:${key}:allow` }));
  expect(answer).toBeUndefined();
  await f.hub['processUpdate'](f.api, buttonPress({ chatId: '-1001', fromId: '1234', messageId: 1, data: `p:${key}:allow` }));
  await result;
  expect(answer).toBe('allow');
  const canceled = new AbortController();
  const second = f.hub['codexApproval'](SESSION, { requestId: 8, method: 'item/fileChange/requestApproval', threadId: 'thread', turnId: 'next', params: {}, signal: canceled.signal });
  const staleKey = [...f.hub['permissions'].keys()][0];
  canceled.abort();
  expect(await second).toBe('deny');
  expect(f.hub['permissions'].has(staleKey)).toBe(false);
});

test('stop targets Codex and unsupported controls never act on the old Claude window', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  await f.command('/stop');
  expect(f.actions).toContain('interrupt');
  await f.command('/terminal');
  expect(f.texts.some(text => text.includes('not available for the Codex'))).toBe(true);
});

test('regrouping retained Telegram messages never repeats a model action', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  const completed = new Set<string>();
  let executions = 0;
  f.router.run = async (_id: string, key: string, _text: string) => {
    if (!completed.has(key)) { completed.add(key); executions += _text.split('Inspect').length - 1; }
    return 'Persisted answer';
  };
  const first = f.message('Inspect this file');
  const second = f.message('Inspect that file');
  const messages = [first, second];
  await f.hub['sendBatch'](f.api, SESSION, messages, { messages, captured: false });
  await f.hub['sendBatch'](f.api, SESSION, [second], { messages: [second], captured: false });
  expect(executions).toBe(2);
});

test('Codex delivery after restart does not need or launch a Claude socket', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  await f.hub['deliver'](f.api, SESSION, f.message('Inspect after reconnect'));
  await Promise.all([...f.hub['batchSends'].values()]);
  expect(f.actions.filter(action => action.startsWith('codex:')).length).toBe(1);
  expect(f.hub['launches'].size).toBe(0);
});

test('Telegram intake remains free while Codex waits so owner approvals can arrive', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  let release!: () => void;
  const model = new Promise<void>(resolve => { release = resolve; });
  f.router.run = async () => { await model; return 'Finished after approval'; };
  let intakeFinished = false;
  const intake = f.hub['deliver'](f.api, SESSION, f.message('Wait for a permission decision')).then(() => { intakeFinished = true; });
  try {
    await turn();
    expect(intakeFinished).toBe(true);
    expect(f.hub['batchSends'].size).toBe(1);
  } finally { release(); await intake; await Promise.all([...f.hub['batchSends'].values()]); }
});

test('Codex question remains answerable when the parked Claude socket disconnects', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  const old = { data: { sessionId: SESSION }, send: () => 1 } as never;
  f.hub['conns'].add(old);
  const controller = new AbortController();
  const answer = f.hub['askQuestion'](SESSION, [{ header: 'Plan', question: 'Choose a plan', multiSelect: false,
    options: [{ label: 'First', description: 'First plan' }, { label: 'Second', description: 'Second plan' }] }], controller.signal);
  try {
    await turn();
    const poll = [...f.hub['polls'].values()][0];
    f.hub['onClose'](old);
    expect(poll.done).toBe(false);
    const data = questionButtons(en, poll)[0][0].data;
    await f.hub['processUpdate'](f.api, buttonPress({ chatId: '-1001', fromId: '1234', messageId: poll.messageIds[0] ?? 1, data }));
    expect(await answer).toEqual({ decision: 'allow', answers: { 'Choose a plan': 'First' } });
  } finally { controller.abort(); await answer; }
});

test('retained owner messages follow Codex even when an old Claude hello releases them', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.hub['releaseHeld'](SESSION, [{ message: f.message('Inspect a retained message') }]);
  await f.clock.advance(0);
  await Promise.all([...f.hub['batchSends'].values()]);
  expect(f.actions.filter(action => action.startsWith('codex:')).length).toBe(1);
  expect(f.hub['launches'].size).toBe(0);
});
