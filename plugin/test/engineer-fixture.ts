// A hub driven with its real EngineerRouter, its real question handler and its real MCP route, over a scripted
// stand-in for the Codex app-server conversation. The script plays what the model and the app-server do inside a
// turn (an explanation, a poll through the Telegram tool or through the native question request); everything the
// owner sees and presses goes through the hub's own update handler. No process is started and no model is called.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hub, type HubOptions } from '../src/hub/hub.ts';
import type { CodexConversationOptions, CodexOwnerRequest, CodexQuestionAnswers, CodexTurnReport } from '../src/hub/codex-conversation.ts';
import type { EngineerConversation } from '../src/hub/engineer-router.ts';
import type { RigInvocation } from '../src/hub/rig.ts';
import { platformFor } from '../src/shared/platform.ts';
import { buttonPress } from './fake-telegram.ts';
import { memLogger, offlineApi, tempDir } from './helpers.ts';
import { manualClock, turn } from './manual-clock.ts';

export const SESSION = '33333333-3333-4333-8333-333333333333';
export const OTHER_SESSION = '44444444-4444-4444-8444-444444444444';
export const TOPIC = 12;
export const OTHER_TOPIC = 13;
export const OWNER = 1234;
/** The hub's quiet window of a message batch (the hub's own default, written out so the tests do not depend on it). */
export const QUIET_MS = 1000;

export type AskOption = { label: string; description: string };
export type AskQuestion = { header: string; question: string; multiSelect?: boolean; options: AskOption[] };
export type Sent = { id: number; topic: number | undefined; text: string; buttons: { text: string; data: string }[][] | undefined };
export type Edit = { id: number; text: string; buttons: { text: string; data: string }[][] | undefined };

/** What a scripted turn can do: what the model does around a tool call, and what the app-server relays. */
export type TurnContext = {
  text: string;
  turnId: string;
  signal: AbortSignal;
  /** A message of the model with phase "commentary", which the app-server reports as soon as it is complete. */
  commentary(text: string): void;
  /** An action of the turn that the reviewer is shown (a command, a tool call). */
  item(item: Record<string, unknown>): void;
  /** The model calls the RAF Telegram tool tg_ask_user; resolves with the MCP result. */
  ask(questions: AskQuestion[]): Promise<{ isError?: boolean; text: string; answer?: any }>;
  /** The model calls the RAF Telegram tool tg_send_file; resolves with the MCP result. */
  sendFiles(paths: string[], caption?: string): Promise<{ isError?: boolean; text: string }>;
  /** The app-server forwards its native question request to the client. */
  native(questions: { id: string; header: string; question: string; options: AskOption[] }[]): Promise<CodexQuestionAnswers>;
};
export type Script = (context: TurnContext) => Promise<string>;

class ScriptedCodex implements EngineerConversation {
  private active?: AbortController;
  private closed = false;
  constructor(private readonly options: CodexConversationOptions, private readonly host: { script: Script; hub: () => Hub; turns: number; images: (readonly string[])[]; conversations: ScriptedCodex[]; startGate?: Promise<void> | undefined }) {}
  async start(): Promise<string> { await this.host.startGate; return 'thread-1'; }
  async turn(text: string, images?: readonly string[], report?: (turn: CodexTurnReport) => void, commentary?: (itemId: string, text: string) => void): Promise<string> {
    if (this.closed) throw new Error('Codex conversation is not connected');
    const abort = new AbortController();
    this.active = abort;
    const turnId = `turn-${++this.host.turns}`;
    this.host.images.push(images ?? []);
    const items: Record<string, unknown>[] = [];
    let commentaries = 0;
    const mcp = this.options.telegramMcp;
    const context: TurnContext = {
      text, turnId, signal: abort.signal,
      commentary: message => {
        const item = { type: 'agentMessage', id: `${turnId}-commentary-${++commentaries}`, phase: 'commentary', text: message };
        items.push(item);
        commentary?.(item.id, message);
      },
      item: item => { items.push(item); },
      ask: async questions => {
        const response = await this.host.hub()['codexFilesRequest'](new Request('http://127.0.0.1/engineer/files', {
          method: 'POST', signal: abort.signal,
          headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...mcp?.http_headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tg_ask_user', arguments: { questions } } }),
        }));
        const result = (await response.json()).result;
        const body = result.content?.[0]?.text as string;
        let answer: unknown;
        if (!result.isError) { try { answer = JSON.parse(body); } catch { /* not JSON */ } }
        return { ...(result.isError ? { isError: true } : {}), text: body, answer };
      },
      sendFiles: async (paths, caption) => {
        const response = await this.host.hub()['codexFilesRequest'](new Request('http://127.0.0.1/engineer/files', {
          method: 'POST', signal: abort.signal,
          headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...mcp?.http_headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tg_send_file', arguments: { paths, ...(caption ? { caption } : {}) } } }),
        }));
        const result = (await response.json()).result;
        return { ...(result.isError ? { isError: true } : {}), text: result.content?.[0]?.text as string };
      },
      native: async questions => {
        const request: CodexOwnerRequest = { requestId: `request-${++commentaries}`, method: 'item/tool/requestUserInput', threadId: 'thread-1', turnId, params: { questions }, signal: abort.signal };
        return this.options.onQuestion!(request);
      },
    };
    const interrupted = new Promise<never>((_, reject) => abort.signal.addEventListener('abort', () => reject(new Error('Codex turn interrupted')), { once: true }));
    interrupted.catch(() => {});
    try {
      const answer = await Promise.race([this.host.script(context), interrupted]);
      report?.({ threadId: 'thread-1', turnId, items });
      return answer;
    } finally { if (this.active === abort) this.active = undefined; /* a tool call still open when the turn ends is not cancelled by the app-server's turn end */ }
  }
  async interrupt(): Promise<void> { this.active?.abort(); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.active?.abort();
    this.options.onClose?.();
  }
  busy(): boolean { return this.active !== undefined; }
}

export type EngineerFixtureOptions = { provider?: 'claude' | 'codex'; reflection?: boolean };

export function engineerFixture(options: EngineerFixtureOptions = {}) {
  const dir = tempDir();
  const clock = manualClock();
  const sessionsFile = join(dir, 'sessions.json');
  const record = (topicId: number) => ({ topicId, title: 'project', project: 'project', enabled: true, cwd: dir });
  writeFileSync(sessionsFile, JSON.stringify({ [SESSION]: record(TOPIC), [OTHER_SESSION]: record(OTHER_TOPIC) }));
  const setProvider = (provider: 'claude' | 'codex') => writeFileSync(join(dir, 'chief-engineer.json'), JSON.stringify({ version: 1, provider }));
  setProvider(options.provider ?? 'codex');
  const rigCalls: RigInvocation[] = [];
  const reflections: { stdin: unknown; signal: AbortSignal | undefined }[] = [];
  const host = {
    script: (async () => 'answer') as Script,
    reflect: (async () => ({ code: 0, stdout: '', stderr: '' })) as (input: any, signal: AbortSignal | undefined) => Promise<{ code: number; stdout: string; stderr: string }>,
    turns: 0,
    /** The image paths each turn was given, in turn order. */
    images: [] as (readonly string[])[],
    /** Answers a `raf` call before the fixture's own handling (the Claude session calls: stop, run); undefined passes it on. */
    rig: undefined as ((invocation: RigInvocation) => { code: number; stdout: string; stderr: string } | undefined | Promise<{ code: number; stdout: string; stderr: string } | undefined>) | undefined,
    conversations: [] as ScriptedCodex[],
    hub: () => hub,
    /** While set, a conversation that is starting waits for it (the connection is not ready yet). */
    startGate: undefined as Promise<void> | undefined,
  };
  /** What the hub queued for Telegram and when the judge ran, in order. */
  const events: string[] = [];
  if (options.reflection !== undefined) writeReflectionState(dir, options.reflection);
  let nextId = 100;
  const sent: Sent[] = [];
  const edits: Edit[] = [];
  const callbackAnswers: (string | undefined)[] = [];
  const removedKeyboards: number[] = [];
  const api = offlineApi();
  api.sendMessage = async (_chat, topic, text, _silent, _entities, buttons) => {
    const id = nextId++;
    sent.push({ id, topic, text, buttons: buttons as Sent['buttons'] });
    return { message_id: id };
  };
  api.editMessageText = async (_chat, id, text, _entities, buttons) => { edits.push({ id, text, buttons: buttons as Edit['buttons'] }); return {}; };
  api.answerCallbackQuery = async (_id, text) => { callbackAnswers.push(text); return true; };
  api.removeKeyboard = async (_chat, id) => { removedKeyboards.push(id); return true; };
  const hubOptions = {
    port: 0, sessionsFile, outboxFile: join(dir, 'outbox.json'), filesDir: join(dir, 'files'), inboxDir: join(dir, 'inbox'),
    api, config: () => ({ groupId: '-1001', allowFrom: [String(OWNER)], turnEndChime: '' }), idleMs: 0, timers: clock, readyDelayMs: 0, batchQuietMs: QUIET_MS, batchMaxMs: 10 * QUIET_MS, platform: platformFor('linux'),
    log: memLogger(), onExit() {}, rigDir: dir, hubCommit: () => 'invented-commit', repository: dir,
    findRig: () => '/bin/raf',
    runRig: async (invocation: RigInvocation, signal?: AbortSignal) => {
      rigCalls.push(invocation);
      if (invocation.argv.includes('--codex-telegram')) {
        const input = JSON.parse(invocation.stdin ?? '{}');
        reflections.push({ stdin: input, signal });
        events.push('judge');
        return host.reflect(input, signal);
      }
      const handled = await host.rig?.(invocation);
      if (handled) return handled;
      const at = invocation.argv.indexOf('engineer');
      const next = invocation.argv[at + 1];
      if (at >= 0 && (next === 'codex' || next === 'claude')) setProvider(next);
      return { code: 0, stdout: JSON.stringify({ version: 1, provider: next === 'codex' || next === 'claude' ? next : 'codex' }), stderr: '' };
    },
    codexConversation: (conversationOptions: CodexConversationOptions) => {
      const conversation = new ScriptedCodex(conversationOptions, host);
      host.conversations.push(conversation);
      return conversation;
    },
  } as unknown as HubOptions;
  const hubs: Hub[] = [];
  let hub!: Hub;
  const startHub = (): Hub => {
    const created = new Hub(hubOptions);
    created['running'] = true;
    const enqueue = created['enqueue'].bind(created);
    created['enqueue'] = ((sessionId: string, sourceId: string, ...rest: unknown[]) => { events.push(`enqueue:${sourceId}`); return (enqueue as (...args: unknown[]) => void)(sessionId, sourceId, ...rest); }) as never;
    hubs.push(created);
    hub = created;
    return created;
  };
  /** The hub process dies: nothing is cleaned up, no pending work is finished or settled. */
  const crash = () => {
    for (const review of hub['codexReviews'].values()) review.abort();
    hub['running'] = false;
    hub['engineers']?.close();
  };
  startHub();
  const message = (text: string, topic = TOPIC, from = OWNER) => ({ message_id: nextId++, date: 1, chat: { id: -1001, type: 'supergroup' as const }, from: { id: from, is_bot: false, first_name: 'owner' }, message_thread_id: topic, is_topic_message: true as const, text });
  /** Lets everything that can run without a wall-clock wait run. */
  const settle = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await turn(); };
  /** The owner sends a message; nothing waits for the quiet window of the hub's message batch. */
  const post = async (text: string, topic = TOPIC) => {
    const owner = message(text, topic);
    await hub['processUpdate'](api, { update_id: owner.message_id, message: owner });
    await settle();
    return owner;
  };
  /** The owner sends a message and no other one follows: the quiet window of the batch passes. */
  const say = async (text: string, topic = TOPIC) => {
    const owner = await post(text, topic);
    await clock.advance(QUIET_MS);
    await settle();
    return owner;
  };
  const press = async (data: string, messageId: number, chatId = '-1001', fromId = String(OWNER)) => {
    await hub['processUpdate'](api, buttonPress({ chatId, fromId, messageId, data }));
    await settle();
  };
  /** The button of the newest poll message with this label (or the label's number prefix). */
  const buttonOf = (label: string, from = sent.filter(s => s.buttons).at(-1)): { data: string; messageId: number } => {
    const button = from?.buttons?.flat().find(b => b.text.includes(label));
    if (!from || !button) throw new Error(`no button "${label}" on the newest poll message`);
    return { data: button.data, messageId: from.id };
  };
  const pollMessages = () => sent.filter(s => s.buttons);
  const cleanup = () => {
    for (const created of hubs) { created['running'] = false; try { created['engineers']?.close(); } catch { /* closed */ } }
    clock.dispose();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir, clock, api, host, events, crash, sent, edits, callbackAnswers, removedKeyboards, rigCalls, reflections, message, post, say, press, buttonOf, pollMessages, settle, cleanup, setProvider,
    get hub() { return hub; },
    startHub,
    script: (script: Script) => { host.script = script; },
    reflect: (reflect: typeof host.reflect) => { host.reflect = reflect; },
    store: () => hub['store'],
    texts: () => sent.map(s => s.text),
  };
}

/** The installed-RAF state the hub reads to run its reflection hook, as codex-reflection.test.ts builds it. */
export function writeReflectionState(dir: string, enabled: boolean): void {
  const repo = join(dir, 'raf checkout');
  const python = join(dir, 'python');
  const script = join(repo, 'features', 'reflection', 'hooks', 'reflect.py');
  const record = JSON.stringify({ value: { type: 'command', command: python, args: ['-X', 'utf8', script], asyncRewake: true } });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ paths: { repo }, features: { reflection: enabled }, records: { 'setting:reflection:hook:Stop::reflect.py': record } }));
}
