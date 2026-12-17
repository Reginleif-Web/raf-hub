import { afterEach, describe, expect, test } from 'bun:test';
import { en } from '../src/shared/i18n/en.ts';
import { SESSION, TOPIC, type AskQuestion } from './engineer-fixture.ts';
import { matrixFixture, otherOf, PROVIDERS, type Matrix, type Provider } from './engineer-matrix.ts';

// The same scenarios on both chief engineers, in one topic, through the hub's own handlers (see engineer-matrix.ts
// for what is real and what stands in for the provider). The owner must see no difference: every scenario here
// passes on Claude and on Codex, or the asymmetry is a defect that is listed and fixed (docs in the spec, section
// "Behaviour contract").
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const plan = (extra: Partial<AskQuestion> = {}): AskQuestion => ({ header: 'Plan', question: 'Which plan?', options: [{ label: 'First', description: 'The short one' }, { label: 'Second', description: '' }], ...extra });
/** The owner's message of a turn: after a switch the engineer's input starts with the earlier engineer's history. */
const lastLine = (t: { text: string }) => t.text.split('\n').at(-1)!;
const rigReply =(value: object) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });

function make(provider: Provider): Matrix {
  const m = matrixFixture(provider);
  cleanups.push(m.f.cleanup);
  // The Claude session calls of rig, as the hub sees them: a stop ends the window, a run starts one that connects.
  let running = true;
  m.f.host.rig = invocation => {
    const words = invocation.argv;
    const at = words.indexOf('session');
    if (at < 0) return undefined;
    if (words[at + 1] === 'stop') {
      const was = running;
      running = false;
      if (was) queueMicrotask(() => m.claude.die());
      return rigReply(was ? { session: SESSION, stopped: true, compacted: null } : { session: SESSION, stopped: false, reason: 'not-running' });
    }
    if (words[at + 1] === 'run') {
      running = true;
      queueMicrotask(() => m.claude.connect());
      return rigReply({ session: SESSION, pid: 4242, mode: null, account: null });
    }
    return undefined;
  };
  return m;
}

for (const provider of PROVIDERS) {
  const other = otherOf(provider);
  describe(`${provider} is the chief engineer`, () => {
    // --- message delivery -------------------------------------------------------------------------------------

    test('an owner message reaches the engineer once and its answer reaches the topic once', async () => {
      const m = make(provider);
      m.behave(async t => `Answer to ${t.text}`);
      await m.say('Inspect the build');
      expect(m.takenBy(provider).map(t => t.text)).toEqual(['Inspect the build']);
      expect(m.takenBy(other)).toEqual([]);
      expect(m.f.texts()).toEqual(['Answer to Inspect the build']);
      // The message is the engineer's, and nothing of it is left to be delivered again.
      expect(m.f.hub['terminalInbox']!.entries()).toEqual([]);
    });

    test('several messages arrive in order and each is answered once', async () => {
      const m = make(provider);
      m.behave(async t => `Answer to ${t.text}`);
      await m.say('First');
      await m.say('Second');
      expect(m.f.texts()).toEqual(['Answer to First', 'Answer to Second']);
      expect(m.takenBy(provider).map(t => t.text)).toEqual(['First', 'Second']);
    });

    // --- polls ------------------------------------------------------------------------------------------------

    test('a poll shows the same buttons, a button answers it once, and the old buttons are dead afterwards', async () => {
      const m = make(provider);
      let answers = 0;
      m.behave(async t => { const r = await t.ask([plan()]); answers++; return `Chosen: ${JSON.stringify(r)}`; });
      await m.say('Decide the plan');
      const [poll] = m.f.pollMessages();
      expect(poll.topic).toBe(TOPIC);
      expect(poll.text).toContain('Which plan?');
      expect(poll.buttons!.flat().map(b => b.text)).toEqual(['1. First', '2. Second', en.pollCustom, en.pollCancel]);
      const { data, messageId } = m.f.buttonOf('2. Second');
      await m.f.press(data, messageId);
      expect(m.f.texts().at(-1)).toBe('Chosen: {"decision":"allow","answers":{"Which plan?":"Second"}}');
      expect(m.f.edits.at(-1)).toMatchObject({ id: poll.id, text: expect.stringContaining('✅ Second') });
      expect(m.f.hub['polls'].size).toBe(0);
      const shown = m.f.texts();
      await m.f.press(data, messageId);
      expect(answers).toBe(1);
      expect(m.f.texts()).toEqual(shown);
      expect(m.takenBy(provider)).toHaveLength(1);
    });

    test('the owner\'s own words answer an open poll and are not a new request', async () => {
      const m = make(provider);
      m.behave(async t => `Chosen: ${JSON.stringify(await t.ask([plan()]))}`);
      await m.say('Decide the plan');
      await m.say('Neither: do the third thing');
      expect(m.f.texts().at(-1)).toBe('Chosen: {"decision":"allow","answers":{"Which plan?":"Neither: do the third thing"}}');
      expect(m.takenBy(provider)).toHaveLength(1);
      expect(m.takenBy(other)).toEqual([]);
    });

    test('cancelling a poll tells the engineer and keeps its turn going', async () => {
      const m = make(provider);
      m.behave(async t => `Result: ${JSON.stringify(await t.ask([plan()]))}`);
      await m.say('Decide the plan');
      const { data, messageId } = m.f.buttonOf(en.pollCancel);
      await m.f.press(data, messageId);
      expect(m.f.texts().at(-1)).toContain('"decision":"deny"');
      expect(m.f.edits.at(-1)?.text).toContain(en.pollCancelled);
      expect(m.takenBy(provider)).toHaveLength(1);
    });

    // --- photos -----------------------------------------------------------------------------------------------

    test('a photo of the owner reaches the engineer as an image with its caption', async () => {
      const m = make(provider);
      m.behave(async t => `Saw ${t.images.length} image(s)`);
      const photo = m.file('inbox-photo.jpg');
      await m.sayPhoto('Inspect the photo', photo);
      expect(m.takenBy(provider)).toHaveLength(1);
      expect(m.takenBy(provider)[0].text).toContain('Inspect the photo');
      expect(m.takenBy(provider)[0].images).toEqual([photo]);
      expect(m.f.texts()).toEqual(['Saw 1 image(s)']);
      expect(m.takenBy(other)).toEqual([]);
    });

    test('a photo of the engineer lands in the owner\'s topic with its caption, after which the engineer answers', async () => {
      const m = make(provider);
      const preview = m.file('preview.png');
      m.behave(async t => { const sent = await t.sendFile(preview, 'Preview'); return sent.refused ? 'Refused' : 'Sent'; });
      await m.say('Show me the preview');
      expect(m.attached).toEqual([{ topic: TOPIC, name: 'preview.png', kind: 'photo', caption: 'Preview' }]);
      expect(m.f.texts()).toEqual(['Sent']);
    });

    // --- stop -------------------------------------------------------------------------------------------------

    test('stop ends the running turn and says so, a second stop says nothing runs, and the next message starts the engineer again', async () => {
      const m = make(provider);
      m.behave(async t => t.text === 'Run the long task' ? t.hang() : `Answer to ${lastLine(t)}`);
      await m.say('Run the long task');
      expect(m.takenBy(provider)).toHaveLength(1);
      await m.say('/stop');
      expect(m.visible()).toContain(en.sessionEnded);
      expect(m.stopped).toEqual([provider]);
      await m.say('/stop');
      expect(m.visible()).toContain(en.sessionNotRunning);
      await m.say('Continue');
      // After a stop Codex's own context says the stopped request may have run in part; Claude has no such record.
      expect(m.takenBy(provider).map(t => t.text.endsWith('Continue') || t.text === 'Run the long task')).toEqual([true, true]);
      expect(m.f.texts()).toContain('Answer to Continue');
      expect(m.takenBy(other)).toEqual([]);
    });

    // --- provider switch --------------------------------------------------------------------------------------

    test('the engineer cannot be switched while it waits on a poll; after its turn the switch works and the new engineer gets the history once', async () => {
      const m = make(provider);
      m.behave(async t => t.text === 'Decide the plan' ? `Chosen: ${JSON.stringify((await t.ask([plan()])).decision)}` : `Answer to ${lastLine(t)}`);
      await m.say('Decide the plan');
      await m.say(`/raf engineer ${other}`);
      expect(m.visible()).toContain(en.engineerBusy);
      expect(m.selected()).toBe(provider);
      const { data, messageId } = m.f.buttonOf('1. First');
      await m.f.press(data, messageId);
      expect(m.f.texts()).toContain('Chosen: "allow"');
      await m.say(`/raf engineer ${other}`);
      expect(m.visible()).toContain(en.engineerSelected({ provider: other }));
      expect(m.selected()).toBe(other);
      await m.say('Next step');
      expect(m.takenBy(other).map(t => t.text.includes('Next step'))).toEqual([true]);
      // What the earlier engineer did reaches the new one as untrusted history, not as a command.
      expect(m.takenBy(other)[0].text).toContain('Decide the plan');
      expect(m.takenBy(other)[0].text).toMatch(/Chosen: \\?"allow\\?"/);
      expect(m.takenBy(provider)).toHaveLength(1);
      expect(m.f.texts().at(-1)).toBe('Answer to Next step');
    });

    test('a message that arrives while the switch is being prepared goes only to the new engineer', async () => {
      const m = make(provider);
      m.behave(async t => `Answer to ${t.text}`);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const hook = m.f.host.rig!;
      m.f.host.rig = async invocation => { if (invocation.argv.includes('engineer') && invocation.argv.includes(other)) await gate; return hook(invocation); };
      // No clock advance here: the switch has a deadline of its own on the manual clock.
      await m.f.say(`/raf engineer ${other}`);
      // The hub takes no message from Telegram until the switch is done, so the owner's message waits behind it.
      const saying = m.f.say('Inspect after the switch');
      await m.f.settle();
      expect(m.taken).toEqual([]);
      release();
      await saying;
      await m.f.settle();
      await m.f.clock.advance(60_000);
      await m.f.settle();
      expect(m.selected()).toBe(other);
      expect(m.takenBy(other).map(t => t.text)).toEqual(['Inspect after the switch']);
      expect(m.takenBy(provider)).toEqual([]);
      expect(m.f.texts().filter(text => text === 'Answer to Inspect after the switch')).toHaveLength(1);
    });

    // --- restart recovery -------------------------------------------------------------------------------------

    test('a message the engineer answered is not delivered again after a restart', async () => {
      const m = make(provider);
      m.behave(async t => `Answer to ${t.text}`);
      await m.say('Inspect the build');
      const shown = m.visible();
      await m.restart();
      expect(m.takenBy(provider)).toHaveLength(1);
      expect(m.takenBy(other)).toEqual([]);
      expect(m.visible()).toEqual(shown);
    });

    test('a message the engineer never took is delivered once after a restart, and only to the same engineer', async () => {
      const m = make(provider);
      m.behave(async t => `Answer to ${t.text}`);
      // The engineer has not taken the message: Claude\'s window died before it read it, Codex\'s connection was not ready.
      m.claude.reads = false;
      let ready!: () => void;
      m.f.host.startGate = new Promise<void>(resolve => { ready = resolve; });
      await m.say('Inspect the build');
      expect(m.runs).toEqual([]);
      m.claude.reads = true;
      ready();
      await m.restart();
      expect(m.runs.map(run => run.provider)).toEqual([provider]);
      expect(m.runs[0].text).toContain('Inspect the build');
      expect(m.takenBy(other)).toEqual([]);
      expect(m.f.texts().filter(text => text === 'Answer to Inspect the build')).toHaveLength(1);
    });

    test('a message the engineer took and did not finish is not run a second time after a restart', async () => {
      const m = make(provider);
      m.behave(async t => t.hang());
      await m.say('Build it');
      expect(m.runs).toHaveLength(1);
      m.behave(async t => `Answer to ${t.text}`);
      await m.restart();
      expect(m.runs).toHaveLength(1);
      expect(m.takenBy(other)).toEqual([]);
    });

    test('a message one engineer took is never given to the other as a fresh command after a switch and a restart', async () => {
      const m = make(provider);
      // The engineer has the message and does not finish: Claude's window dies before it reports, Codex's turn fails on a limit.
      m.claude.reads = false;
      m.behave(async () => { throw new Error('You have hit your usage limit'); });
      const owner = await m.say('Start');
      expect(m.f.hub['terminalInbox']!.handedTo(owner.message_id)).toBe(provider);
      await m.say(`/raf engineer ${other}`);
      expect(m.selected()).toBe(other);
      m.claude.reads = true;
      m.behave(async t => `Answer to ${lastLine(t)}`);
      await m.restart();
      expect(m.runs.filter(run => run.provider === other)).toEqual([]);
      expect(m.f.hub['terminalInbox']!.entries()).toEqual([]);
      expect(m.f.texts().filter(text => text.startsWith('Answer'))).toEqual([]);
    });

    // --- connection loss and redelivery -----------------------------------------------------------------------

    test('a message sent while the connection is lost is delivered once after it is back', async () => {
      const m = make(provider);
      m.behave(async t => `Answer to ${t.text}`);
      await m.say('First');
      m.loseConnection();
      await m.say('Second');
      expect(m.runs.map(run => run.text.includes('Second'))).toEqual([false, true]);
      // Claude's session has to start again (it says so); Codex reconnects to its thread without a word.
      expect(m.f.texts().filter(text => text.startsWith('Answer'))).toEqual(['Answer to First', 'Answer to Second']);
      expect(m.f.texts().filter(text => !text.startsWith('Answer'))).toEqual(provider === 'claude' ? [en.launching({ account: undefined })] : []);
      expect(m.takenBy(other)).toEqual([]);
      expect(m.f.hub['terminalInbox']!.entries()).toEqual([]);
    });

    test('a message whose connection died before the engineer read it stays in the inbox for the same engineer and is delivered once after a restart', async () => {
      const m = make(provider);
      m.behave(async t => `Answer to ${t.text}`);
      m.claude.reads = false;
      let ready!: () => void;
      m.f.host.startGate = new Promise<void>(resolve => { ready = resolve; });
      const owner = await m.say('Inspect the build');
      expect(m.runs).toEqual([]);
      // The connection dies and comes back.
      m.claude.reads = true;
      m.loseConnection();
      ready();
      await m.reconnect();
      expect(m.runs).toEqual([]);
      expect(m.f.hub['terminalInbox']!.handedTo(owner.message_id)).toBe(provider);
      await m.restart();
      expect(m.runs.map(run => run.provider)).toEqual([provider]);
      expect(m.f.texts().filter(text => text === 'Answer to Inspect the build')).toHaveLength(1);
      expect(m.takenBy(other)).toEqual([]);
      expect(m.f.hub['terminalInbox']!.entries()).toEqual([]);
    });
  });
}

// What the owner sees is the same on both engineers: the same messages in the same order for the same scenario.
describe('the owner sees the same topic whichever engineer works', () => {
  const run = async (provider: Provider, scenario: (m: Matrix) => Promise<void>) => { const m = make(provider); await scenario(m); return m.visible(); };
  const scenarios: [string, (m: Matrix) => Promise<void>][] = [
    ['an answer', async m => { m.behave(async t => `Answer to ${t.text}`); await m.say('Inspect the build'); }],
    ['a poll and its answer', async m => {
      m.behave(async t => `Chosen: ${JSON.stringify(await t.ask([plan({ question: 'Which tasks?', multiSelect: true, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] })]))}`);
      await m.say('Pick tasks');
      await m.f.press(m.f.buttonOf('1. A').data, m.f.pollMessages()[0].id);
      await m.f.press(m.f.buttonOf(en.pollDone).data, m.f.pollMessages()[0].id);
    }],
    ['a cancelled poll', async m => {
      m.behave(async t => `Result: ${JSON.stringify(await t.ask([plan()]))}`);
      await m.say('Decide');
      await m.f.press(m.f.buttonOf(en.pollCancel).data, m.f.pollMessages()[0].id);
    }],
  ];
  for (const [name, scenario] of scenarios) {
    test(name, async () => {
      expect(await run('codex', scenario)).toEqual(await run('claude', scenario));
    });
  }
});
