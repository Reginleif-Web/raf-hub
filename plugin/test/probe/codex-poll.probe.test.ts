import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hub } from '../../src/hub/hub.ts';
import { SessionStore } from '../../src/hub/sessions.ts';
import { TelegramApi } from '../../src/hub/telegram.ts';
import { CANCEL_REASON } from '../../src/hub/questions.ts';
import { en } from '../../src/shared/i18n/en.ts';
import { platformFor } from '../../src/shared/platform.ts';
import { noAttemptTimeouts } from '../api-timers.ts';
import { buttonPress, FakeTelegram, topicMsg } from '../fake-telegram.ts';
import { memLogger, NO_PACE, tempDir, waitFor } from '../helpers.ts';
import { callOutputs, startStub, stubHome, toolsOf, type ScriptStep, type Stub } from './codex-stub.ts';

// Probe category: the Telegram POLL of a Codex chief engineer, through the REAL installed app-server (a stub model, a
// throw-away CODEX_HOME) and a REAL Hub (its MCP endpoint /engineer/files, its poll handler, its outbox), with the
// in-process fake Telegram. Opt-in: RAF_HUB_CODEX_PROBE=1 bun test test/probe
// Facts below were read from Codex 0.172.0; a different Codex may change them, which is what this probe is for.
//
// What the model sees (probed on 0.172.0): the hub's MCP tool is offered as a function whose name ends with tg_ask_user,
// in the namespace of the MCP server; the native request_user_input function is offered in every mode, but its own
// description says it is only available in Plan mode, and a call of it in Plan mode reaches the client as the
// item/tool/requestUserInput server request that the hub answers with the same poll handler.
const enabled = process.env.RAF_HUB_CODEX_PROBE === '1';
const probe = (name: string, run: () => Promise<void>, ms = 60_000) => (enabled ? test(name, run, ms) : test.skip(name, run));

const GROUP = '-1001';
const ME = '123456789';
const THREAD = 12;
const SESSION = '11111111-1111-4111-8111-111111111111';
const WAIT_MS = 20_000;

let stub: Stub;
let fake: FakeTelegram;
let hub: Hub;
let dir: string;
let sessionsFile: string;
let previousHome: string | undefined;
let home: string;
let log: ReturnType<typeof memLogger>;
// The owner's own Codex config runs with sandbox_mode "danger-full-access", and with it the app-server approves the hub's
// MCP tools by itself under the hub's approvalPolicy "never". The poll probes use that home, so that each tests its own
// matter; the probe of a home with the default sandbox (below) shows what the hub must not leave to the host's config.
const OWNER_LIKE = ['sandbox_mode = "danger-full-access"'];

beforeEach(async () => {
  stub = startStub();
  log = memLogger();
  fake = new FakeTelegram();
  dir = tempDir('codex-poll-probe-');
  home = join(dir, 'home');
  const cwd = join(dir, 'work');
  const rigDir = join(dir, 'rig');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(rigDir, { recursive: true });
  stubHome(home, stub.url, OWNER_LIKE);
  writeFileSync(join(rigDir, 'chief-engineer.json'), JSON.stringify({ version: 1, provider: 'codex' }));
  sessionsFile = join(dir, 'sessions.json');
  writeFileSync(sessionsFile, JSON.stringify({ [SESSION]: { topicId: THREAD, title: 'project', project: 'project', enabled: true, cwd } }));
  previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home; // the app-server the hub spawns inherits it: the owner's real Codex home is never read
  hub = new Hub({
    platform: platformFor('win32'), port: 0, rigDir, hubCommit: () => 'probe-commit', repository: dir,
    // The probe never reaches the owner's rig: no executable is found and no command runs.
    findRig: () => undefined, runRig: async () => ({ code: 1, stdout: '', stderr: 'no rig in this probe' }),
    sessionsFile, outboxFile: join(dir, 'outbox.json'), filesDir: join(dir, 'files'), inboxDir: join(dir, 'inbox'), spoolDir: join(dir, 'spool'),
    api: new TelegramApi({ token: fake.token, base: fake.url, baseDelayMs: 1, maxAttempts: 2, networkRetryMs: 5, deadlineMs: 2000, groupPace: NO_PACE, timers: noAttemptTimeouts }),
    config: () => ({ groupId: GROUP, allowFrom: [ME], turnEndChime: '' }),
    idleMs: 60_000, pollTimeoutSec: 1, pollRetryBaseMs: 10, sendRetryBaseMs: 10, sendRetryMaxMs: 50, batchQuietMs: 5, readyDelayMs: 0,
    log, onExit() {},
  });
  if (!hub.start()) throw new Error('hub did not start');
});

afterEach(async () => {
  await hub?.stop();
  fake?.stop();
  stub?.stop();
  if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* a detached child can still hold a file on Windows; the run's cleanup retries */ }
});

// --- the owner's side of the topic ------------------------------------------------------------------------------

const owner = (text: string) => fake.pushUpdate(topicMsg({ chatId: GROUP, threadId: THREAD, fromId: ME, text }));
type Sent = { text: string; buttons?: { text: string; callback_data: string }[][] };
const sentSince = (from = 0): Sent[] => fake.calls.slice(from).filter(c => c.method === 'sendMessage')
  .map(c => ({ text: String(c.params.text), buttons: (c.params.reply_markup as any)?.inline_keyboard }));
const isPoll = (m: Sent) => m.buttons?.flat().some(b => b.callback_data.startsWith('q:')) === true;
const buttonOf = (m: Sent, label: RegExp) => m.buttons!.flat().find(b => label.test(b.text))!.callback_data;
const lastRequest = () => stub.bodies.at(-1);
/** What the hub's tg_ask_user answered the model with, under a call id, as the model's last request carries it. */
const toolResult = (callId: string) => JSON.parse(callOutputs(lastRequest())[callId]);
const store = () => new SessionStore(sessionsFile).get(SESSION);

// What a timed-out wait shows: the topic's texts, the model requests seen, the hub's own log.
const state = () => JSON.stringify({ topic: sentSince().map(m => m.text.slice(0, 80)), modelRequests: stub.bodies.length, toolOutputs: stub.bodies.map(b => callOutputs(b)).filter(o => Object.keys(o).length), hubLog: log.lines.slice(-12) });
const waitingFor = <T>(pred: () => T | undefined | false | null, label: string) =>
  waitFor(pred, WAIT_MS, label).catch(error => { throw new Error(`${error.message}: ${state()}`); });

/** Waits for the poll the engineer asked and for its message id (the hub learns it when Telegram accepts the send). */
async function shownPoll(from = 0): Promise<{ message: Sent; messageId: number }> {
  const message = await waitingFor(() => sentSince(from).find(isPoll), 'the poll in the topic');
  const messageId = await waitingFor(() => [...hub['polls'].values()].map(p => p.messageIds[0]).find(id => id !== undefined), 'the poll message id');
  return { message, messageId };
}
const press = (data: string, messageId: number) => fake.pushUpdate(buttonPress({ chatId: GROUP, fromId: ME, messageId, data }));
const arrived = (text: string, from = 0) => waitingFor(() => sentSince(from).find(m => m.text.includes(text)), `"${text}" in the topic`);

const question = (over: Record<string, unknown> = {}) => ({
  header: 'Route', question: 'Which route do we take?', multiSelect: false,
  options: [{ label: 'Fast', description: 'quick' }, { label: 'Safe', description: 'slow' }], ...over,
});
const ask = (questions: unknown[], id = 'call_poll', commentary?: string): ScriptStep => ({ ...(commentary ? { commentary } : {}), call: { tool: 'tg_ask_user', args: { questions }, id } });

// --- ordinary (default) mode ------------------------------------------------------------------------------------

probe('ordinary mode: the model sees tg_ask_user, a poll button answers it under the same call id, the final answer reaches the topic', async () => {
  stub.script.push(ask([question()], 'call_poll_1', 'I will ask which route to take.'), { final: 'Taking the safe route.' });
  owner('Plan the work');
  const { message, messageId } = await shownPoll();
  const tools = toolsOf(stub.bodies[0]).filter(t => t.name.endsWith('tg_ask_user'));
  expect(tools.length).toBe(1);
  expect(message.text).toContain('Which route do we take?');
  expect(message.buttons!.flat().map(b => b.text).join('|')).toMatch(/1\. Fast.*2\. Safe/);
  press(buttonOf(message, /2\. Safe/), messageId);
  await arrived('Taking the safe route.');
  expect(stub.bodies.length).toBe(2);
  expect(toolResult('call_poll_1')).toEqual({ decision: 'allow', answers: { 'Which route do we take?': 'Safe' } });
  expect(hub['polls'].size).toBe(0);
  expect(sentSince().map(m => m.text)).toEqual(['I will ask which route to take.', message.text, 'Taking the safe route.']);
});

probe('a Codex home with the default sandbox: the hub\'s MCP tool is not declined by the app-server (it would be left to the host config)', async () => {
  stubHome(home, stub.url); // no sandbox_mode: the app-server's own default
  stub.script.push(ask([question()], 'call_default_sandbox'), { final: 'Done.' });
  owner('Ask me');
  const { message, messageId } = await shownPoll().catch(error => { throw new Error(`${error.message} (the model's tool output: ${JSON.stringify(stub.bodies.map(callOutputs).at(-1))})`); });
  press(buttonOf(message, /1\. Fast/), messageId);
  await arrived('Done.');
  expect(toolResult('call_default_sandbox')).toEqual({ decision: 'allow', answers: { 'Which route do we take?': 'Fast' } });
});

probe('a multi-select question: two options checked, then Done, answers with both labels', async () => {
  const options = ['Alpha', 'Beta', 'Gamma'].map(label => ({ label, description: label.toLowerCase() }));
  stub.script.push(ask([question({ question: 'Which parts?', multiSelect: true, options })], 'call_multi'), { final: 'Parts noted.' });
  owner('Pick parts');
  const { message, messageId } = await shownPoll();
  const done = buttonOf(message, new RegExp(en.pollDone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  press(buttonOf(message, /1\. Alpha/), messageId);
  press(buttonOf(message, /3\. Gamma/), messageId);
  await waitFor(() => fake.callsOf('editMessageText').filter(p => String((p.reply_markup as any)?.inline_keyboard?.flat().map((b: any) => b.text)).includes('☑️ 3. Gamma')).length > 0, WAIT_MS, 'both checks shown');
  press(done, messageId);
  await arrived('Parts noted.');
  expect(toolResult('call_multi')).toEqual({ decision: 'allow', answers: { 'Which parts?': 'Alpha, Gamma' } });
});

probe('an answer typed by the owner is the answer of the open poll and never a new turn', async () => {
  stub.script.push(ask([question()], 'call_typed'), { final: 'Typed answer taken.' });
  owner('Ask me');
  await shownPoll();
  owner('Neither: take the third route');
  await arrived('Typed answer taken.');
  expect(stub.bodies.length).toBe(2); // the typed words went into the tool result, not into a turn of their own
  expect(toolResult('call_typed')).toEqual({ decision: 'allow', answers: { 'Which route do we take?': 'Neither: take the third route' } });
});

probe('the Cancel button tells the model that the owner cancelled', async () => {
  stub.script.push(ask([question()], 'call_cancel'), { final: 'Waiting for your message.' });
  owner('Ask me');
  const { message, messageId } = await shownPoll();
  press(buttonOf(message, new RegExp(en.pollCancel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))), messageId);
  await arrived('Waiting for your message.');
  expect(toolResult('call_cancel')).toEqual({ decision: 'deny', reason: CANCEL_REASON });
});

// --- order of the engineer's explanation and the poll -------------------------------------------------------------

const TURNS = 15;
probe(`the explanation written before a poll reaches the topic before the poll, once, and not again in the final answer (${TURNS} turns)`, async () => {
  const tally = { ordered: 0, inverted: 0, missing: 0, duplicated: 0, repeatedInFinal: 0 };
  for (let k = 1; k <= TURNS; k++) {
    const from = fake.calls.length;
    const commentary = `Explanation number ${k}: the route matters because of the deadline.`;
    const final = `Final answer number ${k}.`;
    stub.script.push(ask([question({ question: `Which route in turn ${k}?` })], `call_order_${k}`, commentary), { final });
    owner(`Turn ${k}`);
    const { message, messageId } = await shownPoll(from);
    press(buttonOf(message, /1\. Fast/), messageId);
    await arrived(final, from);
    const texts = sentSince(from);
    const at = texts.findIndex(m => m.text.includes(`Explanation number ${k}`));
    const pollAt = texts.findIndex(isPoll);
    const count = texts.filter(m => m.text.includes(`Explanation number ${k}`)).length;
    if (at < 0) tally.missing++;
    else if (at < pollAt) tally.ordered++;
    else tally.inverted++;
    if (count > 1) tally.duplicated++;
    if (texts.find(m => m.text.includes(final))!.text.includes(`Explanation number ${k}`)) tally.repeatedInFinal++;
    await waitFor(() => hub['polls'].size === 0, WAIT_MS, 'the poll closed');
  }
  console.log(`ORDER-PROBE ${JSON.stringify({ turns: TURNS, ...tally })}`);
  expect(tally).toEqual({ ordered: TURNS, inverted: 0, missing: 0, duplicated: 0, repeatedInFinal: 0 });
}, 180_000);

// --- /stop while a poll is open -----------------------------------------------------------------------------------

probe('/stop with a poll open closes it and ends the call; the old button is stale and never reaches the model; the next message works in the same thread', async () => {
  stub.script.push(ask([question()], 'call_stop'));
  owner('Start the work');
  const { message, messageId } = await shownPoll();
  const oldButton = buttonOf(message, /1\. Fast/);
  const threadBefore = await waitFor(() => store()?.codexThreadId, WAIT_MS, 'the thread id');
  owner('/stop');
  await arrived(en.sessionEnded);
  await waitFor(() => hub['polls'].size === 0, WAIT_MS, 'the poll closed by the stop');
  // The poll message shows its end instead of live buttons.
  const ended = await waitingFor(() => fake.callsOf('editMessageText').find(p => p.message_id === messageId), 'the poll message edited with its end');
  expect(ended.reply_markup).toBeUndefined();
  expect(log.lines.some(line => /question poll \w+ of session \S+: none$/.test(line))).toBe(true); // the tool call ended without an answer
  const requests = stub.bodies.length;
  expect(requests).toBe(1);
  const answered = fake.callsOf('answerCallbackQuery').length;
  press(oldButton, messageId);
  await waitFor(() => fake.callsOf('answerCallbackQuery').length > answered, WAIT_MS, 'the old press answered');
  expect(String(fake.callsOf('answerCallbackQuery').at(-1)!.text)).toBe(en.pollStale);
  expect(stub.bodies.length).toBe(requests);
  // The same thread goes on with the owner's next message.
  stub.script.push({ final: 'Still here after the stop.' });
  const from = fake.calls.length;
  owner('Are you still there?');
  await arrived('Still here after the stop.', from);
  expect(stub.bodies.length).toBe(requests + 1);
  expect(JSON.stringify(lastRequest().input)).toContain('Start the work'); // the resumed thread carries what was said before the stop
  expect(store()?.codexThreadId).toBe(threadBefore);
});

// --- the native question of Plan mode ---------------------------------------------------------------------------------

probe('Plan mode: the native request_user_input question is served by the same poll handler', async () => {
  owner('/mode plan');
  await arrived(en.modeCurrent({ mode: 'plan' }));
  stub.script.push({ call: { tool: 'request_user_input', id: 'call_native', args: { questions: [{ id: 'route', header: 'Route', question: 'Which route do we take?',
    options: [{ label: 'Fast', description: 'quick' }, { label: 'Safe', description: 'slow' }] }] } } }, { final: 'Plan written.' });
  const from = fake.calls.length;
  owner('Draft the plan');
  const { message, messageId } = await shownPoll(from);
  expect(message.text).toContain('Which route do we take?');
  press(buttonOf(message, /2\. Safe/), messageId);
  await arrived('Plan written.', from);
  const output = callOutputs(lastRequest())['call_native'];
  expect(output).toBeDefined();
  expect(output).toContain('Safe');
  expect(hub['polls'].size).toBe(0);
});
