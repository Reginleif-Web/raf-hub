// One owner topic, two chief engineers, one set of scenarios. The hub is the real one (real EngineerRouter, session
// store, terminal inbox, outbox, polls, switch); the engineers are the stand-ins that play what a provider does:
//   Codex  - the scripted app-server conversation of engineer-fixture.ts (a turn per owner message, tools over MCP);
//   Claude - a fake plugin window (inbound message, `seen`, `busy`, the agent's text and files sent back to the hub,
//            AskUserQuestion through the hub's own question handler).
// A scenario is written once against `Tools` (what an engineer can do inside its turn) and run for both. Neither
// engineer starts a process or calls a model.
import { appendFileSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { HubToPlugin } from '../src/shared/protocol.ts';
import type { Hub } from '../src/hub/hub.ts';
import { PluginCore } from '../src/plugin/plugin.ts';
import { engineerFixture, OWNER, SESSION, TOPIC, type AskQuestion } from './engineer-fixture.ts';
import { tempDir } from './helpers.ts';

export type Provider = 'claude' | 'codex';
export const PROVIDERS = ['claude', 'codex'] as const;
export const otherOf = (provider: Provider): Provider => provider === 'claude' ? 'codex' : 'claude';

export type Decision = { decision: 'allow'; answers: Record<string, string> } | { decision: 'deny'; reason: string };
/** What an engineer does inside one turn, the same for both providers. */
export type Tools = {
  provider: Provider;
  text: string;
  images: readonly string[];
  /** Aborted when the turn is stopped or its connection is lost. */
  signal: AbortSignal;
  ask(questions: AskQuestion[]): Promise<Decision>;
  /** Attach a file to the topic; resolves to whether the hub refused it. */
  sendFile(path: string, caption?: string): Promise<{ refused: boolean }>;
  /** A turn that is still working until it is stopped. */
  hang(): Promise<string>;
};
export type Behavior = (tools: Tools) => Promise<string>;
export type Taken = { provider: Provider; text: string; images: readonly string[] };
export type Attached = { topic: number | undefined; name: string; kind: string; caption: string };

export function matrixFixture(start: Provider) {
  const f = engineerFixture({ provider: start });
  // The project of the session is a folder of its own: the hub's state files (the fixture's folder) are not in it.
  const project = tempDir('project-');
  f.store().patch(SESSION, { cwd: project });
  /** A readable folder that is neither the project nor the hub's state. */
  const elsewhere = tempDir('elsewhere-');
  const taken: Taken[] = [];
  /** Turns that really started, in order (a message handed to a window that never read it is taken but starts no turn). */
  const runs: Taken[] = [];
  const stopped: Provider[] = [];
  const attached: Attached[] = [];
  let behavior: Behavior = async () => 'Done';
  let sequence = 0;
  f.api.sendFiles = async (_chat, topic, files, caption) => { for (const file of files) attached.push({ topic, name: file.name, kind: file.kind, caption }); };

  // --- the Codex engineer: the scripted conversation of engineer-fixture ---
  f.script(async c => {
    const images = f.host.images.at(-1) ?? [];
    taken.push({ provider: 'codex', text: c.text, images });
    runs.push({ provider: 'codex', text: c.text, images });
    c.signal.addEventListener('abort', () => stopped.push('codex'), { once: true });
    return behavior({
      provider: 'codex', text: c.text, images, signal: c.signal,
      ask: async questions => {
        const result = await c.ask(questions);
        if (result.isError) throw new Error(result.text);
        return result.answer as Decision;
      },
      sendFile: async (path, caption) => ({ refused: Boolean((await c.sendFiles([path], caption)).isError) }),
      hang: () => new Promise<string>(() => {}),
    });
  });

  // --- the Claude engineer: a window of the plugin ---
  const hubMessages: HubToPlugin[] = [];
  const claude = {
    ws: undefined as any,
    windows: 0,
    /** The window reports `seen` for the messages it reads; off, it dies before it reads them. */
    reads: true,
    /** Off, the window writes what it read to its transcript but dies before it reports `seen`. */
    reports: true,
    turn: undefined as AbortController | undefined,
    // The window is a process of its own: it lives on when the hub restarts and reconnects to the new hub.
    connect(hub: Hub = f.hub) {
      const ws: any = { data: { sessionId: SESSION, windowKey: `window-${++claude.windows}`, reportsSeen: true }, send: (raw: string) => { onHub(ws, JSON.parse(raw) as HubToPlugin); return 1; } };
      claude.ws = ws;
      hub['conns'].add(ws);
      hub['launched'](ws, SESSION);
      return ws;
    },
    /** The connection to the hub is lost (the window may live on). */
    drop(hub: Hub = f.hub) {
      const ws = claude.ws;
      if (!ws) return;
      hub['conns'].delete(ws);
      hub['onClose'](ws);
      claude.ws = undefined;
    },
    /** The process is gone: its turn dies with it. */
    die(hub: Hub = f.hub) { claude.turn?.abort(); claude.drop(hub); },
  };
  const toHub = (message: object) => { if (claude.ws) f.hub['dispatch'](claude.ws, message as never); };
  function onHub(ws: any, message: HubToPlugin): void {
    hubMessages.push(message);
    if (message.type !== 'inbound') return;
    const ids = (message.meta.message_ids ?? message.meta.message_id ?? '').split(',').filter(Boolean).map(Number);
    const images = message.meta.image_path ? [message.meta.image_path] : [];
    taken.push({ provider: 'claude', text: message.content, images });
    if (!claude.reads) return;
    queueMicrotask(() => void run(ws, message.content, images, ids));
  }
  // What a Claude window writes of its conversation, which a switch to Codex carries over as history.
  const transcript = join(f.dir, `${SESSION}.jsonl`);
  const record = (type: 'user' | 'assistant', text: string) => {
    // The file exists only once the window has written to it, as a real transcript does.
    if (f.store().get(SESSION)?.transcript !== transcript) f.store().patch(SESSION, { transcript });
    appendFileSync(transcript, `${JSON.stringify({ type, message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] } })}\n`);
  };
  // The record Claude Code writes of a channel message: the plugin takes the ids in it as the agent having the message.
  const recordChannel = (ids: number[]) => {
    if (f.store().get(SESSION)?.transcript !== transcript) f.store().patch(SESSION, { transcript });
    const tag = `<channel source="plugin:telegram-hub:telegram-hub" chat_id="-1001" message_id="${ids[0]}" message_ids="${ids.join(',')}">message</channel>`;
    const origin = { kind: 'channel', server: 'plugin:telegram-hub:telegram-hub' };
    appendFileSync(transcript, `${JSON.stringify({ type: 'user', isMeta: true, origin, message: { role: 'user', content: tag } })}\n`);
  };
  async function run(_ws: any, text: string, images: readonly string[], ids: number[]): Promise<void> {
    runs.push({ provider: 'claude', text, images });
    record('user', text);
    recordChannel(ids);
    const turn = new AbortController();
    claude.turn = turn;
    if (claude.reports) toHub({ type: 'seen', messageIds: ids });
    toHub({ type: 'busy', busy: true });
    turn.signal.addEventListener('abort', () => stopped.push('claude'), { once: true });
    let answer: string | undefined;
    try {
      answer = await behavior({
        provider: 'claude', text, images, signal: turn.signal,
        ask: async questions => await f.hub['askQuestion'](SESSION, questions as never, turn.signal, `toolu_${++sequence}`) as Decision,
        sendFile: async (path, caption) => {
          // The plugin's own check of what it may send, as the agent's tg_send_file call runs it.
          try { (PluginCore.prototype as any).sendable.call({ cwd: project, opts: { stateDir: f.dir } }, path); }
          catch { return { refused: true }; }
          const id = `files-${++sequence}`;
          // The plugin copies the file into the hub's files directory before it asks the hub to send it.
          const dir = join(f.dir, 'files', id);
          mkdirSync(dir, { recursive: true });
          const name = path.split(/[\\/]/).pop()!;
          copyFileSync(path, join(dir, name));
          const before = hubMessages.length;
          toHub({ type: 'sendFiles', id, sessionId: SESSION, files: [{ path: join(dir, name), name, size: 1 }], caption: caption ?? '', notify: false });
          await f.settle();
          return { refused: hubMessages.slice(before).some(m => m.type === 'filesSent' && m.id === id && m.error !== undefined) };
        },
        hang: () => new Promise<string>(() => {}),
      });
    } finally { if (claude.turn === turn) claude.turn = undefined; }
    if (turn.signal.aborted || answer === undefined) return;
    record('assistant', answer);
    toHub({ type: 'send', id: `reply-${++sequence}`, sessionId: SESSION, text: answer, notify: true });
    toHub({ type: 'busy', busy: false });
  }
  claude.connect();

  // --- the owner ---
  const inboxFile = join(f.dir, 'terminal-inbox.json');
  void inboxFile;
  const say = async (text: string) => {
    const owner = await f.say(text);
    // The quiet window of a Claude batch passes on the manual clock.
    await f.clock.advance(60_000);
    await f.settle();
    return owner;
  };
  const sayPhoto = async (caption: string, path: string) => {
    f.api.downloadFile = async () => path;
    const { text: _text, ...envelope } = f.message('');
    const owner = { ...envelope, caption, photo: [{ file_id: 'photo', file_unique_id: 'unique', width: 100, height: 100 }] };
    await f.hub['processUpdate'](f.api, { update_id: owner.message_id, message: owner });
    await f.clock.advance(60_000);
    await f.settle();
    return owner;
  };
  const write = (path: string, contents: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, contents); return path; };
  /** A file of the project. */
  const file = (name: string, contents = 'image fixture') => write(join(project, name), contents);
  /** A file the session's process can read, outside the project and outside the hub's state. */
  const outside = (name: string, contents = 'outside fixture') => write(join(elsewhere, name), contents);
  /** A file of the hub's own state (its sessions, its token). */
  const state = (name: string, contents = '{}') => write(join(f.dir, name), contents);
  /** A directory link inside the project to a folder outside it; the link has no dangerous name of its own. */
  const link = (name: string, target: string) => { const path = join(project, name); symlinkSync(target, path, 'junction'); return path; };
  /** Everything the owner can read in the topic, the edits of a message included, in the order it was shown. */
  const visible = () => [...f.texts(), ...f.edits.map(edit => edit.text)];
  const selected = () => f.hub['engineers']!.provider();
  /** A hub process dies and starts again; the Claude window lives on and reconnects, Codex resumes what it owes. */
  const restart = async () => {
    const window = claude.ws;
    if (window) { f.hub['conns'].delete(window); claude.ws = undefined; }
    f.crash();
    const hub = f.startHub();
    if (window) claude.connect(hub);
    await hub['resumeCodexInbox'](f.api);
    await hub['resumeCodexReviews']();
    await f.clock.advance(60_000);
    await f.settle();
    return hub;
  };
  return {
    f, claude, taken, runs, stopped, attached, hubMessages, say, sayPhoto, file, outside, state, link, project, elsewhere, visible, selected, restart, OWNER, TOPIC,
    /** The connection between the hub and the engineer is lost: the Claude window dies (its turn with it), the Codex connection is released. */
    loseConnection: () => { claude.die(); f.hub['engineers']!.disconnect(); },
    /** The Claude window connects again; Codex reconnects with its next turn. */
    reconnect: async () => { if (!claude.ws) claude.connect(); await f.clock.advance(60_000); await f.settle(); },
    behave: (next: Behavior) => { behavior = next; },
    takenBy: (provider: Provider) => taken.filter(t => t.provider === provider),
  };
}
export type Matrix = ReturnType<typeof matrixFixture>;
