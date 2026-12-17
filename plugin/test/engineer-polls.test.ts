import { afterEach, expect, test } from 'bun:test';
import { CANCEL_REASON } from '../src/hub/questions.ts';
import { en } from '../src/shared/i18n/en.ts';
import { engineerFixture, OTHER_TOPIC, OTHER_SESSION, SESSION, TOPIC, type AskQuestion } from './engineer-fixture.ts';

// The Telegram poll of the Codex chief engineer goes through the same hub handler as the Claude poll (askQuestion,
// onPollPress, toPoll): these tests drive it the way Codex does, through the hub's MCP tool tg_ask_user and through
// the app-server's native question request, with the hub's real EngineerRouter and a scripted conversation.
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture(options?: Parameters<typeof engineerFixture>[0]) {
  const f = engineerFixture(options);
  cleanups.push(f.cleanup);
  return f;
}

const plan = (extra: Partial<AskQuestion> = {}): AskQuestion => ({ header: 'Plan', question: 'Which plan?', options: [{ label: 'First', description: 'The short one' }, { label: 'Second', description: '' }], ...extra });

test('a Codex poll shows its buttons in the topic and a button answers it', async () => {
  const f = fixture();
  let result: Awaited<ReturnType<Parameters<typeof f.script>[0]>> | undefined;
  f.script(async c => { const r = await c.ask([plan()]); result = r as never; return `Chosen: ${JSON.stringify((r.answer as any).answers)}`; });
  await f.say('Decide the plan');
  const [poll] = f.pollMessages();
  expect(poll.topic).toBe(TOPIC);
  expect(poll.text).toContain('Which plan?');
  expect(poll.text).toContain('1. First');
  expect(poll.buttons!.flat().map(b => b.text)).toEqual(['1. First', '2. Second', en.pollCustom, en.pollCancel]);
  const { data, messageId } = f.buttonOf('2. Second');
  await f.press(data, messageId);
  expect((result as any).answer).toEqual({ decision: 'allow', answers: { 'Which plan?': 'Second' } });
  // The poll message keeps its question and shows the outcome; the engineer's answer follows it.
  expect(f.edits.at(-1)).toMatchObject({ id: poll.id, text: expect.stringContaining('✅ Second') });
  expect(f.texts().at(-1)).toBe('Chosen: {"Which plan?":"Second"}');
  expect(f.hub['polls'].size).toBe(0);
});

test('a Codex poll looks and answers exactly like the Claude poll of the same questions', async () => {
  const claude = fixture();
  const codex = fixture();
  const questions = [plan({ question: 'Which tasks?', multiSelect: true, options: [{ label: 'A', description: 'first' }, { label: 'B', description: '' }] }), plan()];
  // The Claude hook reaches the hub's askQuestion; the Codex tool reaches the same function with the turn it belongs to.
  const hook = claude.hub['askQuestion'](SESSION, questions as never, new AbortController().signal, 'toolu_1');
  codex.script(async c => JSON.stringify((await c.ask(questions)).answer));
  await codex.say('Ask both');
  await claude.settle();
  const shown = (f: typeof claude) => f.pollMessages().map(s => ({ text: s.text, labels: s.buttons!.flat().map(b => b.text) }));
  expect(shown(codex)).toEqual(shown(claude));
  expect(shown(codex)).toHaveLength(1);
  for (const f of [claude, codex]) {
    await f.press(f.buttonOf('1. A').data, f.pollMessages()[0].id);
    await f.press(f.buttonOf(en.pollDone).data, f.pollMessages()[0].id);
    await f.press(f.buttonOf('2. Second').data, f.pollMessages()[1].id);
  }
  const answers = { 'Which tasks?': 'A', 'Which plan?': 'Second' };
  expect(await hook).toEqual({ decision: 'allow', answers });
  expect(shown(codex)).toEqual(shown(claude));
  expect(codex.texts().at(-1)).toBe(JSON.stringify({ decision: 'allow', answers }));
});

test('a Codex poll takes the owner\'s own words as the answer', async () => {
  const f = fixture();
  let answer: any;
  f.script(async c => { answer = (await c.ask([plan()])).answer; return 'Understood'; });
  await f.say('Decide the plan');
  expect(f.pollMessages()).toHaveLength(1);
  await f.say('Neither: do the third thing');
  // The words wait for further parts of the answer, then go once the quiet window passes.
  await f.clock.advance(60_000);
  await f.settle();
  expect(answer).toEqual({ decision: 'allow', answers: { 'Which plan?': 'Neither: do the third thing' } });
  // The words answered the poll: no second turn was made from them.
  expect(f.host.turns).toBe(1);
});

test('cancelling a Codex poll tells the model the owner cancelled and keeps the turn going', async () => {
  const f = fixture();
  let result: any;
  f.script(async c => { result = await c.ask([plan()]); return 'Carrying on without an answer'; });
  await f.say('Decide the plan');
  const { data, messageId } = f.buttonOf(en.pollCancel);
  await f.press(data, messageId);
  expect(result.answer).toEqual({ decision: 'deny', reason: CANCEL_REASON });
  expect(f.edits.at(-1)?.text).toContain(en.pollCancelled);
  expect(f.texts().at(-1)).toBe('Carrying on without an answer');
  expect(f.host.turns).toBe(1);
});

test('several questions of a Codex poll come one at a time and are answered together', async () => {
  const f = fixture();
  let answer: any;
  f.script(async c => {
    answer = (await c.ask([plan({ question: 'Which plan?' }), plan({ header: 'Order', question: 'Which order?', options: [{ label: 'Early', description: '' }, { label: 'Late', description: '' }] })])).answer;
    return 'Both answered';
  });
  await f.say('Two decisions');
  expect(f.pollMessages().map(p => p.text.includes('Which plan?'))).toEqual([true]);
  let { data, messageId } = f.buttonOf('1. First');
  await f.press(data, messageId);
  expect(f.pollMessages()).toHaveLength(2);
  expect(f.pollMessages()[1].text).toContain('Which order?');
  ({ data, messageId } = f.buttonOf('2. Late'));
  await f.press(data, messageId);
  expect(answer).toEqual({ decision: 'allow', answers: { 'Which plan?': 'First', 'Which order?': 'Late' } });
  // The first question shows its answer, the second its own.
  expect(f.edits.map(e => e.text.includes('✅ First')).includes(true)).toBe(true);
  expect(f.texts().at(-1)).toBe('Both answered');
});

test('a multiple-choice Codex poll toggles options and answers with every checked label on Done', async () => {
  const f = fixture();
  let answer: any;
  f.script(async c => {
    answer = (await c.ask([plan({ question: 'Which tasks?', multiSelect: true, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }, { label: 'C', description: '' }] })])).answer;
    return 'Tasks chosen';
  });
  await f.say('Pick tasks');
  const poll = f.pollMessages()[0];
  expect(poll.buttons!.flat().map(b => b.text)).toContain(en.pollDone);
  // Done with nothing checked answers nothing.
  await f.press(f.buttonOf(en.pollDone).data, poll.id);
  expect(f.callbackAnswers.at(-1)).toBe(en.pollPickOne);
  expect(answer).toBeUndefined();
  await f.press(f.buttonOf('1. A').data, poll.id);
  await f.press(f.buttonOf('3. C').data, poll.id);
  await f.press(f.buttonOf('1. A').data, poll.id); // unchecked again
  await f.press(f.buttonOf('2. B').data, poll.id);
  expect(f.edits.at(-1)?.buttons?.flat().map(b => b.text)).toEqual(['1. A', '☑️ 2. B', '☑️ 3. C', en.pollDone, en.pollCustom, en.pollCancel]);
  await f.press(f.buttonOf(en.pollDone).data, poll.id);
  expect(answer).toEqual({ decision: 'allow', answers: { 'Which tasks?': 'B, C' } });
});

test('the native question request of the app-server is served by the same poll and answers under its own id', async () => {
  const f = fixture();
  let answers: any;
  f.script(async c => {
    answers = await c.native([{ id: 'choice', header: 'Plan', question: 'Which plan?', options: [{ label: 'First', description: 'a' }, { label: 'Second', description: 'b' }] },
      { id: 'when', header: 'Order', question: 'When?', options: [{ label: 'Now', description: '' }, { label: 'Later', description: '' }] }]);
    return 'Native answered';
  });
  await f.say('Ask natively');
  expect(f.pollMessages()[0]).toMatchObject({ topic: TOPIC, text: expect.stringContaining('Which plan?') });
  let { data, messageId } = f.buttonOf('2. Second');
  await f.press(data, messageId);
  ({ data, messageId } = f.buttonOf('1. Now'));
  await f.press(data, messageId);
  expect(answers).toEqual({ choice: { answers: ['Second'] }, when: { answers: ['Now'] } });
  expect(f.texts().at(-1)).toBe('Native answered');
});

test('a cancelled native question tells the model the owner cancelled instead of an empty answer', async () => {
  const f = fixture();
  let answers: any;
  f.script(async c => {
    answers = await c.native([{ id: 'choice', header: 'Plan', question: 'Which plan?', options: [{ label: 'First', description: 'a' }] }]);
    return 'Native cancelled';
  });
  await f.say('Ask natively');
  const { data, messageId } = f.buttonOf(en.pollCancel);
  await f.press(data, messageId);
  expect(answers).toEqual({ choice: { answers: [CANCEL_REASON] } });
});

test('a native question set with the same wording twice is refused to the model, never answered twice by one answer', async () => {
  const f = fixture();
  let answers: any;
  const same = { header: 'Plan', question: 'Which plan?', options: [{ label: 'First', description: '' }] };
  f.script(async c => { answers = await c.native([{ id: 'a', ...same }, { id: 'b', ...same }]); return 'refused'; });
  await f.say('Ask natively');
  expect(f.pollMessages()).toHaveLength(0);
  expect(Object.keys(answers)).toEqual(['a', 'b']);
  expect(answers.a.answers[0]).toContain('different wording');
});

// --- the explanation above the poll ---------------------------------------------------------------------------

test('the engineer\'s explanation is shown above its poll, once, and the final answer does not repeat it', async () => {
  const f = fixture();
  f.script(async c => {
    c.commentary('Two plans fit; the short one is cheaper.');
    await c.ask([plan()]);
    return 'Plan applied';
  });
  await f.say('Decide the plan');
  expect(f.texts()).toEqual(['Two plans fit; the short one is cheaper.', expect.stringContaining('Which plan?')]);
  const { data, messageId } = f.buttonOf('1. First');
  await f.press(data, messageId);
  expect(f.texts().filter(t => t.includes('Two plans fit'))).toHaveLength(1);
  expect(f.texts().at(-1)).toBe('Plan applied');
  expect(f.sent.map(s => s.text.split('\n')[0])).toEqual(['Two plans fit; the short one is cheaper.', 'Plan', 'Plan applied']);
});

// --- a poll belongs to its turn and its topic ----------------------------------------------------------------

test('a poll asked outside an owner turn is refused and shows nothing', async () => {
  const f = fixture();
  let late: Parameters<Parameters<typeof f.script>[0]>[0] | undefined;
  f.script(async c => { late = c; return 'first turn answer'; });
  await f.say('First turn');
  // The turn is over: the conversation and its token are still there, but there is no turn to ask for.
  const refused = await late!.ask([plan()]);
  expect(refused.isError).toBe(true);
  expect(refused.text).toBe('No active Telegram turn.');
  expect(f.pollMessages()).toHaveLength(0);
  expect(f.hub['polls'].size).toBe(0);
  // A caller without a conversation's token is not heard at all.
  const stranger = await f.hub['codexFilesRequest'](new Request('http://127.0.0.1/engineer/files', { method: 'POST', headers: { Authorization: 'Bearer unknown' }, body: '{}' }));
  expect(stranger.status).toBe(401);
});

test('a poll is closed when its turn is stopped, and its old buttons are rejected', async () => {
  const f = fixture();
  let result: any; let failure: any;
  f.script(async c => { try { result = await c.ask([plan()]); } catch (error) { failure = error; throw error; } return 'never'; });
  await f.say('Decide the plan');
  const poll = f.pollMessages()[0];
  const { data } = f.buttonOf('1. First');
  await f.say('/stop');
  expect(f.hub['polls'].size).toBe(0);
  expect(f.edits.some(e => e.id === poll.id)).toBe(true);
  await f.press(data, poll.id);
  expect(f.callbackAnswers.at(-1)).toBe(en.pollStale);
  expect(f.removedKeyboards).toContain(poll.id);
  // The stopped turn is gone: nothing was answered to the model, no new turn started.
  expect(result?.answer?.decision ?? failure).not.toBe('allow');
  expect(f.host.turns).toBe(1);
  expect(f.hub['store'].get(SESSION)?.codexPollAnswers).toBeUndefined();
});

test('a poll still open when its turn ends is closed with the turn, and its buttons are rejected', async () => {
  const f = fixture();
  let result: Promise<unknown> | undefined;
  f.script(async c => { result = c.ask([plan()]); await f.settle(); return 'The turn ended without waiting'; });
  await f.say('Decide the plan');
  const poll = f.pollMessages()[0];
  expect(poll).toBeDefined();
  await f.settle();
  expect(f.hub['polls'].size).toBe(0);
  await result;
  await f.press(f.buttonOf('1. First').data, poll.id);
  expect(f.callbackAnswers.at(-1)).toBe(en.pollStale);
  expect(f.removedKeyboards).toContain(poll.id);
  expect(f.host.turns).toBe(1);
});

test('a poll of an earlier turn cannot be answered by its buttons once a later turn asks again', async () => {
  const f = fixture();
  const answers: any[] = [];
  f.script(async c => {
    const r = await c.ask([plan({ question: `Question of ${c.text}` })]);
    answers.push(r.answer);
    return `Done ${c.text}`;
  });
  await f.say('first');
  const first = f.pollMessages()[0];
  const firstButton = f.buttonOf('1. First').data;
  await f.press(firstButton, first.id);
  expect(answers).toHaveLength(1);
  await f.say('second');
  const second = f.pollMessages()[1];
  expect(second.text).toContain('Question of second');
  // The first poll's button is dead and does not answer the second poll.
  await f.press(firstButton, first.id);
  expect(f.callbackAnswers.at(-1)).toBe(en.pollStale);
  expect(answers).toHaveLength(1);
  expect(f.hub['polls'].size).toBe(1);
});

test('a button from another chat or another person does not answer the poll', async () => {
  const f = fixture();
  let answer: any;
  f.script(async c => { answer = (await c.ask([plan()])).answer; return 'ok'; });
  await f.say('Decide the plan');
  const { data, messageId } = f.buttonOf('1. First');
  await f.press(data, messageId, '-2002');
  await f.press(data, messageId, '-1001', '9999');
  expect(answer).toBeUndefined();
  expect(f.hub['polls'].size).toBe(1);
  await f.press(data, messageId);
  expect(answer).toEqual({ decision: 'allow', answers: { 'Which plan?': 'First' } });
});

test('words typed in another topic do not answer the poll of this one', async () => {
  const f = fixture();
  let answer: any;
  f.script(async c => { if (!c.text.includes('Decide')) return 'plain'; answer = (await c.ask([plan()])).answer; return 'ok'; });
  await f.say('Decide the plan');
  await f.say('An answer meant for somebody else', OTHER_TOPIC);
  await f.clock.advance(60_000);
  await f.settle();
  // It went to the other topic's own engineer as a message of its own, not into this poll.
  expect(answer).toBeUndefined();
  expect(f.hub['polls'].size).toBe(1);
  expect(f.hub['pollsOf'](OTHER_SESSION)).toHaveLength(0);
  expect(f.sent.filter(s => s.topic === OTHER_TOPIC).map(s => s.text)).toEqual(['plain']);
});

test('the owner cannot switch the engineer while a poll is open, and the poll keeps its turn', async () => {
  const f = fixture();
  let answer: any;
  f.script(async c => { answer = (await c.ask([plan()])).answer; return 'ok'; });
  await f.say('Decide the plan');
  await f.say('/raf engineer claude');
  await f.settle();
  expect(f.texts().some(t => t === en.engineerBusy)).toBe(true);
  expect(f.hub['polls'].size).toBe(1);
  const { data, messageId } = f.buttonOf('1. First');
  await f.press(data, messageId);
  expect(answer).toEqual({ decision: 'allow', answers: { 'Which plan?': 'First' } });
});

test('a "!" message cancels the open Codex poll and reaches the engineer as an ordinary message', async () => {
  const f = fixture();
  const results: any[] = []; const texts: string[] = [];
  f.script(async c => { texts.push(c.text); if (texts.length === 1) results.push((await c.ask([plan()])).answer); return `answer ${texts.length}`; });
  await f.say('Decide the plan');
  const poll = f.pollMessages()[0];
  await f.say('!Never mind, summarize instead');
  expect(results).toEqual([{ decision: 'deny', reason: CANCEL_REASON }]);
  expect(texts[1]).toContain('Never mind, summarize instead');
  expect(f.hub['polls'].size).toBe(0);
  await f.press(f.buttonOf('1. First', poll).data, poll.id);
  expect(f.callbackAnswers.at(-1)).toBe(en.pollStale);
});
