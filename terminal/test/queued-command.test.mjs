import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRelay } from '../server.mjs';
import { promptState } from '../state.mjs';
import { COMMAND_WAIT_MS, COMMAND_SETTLE_MS, COMMAND_ECHO_MS } from '../queued-command.mjs';

// Screens shaped like the ones of a live Claude Code session (box: rule with a title, ❯ input line, plain rule,
// footer; a working turn adds "esc to interrupt" to the footer).
const TITLE_RULE = `${'─'.repeat(84)} Test session ─`;
const RULE = '─'.repeat(100);
const FOOTER = '  ⏵⏵ auto mode on (shift+tab to cycle) · ↓ to manage';
const frame = lines => `\x1b[2J\x1b[H${lines.join('\r\n')}`;
// The text of a screen as the relay reads it.
const plain = text => text.replace('\x1b[2J\x1b[H', '').replaceAll('\r\n', '\n');
const idle = (input = '') => frame(['● The last answer.', '', '✻ Waiting for 1 background agent to finish', '', TITLE_RULE, `❯ ${input}`, RULE, FOOTER]);
const busy = (input = '') => frame(['● Calling a tool…', '', '✢ Transmogrifying… (5s · ↓ 235 tokens)', '', TITLE_RULE, `❯ ${input}`, RULE, `${FOOTER.replace(' · ↓', ' · esc to interrupt · ↓')}`]);
const questionDialog = frame([RULE, '← [ ] Choice √ Submit →', 'Which branch?', '❯ 1. First', '  2. Second', '', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel']);
// A dialog that is drawn with an input-box look: both rules and a numbered ❯ option.
const boxedDialog = frame([TITLE_RULE, '❯ 1. Yes', '  2. No', RULE, '  Esc to cancel · Tab to amend']);
const channelWarning = frame([RULE, '  WARNING: Loading development channels', '', '  ❯ 1. I am using this for local development', '    2. Exit', '', '  Enter to confirm · Esc to cancel']);
const BRACKETED_PASTE_ON = '\x1b[?2004h';
const PASTE = '\x1b[200~/compact\x1b[201~';

// A clock the test advances; timers fire in order and each firing is awaited, so no wall-clock time passes.
function fakeClock() {
  let time = 1_000_000;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, ms) => { timers.set(++nextId, { at: time + ms, fn }); return nextId; },
    clearTimer: id => { timers.delete(id); },
    async advance(ms, settled) {
      const end = time + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = Math.max(time, due[1].at);
        due[1].fn();
        await settled();
      }
      time = end;
    },
    pending: () => timers.size,
  };
}

async function harness(limits) {
  const home = await mkdtemp(join(tmpdir(), 'raf-command-'));
  const writes = [];
  const clock = fakeClock();
  let emit;
  let exit;
  const child = { pid: 99, onData(fn) { emit = fn; }, onExit(fn) { exit = fn; }, write(data) { writes.push(data); }, kill() {} };
  const relay = await startRelay({ session: 'command-test', cwd: home, home, command: 'fake', args: [], spawn: () => child, terminate: async () => {}, clock, commandLimits: limits });
  const url = `http://127.0.0.1:${relay.port}`;
  const headers = { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' };
  const flush = async () => { await relay.snapshot(); await relay.commands.settled(); };
  const api = {
    writes, clock, relay, flush,
    show: async text => { emit(text); await flush(); },
    // The answer, once the evaluation the request started has run.
    post: async (body, auth = headers) => {
      const response = await fetch(`${url}/command`, { method: 'POST', headers: auth, body: typeof body === 'string' ? body : JSON.stringify(body) });
      await flush();
      return response;
    },
    pending: async () => (await (await fetch(`${url}/screen`, { headers })).json()).pendingCommand,
    advance: ms => clock.advance(ms, flush),
    exit: async () => { exit({ exitCode: 0 }); await flush(); },
    cleanup: async () => { await relay.close(); await rm(home, { recursive: true, force: true }); },
  };
  emit(BRACKETED_PASTE_ON);
  await flush();
  return api;
}

test('promptState tells an idle box, a working turn, dialogs and no box apart', () => {
  assert.deepEqual(promptState(plain(idle())), { kind: 'idle', input: '' });
  // A grey prompt suggestion reads as the box's text, like a draft.
  assert.deepEqual(promptState(plain(idle('Start on the next stage'))), { kind: 'idle', input: 'Start on the next stage' });
  assert.deepEqual(promptState(plain(busy())), { kind: 'busy', input: '' });
  assert.equal(promptState(plain(boxedDialog)).kind, 'dialog');
  assert.equal(promptState(plain(questionDialog)).kind, 'none');
  assert.equal(promptState(plain(channelWarning)).kind, 'none');
  assert.equal(promptState('Booting…').kind, 'none');
  assert.equal(promptState('').kind, 'none');
  // Old answers above the box that mention a dialog's words do not matter.
  assert.equal(promptState(plain(frame(['Press Enter to select, Esc to cancel', TITLE_RULE, '❯ ', RULE, FOOTER]))).kind, 'idle');
});

test('a name outside the allowlist is refused, and so are bad bodies and strangers', async () => {
  const h = await harness();
  try {
    assert.equal((await h.post({ name: 'clear' })).status, 400);
    assert.equal((await h.post({ name: '__proto__' })).status, 400);
    assert.equal((await h.post({ name: 'toString' })).status, 400);
    assert.equal((await h.post({ name: ['compact'] })).status, 400);
    assert.equal((await h.post({})).status, 400);
    assert.equal((await h.post('not json')).status, 400);
    assert.equal((await h.post({ name: 'compact' }, {})).status, 401);
    assert.equal((await h.post({ name: 'compact'.padEnd(2000, 'x') })).status, 413);
    assert.equal(await h.pending(), null);
    await h.show(busy());
    const accepted = await h.post({ name: 'compact' });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { queued: true });
    assert.deepEqual(h.writes, []);
  } finally { await h.cleanup(); }
});

test('nothing is typed while the session works, however long the wait', async () => {
  const h = await harness();
  try {
    await h.show(busy());
    assert.equal((await h.post({ name: 'compact' })).status, 202);
    await h.flush();
    await h.advance(COMMAND_SETTLE_MS * 10);
    await h.show(busy('a draft'));
    assert.deepEqual(h.writes, []);
    assert.equal((await h.pending()).state, 'waiting');
  } finally { await h.cleanup(); }
});

test('nothing is typed while a menu or dialog is shown', async () => {
  const h = await harness();
  try {
    for (const dialog of [questionDialog, boxedDialog, channelWarning]) {
      await h.show(dialog);
      assert.equal((await h.post({ name: 'compact' })).status, 202);
      await h.flush();
      await h.advance(COMMAND_SETTLE_MS * 10);
      assert.deepEqual(h.writes, []);
      assert.equal((await h.pending()).state, 'waiting');
      // The dialog goes away and the box is free again: the command goes in; end it to try the next dialog.
      await h.show(busy());
      await h.advance(COMMAND_WAIT_MS);
      assert.equal((await h.pending()).state, 'expired');
    }
  } finally { await h.cleanup(); }
});

test('an idle box that does not hold for the settle time is not free: a single idle-looking frame types nothing', async () => {
  const h = await harness();
  try {
    await h.show(busy());
    assert.equal((await h.post({ name: 'compact' })).status, 202);
    await h.show(idle());
    await h.advance(COMMAND_SETTLE_MS - 1);
    await h.show(busy());
    await h.advance(COMMAND_SETTLE_MS * 5);
    assert.deepEqual(h.writes, []);
  } finally { await h.cleanup(); }
});

test('once the session is idle the command is typed, then Enter after the box shows it', async () => {
  const h = await harness();
  try {
    await h.show(busy());
    assert.equal((await h.post({ name: 'compact' })).status, 202);
    await h.show(idle('Start on the next stage'));
    assert.deepEqual(h.writes, []);
    await h.advance(COMMAND_SETTLE_MS);
    assert.deepEqual(h.writes, [PASTE]);
    assert.equal((await h.pending()).state, 'typing');
    // Typed, not yet echoed: Enter waits for the box to show exactly the command.
    await h.advance(COMMAND_ECHO_MS - 1);
    assert.deepEqual(h.writes, [PASTE]);
    await h.show(idle('/compact'));
    assert.deepEqual(h.writes, [PASTE, '\r']);
    assert.equal((await h.pending()).state, 'sent');
    assert.equal(h.clock.pending(), 0);
  } finally { await h.cleanup(); }
});

test('a draft in the box is never submitted: what was typed is taken back and the command fails visibly', async () => {
  const h = await harness();
  try {
    await h.show(idle('my half-written message'));
    assert.equal((await h.post({ name: 'compact' })).status, 202);
    await h.advance(COMMAND_SETTLE_MS);
    assert.deepEqual(h.writes, [PASTE]);
    await h.show(idle('my half-written message/compact'));
    assert.deepEqual(h.writes, [PASTE, ...Array(8).fill('\x7f')]);
    const pending = await h.pending();
    assert.deepEqual([pending.state, pending.reason], ['failed', 'input-not-empty']);
    assert.ok(!h.writes.includes('\r'));
  } finally { await h.cleanup(); }
});

test('a box that never shows the typed text fails after the echo time without Enter', async () => {
  const h = await harness();
  try {
    await h.show(idle());
    assert.equal((await h.post({ name: 'compact' })).status, 202);
    await h.advance(COMMAND_SETTLE_MS);
    await h.advance(COMMAND_ECHO_MS);
    const pending = await h.pending();
    assert.deepEqual([pending.state, pending.reason], ['failed', 'no-echo']);
    assert.ok(!h.writes.includes('\r'));
  } finally { await h.cleanup(); }
});

test('one command waits per terminal: a second is refused, a new one is taken after the first ended', async () => {
  const h = await harness();
  try {
    await h.show(busy());
    assert.equal((await h.post({ name: 'compact' })).status, 202);
    const second = await h.post({ name: 'compact' });
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: 'command-pending' });
    await h.advance(COMMAND_WAIT_MS);
    assert.equal((await h.pending()).state, 'expired');
    assert.equal((await h.post({ name: 'compact' })).status, 202);
    assert.equal((await h.pending()).state, 'waiting');
  } finally { await h.cleanup(); }
});

test('a command that finds no free session within the cap is dropped and says so on /screen', async () => {
  const h = await harness();
  try {
    await h.show(busy());
    assert.equal((await h.post({ name: 'compact' })).status, 202);
    await h.advance(COMMAND_WAIT_MS - 1);
    assert.equal((await h.pending()).state, 'waiting');
    await h.advance(1);
    const pending = await h.pending();
    assert.deepEqual([pending.state, pending.reason], ['expired', 'session-not-free']);
    assert.deepEqual(h.writes, []);
    assert.equal(h.clock.pending(), 0);
    // A box that turns idle after the cap is not typed into.
    await h.show(idle());
    await h.advance(COMMAND_SETTLE_MS * 2);
    assert.deepEqual(h.writes, []);
  } finally { await h.cleanup(); }
});

test('a terminal that exits drops its waiting command, and takes no new one', async () => {
  const h = await harness();
  try {
    await h.show(busy());
    assert.equal((await h.post({ name: 'compact' })).status, 202);
    await h.exit();
    const pending = await h.pending();
    assert.deepEqual([pending.state, pending.reason], ['dropped', 'terminal-exited']);
    assert.equal(h.clock.pending(), 0);
    const again = await h.post({ name: 'compact' });
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: 'terminal-exited' });
    await h.show(idle());
    await h.advance(COMMAND_SETTLE_MS * 2);
    assert.deepEqual(h.writes, []);
  } finally { await h.cleanup(); }
});
