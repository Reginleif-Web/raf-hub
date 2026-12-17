import { afterEach, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hub, type HubOptions } from '../src/hub/hub.ts';
import { CodexCleanupFailed, CodexCleanupRefused, EngineerRouter } from '../src/hub/engineer-router.ts';
import { rigAction } from '../src/hub/rig.ts';
import { en } from '../src/shared/i18n/en.ts';
import { memLogger, offlineApi, tempDir } from './helpers.ts';
import { manualClock } from './manual-clock.ts';
import { platformFor } from '../src/shared/platform.ts';
import { buttonPress } from './fake-telegram.ts';
import { CANCEL_REASON, questionButtons } from '../src/hub/questions.ts';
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
  let terminal: { active: boolean; output?: string } = { active: true, output: 'Native command output' };
  let compactOutcome: Record<string, unknown> | Error | undefined = { before: 90000, after: 20000 };
  let status: Record<string, unknown> = { threadId: 'native-thread', cwd: dir, model: 'codex-fixture', active: false, tokens: { used: 2000, window: 8000 } };
  const actions: string[] = []; let receivedImages: readonly string[] | undefined;
  // The `raf session <sub> <id> …` calls the hub made, as the words after `session`.
  const sessionCalls: string[][] = [];
  const router = {
    provider: () => provider,
    prepare: async () => { actions.push('prepare'); if (failPrepare) throw new Error('connection failed'); },
    run: async (_id: string, key: string, text: string, images?: readonly string[]) => { receivedImages = images; actions.push(`codex:${key}:${text}`); return 'Codex response'; },
    handoff: async () => 'Historical context, not a new instruction',
    busy: () => busy,
    stop: () => { actions.push('stop'); return actions.filter(action => action === 'stop').length === 1; },
    compact: async (_id: string, options: { cleanup?: boolean; prompt?: string; window?: string }) => {
      actions.push(`compact:${JSON.stringify(options)}`);
      if (compactOutcome instanceof Error) throw compactOutcome;
      return compactOutcome;
    },
    mode: async (_id: string, requested?: string) => {
      if (requested) actions.push(`mode:${requested}`);
      return requested ?? 'plan';
    },
    info: async () => status,
    terminal: () => terminal,
    interrupt: async () => { actions.push('interrupt'); },
    rename: async (_id: string, title: string) => { actions.push(`rename:${title}`); },
    close: () => { actions.push('close'); },
    disconnect: () => { actions.push('disconnect'); },
  };
  const api = offlineApi();
  const texts: string[] = [];
  api.sendMessage = async (_chat, _topic, text) => { texts.push(text); return { message_id: texts.length }; };
  // A command's start message is edited into its outcome: both are what the owner sees.
  api.editMessageText = async (_chat, _id, text) => { texts.push(text); return {}; };
  const options = {
    port: 0, sessionsFile, outboxFile: join(dir, 'outbox.json'), filesDir: join(dir, 'files'), inboxDir: join(dir, 'inbox'),
    api, config: () => ({ groupId: '-1001', allowFrom: ['1234'], turnEndChime: '' }), idleMs: 0, timers: clock, readyDelayMs: 0, platform: platformFor('linux'),
    log: memLogger(), onExit() {}, engineerRouter: router,
    findRig: () => '/bin/raf',
    runRig: async (invocation: { argv: string[] }) => {
      const words = invocation.argv;
      const at = words.indexOf('session');
      if (at >= 0) {
        sessionCalls.push(words.slice(at + 1));
        return { code: 0, stdout: JSON.stringify({ session: SESSION, pid: 4242, mode: null, account: null }), stderr: '' };
      }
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
    while (hub['spawned'].size) await Promise.all([...hub['spawned']]);
  };
  return { hub, actions, sessionCalls, command, api, texts, message, router, clock, dir, receivedImages: () => receivedImages, setBusy: (value: boolean) => { busy = value; }, setTerminal: (value: typeof terminal) => { terminal = value; }, setCompact: (value: typeof compactOutcome) => { compactOutcome = value; }, setStatus: (value: typeof status) => { status = value; }, fail: () => { failPrepare = true; }, provider: () => provider };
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


test('stop closes Codex once and reports when the session is already stopped', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  await f.command('/stop');
  expect(f.texts).toContain(en.sessionEnded);
  await f.command('/stop');
  expect(f.texts).toContain(en.sessionNotRunning);
  await f.command('/terminal');
  expect(f.texts.join('\n')).toContain('Native command output');
});

test('stopping an active Codex turn preserves its checkpoint and delivers the batches queued behind it', async () => {
  const f = fixture();
  writeFileSync(join(f.dir, 'chief-engineer.json'), JSON.stringify({ version: 1, provider: 'codex' }));
  const firstStarted = Promise.withResolvers<void>();
  const firstTurn = Promise.withResolvers<string>();
  const resumed: (string | undefined)[] = [];
  let turns = 0;
  const router = new EngineerRouter({
    rigDir: f.dir, sessions: f.hub['store'],
    createConversation: () => ({
      start: async ({ threadId }) => { resumed.push(threadId); return 'native-thread'; },
      turn: async () => {
        if (++turns > 1) return 'Reply to the second message';
        firstStarted.resolve();
        return firstTurn.promise;
      },
      interrupt: async () => {},
      close: () => firstTurn.reject(new Error('Transport closed')),
    }),
  });
  f.hub['engineers'] = router;
  try {
    const first = f.message('First request');
    const second = f.message('Second request');
    // Two quiet windows: the second batch waits in the queue behind the first turn.
    const batch = Promise.all([f.hub['queueBatch'](SESSION, f.api, [first]), f.hub['queueBatch'](SESSION, f.api, [second])]);
    await firstStarted.promise;
    await f.command('/stop');
    await batch;
    const checkpoints = Object.values(f.hub['store'].get(SESSION)?.codexCheckpoints ?? {});
    expect(checkpoints.map(checkpoint => [checkpoint.key, checkpoint.state])).toEqual([
      [String(first.message_id), 'pending'], [String(second.message_id), 'complete'],
    ]);
    expect(resumed).toEqual([undefined, 'native-thread']);
    expect(f.texts).toContain('Reply to the second message');
  } finally { router.close(); }
});

test('Codex compaction and cleanup receive Telegram arguments as native controls', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  await f.command('/compact Preserve migration notes');
  await f.command('/compact 80k');
  await f.command('/compact auto');
  await f.command('/cleanup Keep the recovery decision');
  expect(f.actions.filter(action => action.startsWith('compact:'))).toEqual([
    'compact:{"prompt":"Preserve migration notes"}', 'compact:{"window":"80000"}', 'compact:{"window":"auto"}',
    'compact:{"cleanup":true,"prompt":"Keep the recovery decision"}',
  ]);
});

test('Codex /mode and /info expose the selected thread and keep manual approvals disabled', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  await f.command('/mode plan');
  await f.command('/mode manual');
  await f.command('/info');
  expect(f.actions.filter(action => action.startsWith('mode:'))).toEqual(['mode:plan']);
  expect(f.texts.join('\n')).toContain('codex-fixture');
  expect(f.texts.join('\n')).toContain('native-thread');
  expect(f.texts.join('\n')).toContain('2k/8k');
});

const seen = (f: ReturnType<typeof fixture>) => f.texts.join('\n');

test('Codex /compact shows the context change the app-server reported, never just that the call succeeded', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  await f.command('/compact');
  expect(seen(f)).toContain('Compaction done: 90k → 20k tokens');
  f.setCompact({ before: 90000, after: 95000 });
  await f.command('/compact');
  expect(seen(f)).toContain('the context did not shrink: 90k → 95k tokens');
  f.setCompact({ before: 90000 });
  await f.command('/compact');
  f.setCompact(undefined);
  await f.command('/compact');
  expect(f.texts.filter(text => text.includes(en.engineerCodexCompactUnverified))).toHaveLength(2);
  expect(seen(f)).not.toContain('Codex context compacted');
});

test('Codex /compact with instructions says whether the compaction used them', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.setCompact({ before: 90000, after: 20000, remote: true });
  await f.command('/compact Keep the migration notes');
  expect(seen(f)).toContain(en.engineerCodexCompactIgnored);
  f.setCompact({ before: 90000, after: 20000, remote: false });
  await f.command('/compact Keep the migration notes');
  expect(seen(f)).toContain(en.engineerCodexCompactApplied);
  f.setCompact({ before: 90000, after: 20000 });
  await f.command('/compact Keep the migration notes');
  expect(seen(f)).toContain('did not report which one it used');
});

test('Codex /compact N reports the threshold, and the cap Codex puts on it when it is higher than allowed', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.setCompact({ window: { requested: 80000, effective: 80000 } });
  await f.command('/compact 80k');
  expect(seen(f)).toContain('Autocompact window: 80000');
  f.setCompact({ window: { requested: 1000000, effective: 232560 } });
  await f.command('/compact 1m');
  expect(seen(f)).toContain('Autocompact window set to 1000000, but Codex caps it at 90% of the context window: it compacts at 232560');
  f.setCompact({ window: { requested: null } });
  await f.command('/compact auto');
  expect(seen(f)).toContain('Autocompact window: auto');
});

test('Codex /cleanup says the sizes, where the backup lives and that the session was released', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.setCompact({ before: 90000, after: 20000, backup: 'C:\\raf\\codex-backups\\s\\thread.jsonl', released: true });
  await f.command('/cleanup');
  expect(seen(f)).toContain('Cleanup done: 90k → 20k tokens');
  expect(seen(f)).toContain('thread.jsonl');
  expect(seen(f)).toContain('The Codex process was released; the same thread resumes with the next message');
});

test('Codex /cleanup that compacted nothing useful or failed keeps the conversation and names the backup', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.setCompact(new CodexCleanupRefused(90000, 95000, 'C:\\raf\\backup-a.jsonl'));
  await f.command('/cleanup');
  expect(seen(f)).toContain('Cleanup refused: compaction did not shrink the context (90k → 95k tokens)');
  expect(seen(f)).toContain('The session was not released');
  expect(seen(f)).toContain('backup-a.jsonl');
  f.setCompact(new CodexCleanupFailed('Compaction quota exhausted', 'C:\\raf\\backup-b.jsonl'));
  await f.command('/cleanup');
  expect(seen(f)).toContain('Cleanup failed: Compaction quota exhausted');
  expect(seen(f)).toContain('backup-b.jsonl');
  f.setCompact(new Error('The Codex connection cannot compact its thread'));
  await f.command('/cleanup');
  expect(seen(f)).toContain('cannot compact its thread');
});

test('Codex /info names the limits like the Claude /info does and shows the context against the autocompact threshold', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.setStatus({ threadId: 'native-thread', cwd: f.dir, model: 'gpt-x', active: true, tokens: { used: 123000, window: 258400 }, autocompact: 200000,
    limits: [{ windowMinutes: 10080, usedPercent: 40, resetsAt: new Date(2 * 3600_000).toISOString() }, { windowMinutes: 300, usedPercent: 12, resetsAt: null }] });
  await f.command('/info');
  const text = seen(f);
  expect(text).toContain('Codex · working');
  expect(text.indexOf('5 hours: 12%')).toBeGreaterThan(-1);
  expect(text.indexOf('5 hours: 12%')).toBeLessThan(text.indexOf('Week: 40%'));
  expect(text).toContain('Week: 40% (resets in 2 h)');
  expect(text).toContain('123/200k');
});

test('Codex /info of a released thread dates its last known figures and says why limits are missing', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.setStatus({ threadId: 'native-thread', cwd: f.dir, model: 'gpt-x', active: false, tokens: { used: 20000, window: 258400 },
    lastKnown: { at: new Date(-600_000).toISOString() }, limitsError: 'not signed in with ChatGPT' });
  await f.command('/info');
  expect(seen(f)).toContain('Context (data 10 min old)');
  expect(seen(f)).toContain('20k/258k');
  expect(seen(f)).toContain('Codex limits: unavailable, not signed in with ChatGPT');
});

test('Codex /rename saves the name when the Telegram topic cannot be changed and says so', async () => {
  const f = fixture();
  f.api.editForumTopic = async () => { throw new Error('Bad Request: not enough rights'); };
  await f.command('/raf engineer codex');
  await f.command('/rename Planned changes');
  expect(f.actions).toContain('rename:Planned changes');
  expect(f.hub['store'].get(SESSION)?.title).toBe('Planned changes');
  expect(seen(f)).toContain('renamed to Planned changes and the name is saved, but the Telegram topic title was not changed: Bad Request: not enough rights');
});

test('Codex /mode offers only default and plan as working buttons', async () => {
  const f = fixture();
  const sent: { text: string; buttons: { text: string; data: string }[][] | undefined }[] = [];
  f.api.sendMessage = async (_chat, _topic, text, _silent, _entities, buttons) => { sent.push({ text, buttons }); return { message_id: sent.length }; };
  const answers: (string | undefined)[] = [];
  f.api.answerCallbackQuery = async (_id, text) => { answers.push(text); return true; };
  await f.command('/raf engineer codex');
  await f.command('/mode');
  const picker = sent.find(entry => entry.buttons)!;
  expect(picker.buttons!.flat().map(button => button.text)).toEqual(['default', '✅ plan']);
  const plan = picker.buttons!.flat()[1];
  await f.hub['processUpdate'](f.api, buttonPress({ chatId: '-1001', fromId: '1234', messageId: 1, data: plan.data }));
  while (f.hub['spawned'].size) await Promise.all([...f.hub['spawned']]);
  expect(f.actions).toContain('mode:plan');
  expect(f.sessionCalls).toEqual([]);
  // A button of a stranger changes nothing.
  await f.hub['processUpdate'](f.api, buttonPress({ chatId: '-1001', fromId: '999', messageId: 1, data: plan.data }));
  while (f.hub['spawned'].size) await Promise.all([...f.hub['spawned']]);
  expect(f.actions.filter(action => action === 'mode:plan')).toHaveLength(1);
});

test('Codex /stop and /run never reach the parked Claude session or raf', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  const claude: string[] = [];
  let closed = false;
  f.hub['conns'].add({ data: { sessionId: SESSION }, send: (text: string) => { claude.push(text); return 1; }, close: () => { closed = true; } } as never);
  await f.command('/stop');
  await f.command('/stop');
  await f.command('/run');
  expect(f.actions.filter(action => ['stop', 'prepare'].includes(action))).toEqual(['prepare', 'stop', 'stop', 'prepare']);
  expect(f.sessionCalls).toEqual([]);
  expect(claude).toEqual([]);
  expect(closed).toBe(false);
});

test('Codex /rename changes the native thread name and existing Telegram topic', async () => {
  const f = fixture();
  const topics: {id: number; name: string}[] = [];
  f.api.editForumTopic = async (_chat, id, name) => { topics.push({id, name}); return true; };
  await f.command('/raf engineer codex');
  await f.command('/rename Planned\n changes');
  expect(f.actions).toContain('rename:Planned changes');
  expect(topics).toEqual([{id:12,name:'project · Planned changes'}]);
  expect(f.hub['store'].get(SESSION)?.title).toBe('Planned changes');
});

test('regrouping retained Telegram messages never repeats a model action', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  // The real router and its checkpoints: the turn of a batch is one checkpoint, whatever messages come back for it.
  let executions = 0;
  const router = new EngineerRouter({
    rigDir: f.dir, sessions: f.hub['store'],
    createConversation: () => ({
      start: async () => 'native-thread',
      turn: async (text: string) => { executions += text.split('Inspect').length - 1; return 'Persisted answer'; },
      interrupt: async () => {},
      close: () => {},
    }),
  });
  f.hub['engineers'] = router;
  writeFileSync(join(f.dir, 'chief-engineer.json'), JSON.stringify({ version: 1, provider: 'codex' }));
  try {
    const first = f.message('Inspect this file');
    const second = f.message('Inspect that file');
    const messages = [first, second];
    await f.hub['sendBatch'](f.api, SESSION, messages, { messages, captured: false });
    expect(executions).toBe(2);
    // Only part of the acknowledged batch comes back, alone and again together with a newer message.
    await f.hub['sendBatch'](f.api, SESSION, [second], { messages: [second], captured: false });
    const third = f.message('Inspect the third file');
    await f.hub['sendBatch'](f.api, SESSION, [second, third], { messages: [second, third], captured: false });
    expect(executions).toBe(3);
  } finally { router.close(); }
});

test('Codex delivery after restart does not need or launch a Claude socket', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  await f.hub['deliver'](f.api, SESSION, f.message('Inspect after reconnect'));
  await f.clock.advance(1000);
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
    // The message waits for the quiet window of its batch, and then its turn runs while the intake stays free.
    await f.clock.advance(1000);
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

test('photo in a Telegram topic becomes a Codex image input', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  const path = join(f.dir, 'inbox', 'photo.jpg');
  f.api.downloadFile = async () => path;
  const {text: _text, ...envelope} = f.message('');
  const messages = [{...envelope,caption:'Inspect the photo',photo:[{file_id:'photo',file_unique_id:'unique',width:100,height:100}]}];
  await f.hub['sendBatch'](f.api,SESSION,messages,{messages,captured:false});
  expect(f.receivedImages()).toEqual([path]);
  expect(f.actions).toContain('codex:51:Inspect the photo');
});

test('Codex attaches photos to its own Telegram topic, but never the hub\'s state or a secret file', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  // The project is a folder of its own; the fixture's folder is the hub's state.
  const project = tempDir();
  f.hub['store'].patch(SESSION, { cwd: project });
  const photo = join(project, 'preview.png');
  writeFileSync(photo, 'image fixture');
  writeFileSync(join(project, '.env'), 'TOKEN=1');
  writeFileSync(join(f.dir, 'outbox.json'), '[]');
  const delivered: Array<{topic:number | undefined,name:string,kind:string,caption:string}> = [];
  f.api.sendFiles = async (_chat, topic, files, caption) => {
    delivered.push({topic,name:files[0]!.name,kind:files[0]!.kind,caption});
  };
  const call = (path: string, token = 'fixture-token') => f.hub['codexFilesRequest'](new Request('http://127.0.0.1/engineer/files', {
    method:'POST',
    headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',Authorization:'Bearer '+token},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'tg_send_file',arguments:{paths:[path],caption:'Preview'}}}),
  }));
  f.hub['codexFileClients'].set('fixture-token',SESSION);
  expect((await call(photo,'other-token')).status).toBe(401);
  expect((await (await call(photo)).json()).result.isError).toBe(true);
  f.hub['codexImages'].set(SESSION,new Set());
  expect((await (await call(join(project,'missing.txt'))).json()).result.isError).toBe(true);
  expect((await (await call(join(project,'.env'))).json()).result.isError).toBe(true);
  expect((await (await call(join(f.dir,'outbox.json'))).json()).result.isError).toBe(true);
  expect((await (await call(photo)).json()).result.isError).toBeUndefined();
  await turn();
  expect(delivered).toEqual([{topic:12,name:'preview.png',kind:'photo',caption:'Preview'}]);
  writeFileSync(join(project, '.env'), 'TOKEN=1');
  writeFileSync(join(f.dir, 'outbox.json'), '[]');
});
test('Codex MCP opens a Telegram poll and receives multiple checked answers', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.hub['codexFileClients'].set('poll-token',SESSION);
  const request = () => f.hub['codexFilesRequest'](new Request('http://127.0.0.1/engineer/files',{
    method:'POST',
    headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',Authorization:'Bearer poll-token'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'tg_ask_user',arguments:{
      questions:[{header:'Plan',question:'Which tasks?',multiSelect:true,options:[{label:'First',description:''},{label:'Second',description:''}]}],
    }}}),
  }));
  expect((await (await request()).json()).result.isError).toBe(true);
  let release!: () => void;
  f.router.run = async () => { await new Promise<void>(resolve => { release = resolve; }); return 'Finished'; };
  const messages = [f.message('Ask a question')];
  const delivery = f.hub['sendBatch'](f.api,SESSION,messages,{messages,captured:false});
  await turn();
  const result = request();
  try {
    await turn();
    const [poll] = [...f.hub['polls'].values()];
    expect(poll).toBeDefined();
    for (const [button] of questionButtons(en,poll).slice(0,3)) {
      await f.hub['processUpdate'](f.api,buttonPress({chatId:'-1001',fromId:'1234',messageId:poll.messageIds[0] ?? 1,data:button.data}));
    }
    const answer = JSON.parse((await (await result).json()).result.content[0].text);
    expect(answer).toEqual({decision:'allow',answers:{'Which tasks?':'First, Second'}});
  } finally { release(); await delivery; await result; }
});

test('a typed answer survives a disconnected Codex poll that has more questions', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.hub['codexFileClients'].set('poll-token',SESSION);
  const connected = new AbortController();
  const options = [{label:'One',description:''},{label:'Two',description:''}];
  let release!: () => void;
  f.router.run = async () => { await new Promise<void>(resolve => { release = resolve; }); return 'Finished'; };
  const messages = [f.message('Ask two questions')];
  const delivery = f.hub['sendBatch'](f.api,SESSION,messages,{messages,captured:false});
  await turn();
  const result = f.hub['codexFilesRequest'](new Request('http://127.0.0.1/engineer/files',{
    method:'POST', signal:connected.signal,
    headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',Authorization:'Bearer poll-token'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'tg_ask_user',arguments:{
      questions:['First question', 'Second question'].map(question => ({header:'Ruling',question,options})),
    }}}),
  }));
  try {
    await turn();
    const [poll] = [...f.hub['polls'].values()];
    expect(await f.hub['toPoll'](f.api,SESSION,f.message('Custom answer'))).toBeUndefined();
    await f.hub['takeAnswer'](poll.key);
    connected.abort();
    await result;
    await turn();
    expect(f.hub['polls'].size).toBe(0);
    expect(f.hub['store'].get(SESSION)?.codexPollAnswers).toMatchObject({
      [poll.key]: {turnKey:String(messages[0].message_id),complete:false,answers:{'First question':'Custom answer'}},
    });
  } finally { connected.abort(); release(); await delivery; await result.catch(() => {}); }
});

test('a topic shell command does not block Telegram intake while Codex waits on the owner', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  let release!: () => void;
  f.router.run = async () => { await new Promise<void>(resolve => { release = resolve; }); return 'Finished'; };
  await f.hub['deliver'](f.api,SESSION,f.message('Ask first'));
  await f.clock.advance(1000);
  let done = false;
  const shell = f.hub['processUpdate'](f.api, { update_id:1, message:f.message('/bash git status') }).then(() => { done = true; });
  try {
    await turn();
    expect(done).toBe(true);
  } finally { release(); await shell; await Promise.all([...f.hub['batchSends'].values()]); }
});

test('a parked Claude hook cannot open a poll in a topic selected for Codex', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  const result = await f.hub['handleHttp'](new Request('http://127.0.0.1/question',{
    method:'POST',
    body:JSON.stringify({session_id:SESSION,tool_use_id:'parked-claude',tool_input:{
      questions:[{header:'Test',question:'May I?',options:[{label:'No',description:''}]}],
    }}),
  }), {timeout(){}} as never);
  expect(f.hub['polls'].size).toBe(0);
  expect(await result?.json()).toMatchObject({decision:'deny'});
});

test('a saved reflection verdict resumes once and follows its original answer', async () => {
  const f = fixture();
  await f.command('/raf engineer codex');
  f.hub['opts'].rigDir = f.dir;
  f.hub['store'].patch(SESSION, { codexReview: {
    ownerKey:'51',threadId:'thread',turnId:'turn',ownerText:'Request',answer:'Original answer',
    history:[],items:[],feedback:'Clarify the result',
  } });
  const invoked: string[] = [];
  Object.assign(f.router, { reflect: async (_id:string,key:string,thread:string,feedback:string) => {
    invoked.push([key,thread,feedback].join('|'));
    return 'Follow-up answer';
  } });
  await f.hub['resumeCodexReviews']();
  await f.hub['resumeCodexReviews']();
  await turn();
  expect(invoked).toEqual(['51|thread|Clarify the result']);
  expect(f.texts.filter(text => text.endsWith('answer'))).toEqual(['Original answer','Follow-up answer']);
  expect(f.hub['store'].get(SESSION)?.codexReview).toBeUndefined();
});

// A topic made while Codex was the chief engineer has a Codex thread and no Claude conversation. `raf session run`
// resumes an existing conversation only (session-unknown otherwise), so the hub asks raf to start a new one under the
// same id, in the record's folder.
test('Claude selected, topic made under Codex: the hub starts a new Claude session with the same id in its cwd', async () => {
  const f = fixture();
  f.hub['store'].patch(SESSION, { codexThreadId: 'native-thread', codexHistory: [{ role: 'user', text: 'Earlier request' }, { role: 'assistant', text: 'Earlier answer' }] });
  await f.command('Continue the project');
  expect(f.sessionCalls).toEqual([['start', SESSION, '--cwd', f.dir]]);
  // Codex history reaches the new Claude session as untrusted context with the first message it connects to.
  expect(f.hub['store'].get(SESSION)?.claudeHandoffPending).toBe(true);
});

test('a topic with a Claude transcript is resumed, never started again under its id', async () => {
  const f = fixture();
  const transcript = join(f.dir, `${SESSION}.jsonl`);
  writeFileSync(transcript, '');
  f.hub['store'].patch(SESSION, { codexThreadId: 'native-thread', transcript });
  await f.command('Continue the project');
  expect(f.sessionCalls).toEqual([['run', SESSION]]);
});

test('a topic that never had Codex is resumed as before', async () => {
  const f = fixture();
  await f.command('Continue the project');
  expect(f.sessionCalls).toEqual([['run', SESSION]]);
});

// The Codex /terminal: the Claude relay and its buttons over the conversation the hub already owns. The screen is
// built from the hub's own view (command output, the open question), and a key acts only on that question.
async function codexTerminal() {
  const f = fixture();
  await f.command('/raf engineer codex');
  const screens: { text: string; buttons: { text: string; data: string }[][] }[] = [];
  const relay = f.hub['codexTerminals']!;
  const show = relay['options'].show;
  relay['options'].show = (sid, text, entities, buttons, generation) => { screens.push({ text, buttons }); show(sid, text, entities, buttons, generation); };
  const outcomes: (string | undefined)[] = [];
  f.api.answerCallbackQuery = async (_id, text) => { outcomes.push(text); return true; };
  const settle = async () => { await turn(); while (f.hub['spawned'].size) await Promise.all([...f.hub['spawned']]); };
  const press = async (label: string, from = screens.length - 1) => {
    const button = screens[from].buttons.flat().find(b => b.text === label);
    if (!button) throw new Error(`no ${label} button on the screen`);
    await f.hub['processUpdate'](f.api, buttonPress({ chatId: '-1001', fromId: '1234', messageId: 1, data: button.data }));
    await settle();
  };
  const ask = (questions = ['Choose a plan']) => {
    const controller = new AbortController();
    const decision = f.hub['askQuestion'](SESSION, questions.map(question => ({ header: 'Plan', question, multiSelect: false,
      options: [{ label: 'First', description: 'First plan' }, { label: 'Second', description: 'Second plan' }] })), controller.signal);
    return { decision, controller };
  };
  return { f, screens, outcomes, press, settle, ask, last: () => screens[screens.length - 1] };
}

test('Codex /terminal shows the open question with the Claude terminal buttons', async () => {
  const t = await codexTerminal();
  const { decision, controller } = t.ask();
  try {
    await t.settle();
    await t.f.command('/terminal');
    await t.settle();
    const text = t.last().text;
    expect(text).toContain('Native command output');
    expect(text).toContain('Codex waits for your answer');
    expect(text).toContain('› 1. First');
    expect(text).toContain('  2. Second');
    expect(t.last().buttons.flat().map(b => b.text)).toEqual(['↑', '↓', '←', '→', 'Enter', 'Esc', 'Tab', '⌫', 'Ctrl+C', '↻', 'Text']);
    expect(t.f.texts.join('\n')).toContain('Codex waits for your answer');
  } finally { controller.abort(); await decision; }
});

test('Codex /terminal: Down then Enter answers the highlighted option and the screen moves on', async () => {
  const t = await codexTerminal();
  const { decision, controller } = t.ask();
  try {
    await t.settle();
    await t.f.command('/terminal');
    await t.press('↓');
    expect(t.last().text).toContain('› 2. Second');
    await t.press('Enter');
    expect(await decision).toEqual({ decision: 'allow', answers: { 'Choose a plan': 'Second' } });
    expect(t.last().text).toContain('Codex waits for no answer');
    expect(t.f.hub['polls'].size).toBe(0);
  } finally { controller.abort(); await decision; }
});

test('Codex /terminal: Esc cancels the question like the poll button and Ctrl+C interrupts the turn', async () => {
  const t = await codexTerminal();
  const { decision, controller } = t.ask();
  try {
    await t.settle();
    await t.f.command('/terminal');
    await t.press('Esc');
    expect(await decision).toEqual({ decision: 'deny', reason: CANCEL_REASON });
    await t.press('Ctrl+C');
    expect(t.f.actions.filter(action => action === 'interrupt')).toEqual(['interrupt']);
  } finally { controller.abort(); await decision; }
});

test('Codex /terminal: Text then /terminal text answers the open question with the typed words', async () => {
  const t = await codexTerminal();
  const { decision, controller } = t.ask();
  try {
    await t.settle();
    await t.f.command('/terminal');
    await t.press('Text');
    await t.f.command('/terminal text My own plan');
    expect(await decision).toEqual({ decision: 'allow', answers: { 'Choose a plan': 'My own plan' } });
    await t.f.command('/terminal text Again');
    expect(t.f.texts.join('\n')).toContain('Press Text on the displayed screen first');
  } finally { controller.abort(); await decision; }
});

test('Codex /terminal: a key of a screen whose question is gone acts on nothing', async () => {
  const t = await codexTerminal();
  const first = t.ask(['First question']);
  try {
    await t.settle();
    await t.f.command('/terminal');
    const old = t.screens.length - 1;
    const [poll] = [...t.f.hub['polls'].values()];
    await t.f.hub['processUpdate'](t.f.api, buttonPress({ chatId: '-1001', fromId: '1234', messageId: poll.messageIds[0] ?? 1, data: questionButtons(en, poll)[1][0].data }));
    expect(await first.decision).toEqual({ decision: 'allow', answers: { 'First question': 'Second' } });
    const second = t.ask(['Second question']);
    try {
      await t.settle();
      await t.press('Enter', old);
      expect(t.outcomes.at(-1)).toBe('Screen changed; use /terminal');
      expect(t.f.hub['polls'].size).toBe(1);
      expect(t.f.hub['store'].get(SESSION)?.codexPollAnswers ?? {}).toEqual({});
    } finally { second.controller.abort(); await second.decision; }
  } finally { first.controller.abort(); await first.decision; }
});

test('Codex /terminal: with no question the keys send nothing and a Claude screen button never reaches Codex', async () => {
  const t = await codexTerminal();
  await t.f.command('/terminal');
  await t.press('Enter');
  expect(t.outcomes.at(-1)).toBe('Codex is not waiting for an answer; write to the topic to send it a message');
  await t.press('Ctrl+C');
  expect(t.f.actions.filter(action => action === 'interrupt')).toEqual(['interrupt']);
  t.f.setTerminal({ active: false, output: '' });
  await t.f.command('/terminal');
  await t.press('Ctrl+C');
  expect(t.outcomes.at(-1)).toBe('Codex is idle; nothing to interrupt');
  expect(t.f.actions.filter(action => action === 'interrupt')).toEqual(['interrupt']);
  await t.f.hub['processUpdate'](t.f.api, buttonPress({ chatId: '-1001', fromId: '1234', messageId: 1, data: 't:abcdefabcdef:enter' }));
  expect(t.outcomes.at(-1)).toBe(en.engineerPreviousTerminal);
  await t.f.hub['processUpdate'](t.f.api, buttonPress({ chatId: '-1001', fromId: '999', messageId: 1, data: t.last().buttons.flat()[4].data }));
  expect(t.outcomes.length).toBe(5);
  expect(t.f.actions.filter(action => action === 'interrupt')).toEqual(['interrupt']);
});

test('Codex /terminal of a session with no connection says Codex is not running and offers no keys', async () => {
  const t = await codexTerminal();
  t.f.setTerminal({ active: false });
  await t.f.command('/terminal');
  expect(t.last().text).toContain('Codex is not running');
  expect(t.last().buttons).toEqual([]);
});

test('Codex /run with an account number starts nothing, names the account and touches no other session', async () => {
  const f = fixture();
  f.hub['opts'].accountsAvailable = () => true;
  await f.command('/raf engineer codex');
  const before = f.actions.length;
  await f.command('/run 2');
  expect(f.actions.length).toBe(before);
  expect(f.sessionCalls).toEqual([]);
  expect(f.hub['launches'].size).toBe(0);
  expect(f.texts.join('\n')).toContain(en.engineerCodexAccount({ account: '2' }));
  expect(f.texts.join('\n')).toContain('account 2');
  await f.command('/run');
  expect(f.actions.slice(before)).toEqual(['prepare']);
});

test('Codex /run with an account number on a machine without cswap says there are no accounts', async () => {
  const f = fixture();
  f.hub['opts'].accountsAvailable = () => false;
  await f.command('/raf engineer codex');
  await f.command('/run 2');
  expect(f.texts).toContain(en.noAccounts);
  expect(f.sessionCalls).toEqual([]);
});
