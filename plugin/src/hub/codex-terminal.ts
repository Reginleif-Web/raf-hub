import type { TerminalSnapshot } from "./terminal-relay.ts";

// The /terminal screen of a Codex topic. The app-server has no terminal screen to attach to (a second client on the
// thread would be a second owner of the conversation), so the screen is built from what the hub itself holds for the
// session: the tail of the command output of the running turn and the question Codex waits on (the hub's open poll,
// the only server request the hub accepts; tool approvals stay off). The keys of the Claude terminal map onto that
// question, so the owner uses the same buttons, and nothing is ever typed into a process the hub does not own.

export type CodexTerminalQuestion = {
  key: string;
  index: number;
  total: number;
  header: string;
  question: string;
  options: readonly { label: string; description?: string }[];
};

export type CodexTerminalState = {
  // A live app-server connection exists for the session.
  connected: boolean;
  active: boolean;
  output: string;
  question?: CodexTerminalQuestion | undefined;
};

export type CodexTerminalDeps = {
  state(session: string): CodexTerminalState;
  // Each one acts on the question named by key and index only: when the question has moved on they throw.
  answer(session: string, key: string, index: number, answer: string): Promise<void>;
  cancel(session: string, key: string, index: number): Promise<void>;
  interrupt(session: string): Promise<void>;
};

export type CodexTerminalInput = { generation: string; revision: number; key?: string; text?: string };

const GENERATION = "codex";
// The question must stay in view when the relay keeps the end of a long screen: command output is cut first.
const OUTPUT_CHARS = 1500;
const STALE = "Screen changed; use /terminal";
const NOT_WAITING = "Codex is not waiting for an answer; write to the topic to send it a message";

export const CODEX_TERMINAL_TITLE = "Codex";
export const CODEX_TERMINAL_HINT = "\n\n↑ ↓ choose, Enter answers, Esc cancels the question, Ctrl+C interrupts the turn. Text button → /terminal text <answer> answers with your words. /terminal refreshes the screen.";

export class CodexTerminalSurface {
  private views = new Map<string, { signature: string; revision: number; cursor: number; question: string }>();
  constructor(private deps: CodexTerminalDeps) {}

  // The relay's `request`: no input reads the screen, an input presses one key against the screen it came from.
  request = async (session: string, input?: CodexTerminalInput): Promise<TerminalSnapshot> => {
    if (!input) return this.snapshot(session);
    const before = this.snapshot(session);
    if (input.generation !== GENERATION || input.revision !== before.revision) throw new Error(STALE);
    const state = this.deps.state(session);
    const question = state.question;
    const view = this.views.get(session)!;
    if (input.text !== undefined) {
      if (!question) throw new Error(NOT_WAITING);
      await this.deps.answer(session, question.key, question.index, input.text);
      return this.snapshot(session);
    }
    switch (input.key) {
      case "up":
      case "down":
      case "tab": {
        if (!question || !question.options.length) throw new Error(NOT_WAITING);
        const last = question.options.length - 1;
        view.cursor = input.key === "up" ? Math.max(0, view.cursor - 1)
          : input.key === "down" ? Math.min(last, view.cursor + 1)
          : view.cursor >= last ? 0 : view.cursor + 1;
        break;
      }
      case "enter": {
        if (!question) throw new Error(NOT_WAITING);
        const option = question.options[view.cursor];
        if (!option) throw new Error("This question has no options; press Text and answer with your words");
        await this.deps.answer(session, question.key, question.index, option.label);
        break;
      }
      case "escape":
        if (!question) throw new Error(NOT_WAITING);
        await this.deps.cancel(session, question.key, question.index);
        break;
      case "interrupt":
        if (!state.active && !question) throw new Error("Codex is idle; nothing to interrupt");
        await this.deps.interrupt(session);
        break;
      // Arrows sideways and Backspace have nothing to move or erase in a list of options.
      case "left":
      case "right":
      case "backspace":
        break;
      default:
        throw new Error(STALE);
    }
    return this.snapshot(session);
  };

  // The revision moves with what a key acts on (the question and the highlighted option), never with command
  // output, so a button stays valid while output streams and goes stale the moment its question is gone.
  private snapshot(session: string): TerminalSnapshot {
    const state = this.deps.state(session);
    const question = state.question;
    const identity = question ? `${question.key}:${question.index}` : "";
    let view = this.views.get(session);
    if (!view || view.question !== identity) view = { signature: "", revision: (view?.revision ?? 0) + 1, cursor: 0, question: identity };
    this.views.set(session, view);
    const signature = `${identity}:${view.cursor}`;
    if (view.signature && view.signature !== signature) view.revision++;
    view.signature = signature;
    return { session, generation: GENERATION, revision: view.revision, screen: this.screen(state, view.cursor), recoveries: 0,
      status: state.connected || state.active || question ? "running" : "exited" };
  }

  private screen(state: CodexTerminalState, cursor: number): string {
    const lines: string[] = [state.active ? "Codex is working." : state.connected ? "Codex is idle." : "Codex is not running. Start it with /run."];
    const output = state.output.trim().slice(-OUTPUT_CHARS);
    if (output) lines.push("", output);
    const q = state.question;
    if (q) {
      lines.push("", `Codex waits for your answer${q.total > 1 ? ` (${q.index + 1} of ${q.total})` : ""}`);
      if (q.header) lines.push(q.header);
      lines.push(q.question);
      q.options.forEach((option, n) => lines.push(`${n === cursor ? "›" : " "} ${n + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`));
      if (!q.options.length) lines.push("(no options: press Text and answer with your words)");
    } else if (state.connected || state.active) lines.push("", "Codex waits for no answer.");
    return lines.join("\n");
  }
}
