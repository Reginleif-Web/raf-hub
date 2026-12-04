import { COMMANDS, promptState } from './state.mjs';

// How long a command may wait for the session to become free. The same ten minutes Rig allows a queued
// compaction (RIG_COMPACT_LIMIT_MS in plugin/src/hub/rig-session.ts): a turn that runs longer is not "free soon".
export const COMMAND_WAIT_MS = 10 * 60 * 1000;
// The idle prompt must hold this long before anything is typed. A working turn redraws its spinner about every
// 130 ms (median; 280 ms the longest gap in a 20 s observation of a live session) and shows "esc to interrupt"
// in each frame, so twice the longest gap rules out a single idle-looking frame between two redraws.
export const COMMAND_SETTLE_MS = 600;
// After the text is typed the box must show it. Ten redraw gaps of a live session's spinner (280 ms) cover a
// slow echo through the pty without leaving a draft's lost text lying in the box for long.
export const COMMAND_ECHO_MS = 2800;

const FINAL = new Set(['sent', 'expired', 'failed', 'dropped']);
const realClock = { now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: timer => clearTimeout(timer) };

// One command per terminal waits for the session to be free, then types its text and presses Enter. Every step
// reads a fresh snapshot and uses the revision-bound input of TerminalState. The outcome stays in view() until
// the next command replaces it, so a client that asked long ago can still see how it ended.
export class CommandQueue {
  constructor({ state, drain, running, clock = realClock, commands = COMMANDS, waitMs = COMMAND_WAIT_MS, settleMs = COMMAND_SETTLE_MS, echoMs = COMMAND_ECHO_MS }) {
    Object.assign(this, { state, drain, running, clock, commands, waitMs, settleMs, echoMs });
    this.current = undefined;
    this.timer = undefined;
    this.pumping = undefined;
    this.again = false;
    this.disposed = false;
  }

  // The allowlist lookup: a name in the table, nothing else.
  known(name) { return typeof name === 'string' && Object.hasOwn(this.commands, name); }

  // The request. One waiting command per terminal: a second one is refused until the first has an outcome.
  request(name) {
    if (!this.known(name)) return { ok: false, error: 'unknown-command' };
    if (!this.running()) return { ok: false, error: 'terminal-exited' };
    if (this.current && !FINAL.has(this.current.state)) return { ok: false, error: 'command-pending' };
    const now = this.clock.now();
    this.current = { name, text: this.commands[name], state: 'waiting', queuedAt: now, deadline: now + this.waitMs };
    void this.pump();
    return { ok: true };
  }

  view() {
    const c = this.current;
    if (!c) return null;
    return { name: c.name, state: c.state, queuedAt: c.queuedAt, deadline: c.deadline, ...(c.reason ? { reason: c.reason } : {}) };
  }

  // The terminal exited or the relay closes: a command that has not finished is dropped.
  drop(reason) {
    const c = this.current;
    if (c && !FINAL.has(c.state)) this.finish(c, 'dropped', reason);
    this.cancelTimer();
  }

  dispose() { this.disposed = true; this.cancelTimer(); }

  // Resolves when the evaluation running now (and any it queued behind itself) is over.
  async settled() { while (this.pumping) await this.pumping; }

  pump() {
    if (this.pumping) { this.again = true; return this.pumping; }
    this.pumping = (async () => {
      try { do { this.again = false; await this.step(); } while (this.again); }
      catch (error) { console.error(`Queued command: ${error.message}`); if (this.current && !FINAL.has(this.current.state)) this.finish(this.current, 'failed', 'internal-error'); }
      finally { this.pumping = undefined; }
    })();
    return this.pumping;
  }

  finish(c, state, reason) {
    c.state = state;
    if (reason) c.reason = reason;
    this.cancelTimer();
  }

  cancelTimer() {
    if (this.timer !== undefined) this.clock.clearTimer(this.timer);
    this.timer = undefined;
  }

  // The next evaluation without any output: at `at`, or while the command still waits, at its deadline when that
  // comes first (a command being typed has its own echo deadline; the wait cap no longer applies to it).
  wake(c, at) {
    this.cancelTimer();
    if (this.disposed) return;
    const delay = Math.max(0, (c.state === 'waiting' ? Math.min(at, c.deadline) : at) - this.clock.now());
    this.timer = this.clock.setTimer(() => { this.timer = undefined; void this.pump(); }, delay);
  }

  async step() {
    const c = this.current;
    if (!c || FINAL.has(c.state) || this.disposed) return;
    if (!this.running()) return this.finish(c, 'dropped', 'terminal-exited');
    if (c.state === 'waiting' && this.clock.now() >= c.deadline) return this.finish(c, 'expired', 'session-not-free');
    await this.drain();
    const now = this.clock.now();
    const screen = this.state.snapshot();
    const prompt = promptState(screen.screen);
    if (c.state === 'waiting') {
      if (prompt.kind !== 'idle') { c.idleSince = undefined; return this.wake(c, c.deadline); }
      c.idleSince ??= now;
      if (now - c.idleSince < this.settleMs) return this.wake(c, c.idleSince + this.settleMs);
      c.before = prompt.input;
      if (!this.state.input({ generation: screen.generation, revision: screen.revision, text: c.text }).ok) return this.wake(c, now + this.settleMs);
      c.state = 'typing';
      c.echoDeadline = now + this.echoMs;
      return this.wake(c, c.echoDeadline);
    }
    // Typing: the box has to show exactly the command before Enter is pressed.
    if (prompt.kind === 'idle' && prompt.input === c.text) {
      if (!this.state.input({ generation: screen.generation, revision: screen.revision, key: 'enter' }).ok) return this.wake(c, now + this.settleMs);
      return this.finish(c, 'sent');
    }
    if (prompt.kind === 'idle' && prompt.input !== c.before) {
      // The typed text landed in a draft (or something else changed the box): take back what was typed, no Enter.
      if (prompt.input.endsWith(c.text)) this.erase(c.text.length);
      return this.finish(c, 'failed', 'input-not-empty');
    }
    if (now >= c.echoDeadline) return this.finish(c, 'failed', prompt.kind === 'idle' ? 'no-echo' : 'screen-changed');
    return this.wake(c, c.echoDeadline);
  }

  erase(count) {
    for (let index = 0; index < count; index++) {
      const screen = this.state.snapshot();
      this.state.input({ generation: screen.generation, revision: screen.revision, key: 'backspace' });
    }
  }
}
