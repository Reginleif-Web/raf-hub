import { spawn as nodeSpawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { realTimers, type Timers, type TimerHandle } from '../shared/timers';

type Id = number | string;
type Json = Record<string, any>;
export type CodexOwnerRequest = { requestId: Id; method: string; threadId: string; turnId: string; params: Readonly<Json>; signal: AbortSignal };
export type CodexApprovalDecision = 'allow' | 'deny';
export type CodexQuestionAnswers = Record<string, { answers: string[] }>;
export type CodexSendFiles = { paths: string[]; caption?: string; as_document?: boolean };
export type CodexMode = 'default' | 'plan';
export type CodexLimit = { windowMinutes: number; usedPercent: number; resetsAt: string | null };
export type CodexTokens = { used: number; window: number | null };
export type CodexStatus = {
  threadId: string; cwd: string; model?: string; active: boolean;
  tokens?: CodexTokens;
  limits?: CodexLimit[];
  /** Why the account limits could not be read; the rest of the status is still real. */
  limitsError?: string;
  /** The autocompact threshold the hub set for this thread, when it set one. */
  autocompact?: number;
  /** When the figures were read, for a status the hub shows without a running conversation. */
  lastKnown?: { at: string; limitsAt?: string };
};
/** Context size before a compaction and the size the app-server reported after it; a missing figure was never reported. */
export type CodexCompaction = { before?: number; after?: number };
export type CodexTerminal = { active: boolean; output?: string };
// Keep the newest command activity within one Telegram message after adding labels.
const TERMINAL_TAIL_CHARS = 3000;

export type CodexConversationOptions = {
  executable?: string;
  spawn?: (executable: string, args: string[], options: { cwd: string; stdio: 'pipe'; windowsHide: boolean; detached: boolean }) => ChildProcessWithoutNullStreams;
  timers?: Timers;
  /** Transport/request budget, independent of model generation or owner response time. */
  requestTimeoutMs?: number;
  /** Maximum UTF-8 bytes per transport frame and per accumulated answer. Default 8 MiB. */
  maxBufferBytes?: number;
  onThreadId?: (threadId: string) => void | Promise<void>;

  telegramMcp?: { url: string; http_headers: Record<string, string>; tool_timeout_sec?: number; default_tools_approval_mode?: 'approve' };
  developerInstructions?: () => Promise<string | undefined>;
  onClose?: () => void;
  onApproval?: (request: CodexOwnerRequest) => Promise<CodexApprovalDecision>;
  onQuestion?: (request: CodexOwnerRequest) => Promise<CodexQuestionAnswers>;
};
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: TimerHandle };
export type CodexTurnReport = { threadId: string; turnId: string; items: readonly Record<string, unknown>[] };
export type CodexCommentary = (itemId: string, text: string) => void;
type ActiveTurn = { id?: string; texts: Map<string, { text: string; phase?: string }>; resolve: (text: string) => void; reject: (e: Error) => void; abort: AbortController;
  reviewItems?: { entries: Record<string, unknown>[]; bytes: number };
  commentary?: CodexCommentary;
};

/** One app-server connection and one persisted conversation. Recreate to reconnect. */
export class CodexConversation {
  threadId?: string;
  private process?: ChildProcessWithoutNullStreams;
  private readonly timers: Timers;
  private readonly limit: number;
  private readonly rpcTimeoutMs: number;
  private nextId = 0;
  private buffer = '';
  private decoder = new StringDecoder('utf8');
  private pending = new Map<Id, Pending>();
  private ownerRequests = new Map<Id, AbortController>();
  private serverTasks = new Set<Promise<void>>();
  private active?: ActiveTurn;
  private queue: Promise<unknown> = Promise.resolve();
  private ready = false;
  private closed = false;
  private cwd = '';
  private model?: string;
  private reasoningEffort: string | null = null;
  private collaborationMode: CodexMode = 'default';
  private tokenUsage?: CodexStatus['tokens'];
  private terminalOutput = '';
  private activeCompaction?: { confirmed: boolean; failure?: string; usageSeen: boolean };
  /** The thread's own file, the provider that serves it and its name, as the app-server reported them when the thread opened. */
  rolloutPath?: string;
  modelProvider?: string;
  threadName?: string;
  constructor(private readonly options: CodexConversationOptions = {}) {
    this.timers = options.timers ?? realTimers;
    this.limit = options.maxBufferBytes ?? 8 * 1024 * 1024;
    this.rpcTimeoutMs = options.requestTimeoutMs ?? 30_000; // Local RPC startup/ack budget; not a turn timeout.
    if (!(this.limit > 0) || !(this.rpcTimeoutMs > 0)) throw new Error('Invalid Codex transport limits');
  }
  async start({ cwd, threadId, config }: { cwd: string; threadId?: string; config?: Record<string, unknown> }): Promise<string> {
    if (this.process || this.closed) throw new Error('Codex conversation already started or closed');
    const child = (this.options.spawn ?? nodeSpawn)(this.options.executable ?? 'codex', ['app-server', '--listen', 'stdio://'], { cwd, stdio: 'pipe', windowsHide: true, detached: process.platform !== 'win32' });
    this.process = child;
    child.stdout.on('data', chunk => this.receive(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    // Drain diagnostic output, but never retain account/configuration secrets in errors or logs.
    child.stderr.on('data', () => {});
    child.on('error', () => this.fail(new Error('Codex app-server process error')));
    child.on('exit', () => this.fail(new Error('Codex app-server disconnected')));
    child.stdin.on('error', () => this.fail(new Error('Codex app-server input disconnected')));
    child.stdout.on('end', () => this.fail(new Error('Codex app-server output disconnected')));
    try {
      await this.request('initialize', { clientInfo: { name: 'raf_hub', version: '1.0.0' }, capabilities: { experimentalApi: true } });
      this.send({ method: 'initialized' });
      const settings = { ...config, ...(this.options.telegramMcp ? { mcp_servers: { raf_telegram: this.options.telegramMcp } } : {}) };
      const delegation = await this.options.developerInstructions?.();
      const developerInstructions = [
        delegation,
        this.options.telegramMcp ? 'Use the RAF Telegram tool tg_ask_user for polls and substantive questions needing the owner’s answer. Never use polls for routine tool permissions.' : undefined,
      ].filter(Boolean).join('\n\n');
      const result = await this.request(threadId ? 'thread/resume' : 'thread/start', { cwd, ...(threadId ? { threadId } : {}), approvalPolicy: 'never',
        ...(Object.keys(settings).length ? { config: settings } : {}), ...(developerInstructions ? { developerInstructions } : {}) });
      if (typeof result.thread?.id !== 'string' || (threadId && result.thread.id !== threadId)) throw new Error('Codex returned an invalid thread');
      this.threadId = result.thread.id;
      this.cwd = typeof result.cwd === 'string' ? result.cwd : cwd;
      this.model = typeof result.model === 'string' ? result.model : undefined;
      this.reasoningEffort = typeof result.reasoningEffort === 'string' ? result.reasoningEffort : null;
      this.collaborationMode = result.collaborationMode?.mode === 'plan' ? 'plan' : 'default';
      this.rolloutPath = typeof result.thread.path === 'string' ? result.thread.path : undefined;
      this.modelProvider = typeof result.modelProvider === 'string' ? result.modelProvider : undefined;
      this.threadName = typeof result.thread.name === 'string' ? result.thread.name : undefined;
      await this.options.onThreadId?.(this.threadId!);
      if (this.closed) throw new Error('Codex conversation closed during startup');
      this.ready = true;
      return this.threadId!;
    } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); throw error; }
  }
  /** The context size the app-server last reported for this thread (replayed when a thread is resumed). */
  tokens(): CodexTokens | undefined { return this.tokenUsage; }
  /**
   * The call succeeding says nothing about the context, so the sizes are what the app-server reports: the size known
   * when the compaction began, and the size of the last usage update that came during it (the first one is the
   * compaction request itself; Codex recomputes the context after it). No update during it leaves `after` unknown.
   */
  compact(): Promise<CodexCompaction> {
    const run = this.queue.then(async () => {
      if (!this.ready || this.closed) throw new Error('Codex conversation is not connected');
      let resolve!: (value: string) => void, reject!: (error: Error) => void;
      const completion = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
      const observed = completion.then(() => undefined, error => error as Error);
      const active: ActiveTurn = { texts: new Map(), resolve, reject, abort: new AbortController() };
      const state: NonNullable<CodexConversation['activeCompaction']> = { confirmed: false, usageSeen: false };
      const before = this.tokenUsage?.used;
      this.active = active;
      this.activeCompaction = state;
      try {
        await this.request('thread/compact/start', { threadId: this.threadId });
        const error = await observed;
        if (error) throw error;
        if (state.failure || !state.confirmed) throw new Error(state.failure ?? 'Codex did not confirm a completed compaction');
        return { ...(before !== undefined ? { before } : {}), ...(state.usageSeen && this.tokenUsage ? { after: this.tokenUsage.used } : {}) };
      } catch (error) {
        if (this.active === active) this.finishTurn(error instanceof Error ? error : new Error(String(error)));
        throw error;
      } finally { this.activeCompaction = undefined; }
    });
    this.queue = run.catch(() => {});
    return run;
  }
  async mode(requested?: CodexMode): Promise<CodexMode> {
    if (!requested || requested === this.collaborationMode) return this.collaborationMode;
    if (!this.model) throw new Error('Codex did not report the model required to change its mode');
    await this.request('thread/settings/update', {
      threadId: this.threadId,
      collaborationMode: { mode: requested, settings: { model: this.model, reasoning_effort: this.reasoningEffort, developer_instructions: null } },
    });
    this.collaborationMode = requested;
    return requested;
  }
  async rename(name: string): Promise<void> {
    await this.request('thread/name/set', { threadId: this.threadId, name });
  }
  async info(): Promise<CodexStatus> {
    if (!this.ready || !this.threadId) throw new Error('Codex conversation is not connected');
    let limitsError: string | undefined;
    const account = await this.request('account/rateLimits/read', {}).catch(error => { limitsError = error instanceof Error ? error.message.slice(0, 200) : 'unknown'; return undefined; });
    const limits = [account?.rateLimits?.primary, account?.rateLimits?.secondary].flatMap(window => {
      if (typeof window?.windowDurationMins !== 'number' || typeof window.usedPercent !== 'number') return [];
      const reset = typeof window.resetsAt === 'number' ? new Date(window.resetsAt * 1000) : undefined;
      return [{ windowMinutes: window.windowDurationMins, usedPercent: window.usedPercent, resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null }];
    });
    return { threadId: this.threadId, cwd: this.cwd, model: this.model, active: Boolean(this.active), tokens: this.tokenUsage, limits: account ? limits : undefined, ...(limitsError ? { limitsError } : {}) };
  }
  terminal(): CodexTerminal {
    return { active: Boolean(this.active), output: this.terminalOutput };
  }
  private observeStatus(method: string, p: Json): void {
    if (method === 'thread/tokenUsage/updated') {
      const usage = p.tokenUsage;
      if (typeof usage?.last?.totalTokens === 'number') {
        this.tokenUsage = { used: usage.last.totalTokens, window: typeof usage.modelContextWindow === 'number' ? usage.modelContextWindow : null };
        if (this.activeCompaction) this.activeCompaction.usageSeen = true;
      }
      return;
    }
    if (!this.active?.id || (p.turnId ?? p.turn?.id) !== this.active.id) return;
    if (this.activeCompaction) {
      if (method === 'item/completed' && p.item?.type === 'contextCompaction') this.activeCompaction.confirmed = true;
      if (method === 'error' && p.willRetry === false && typeof p.error?.message === 'string') this.activeCompaction.failure = p.error.message;
    }
    if (method === 'item/started' && p.item?.type === 'commandExecution' && typeof p.item.command === 'string') {
      this.terminalOutput = `${this.terminalOutput}\n$ ${p.item.command}\n`.slice(-TERMINAL_TAIL_CHARS);
    }
    if (method === 'item/commandExecution/outputDelta' && typeof p.delta === 'string') {
      this.terminalOutput = `${this.terminalOutput}${p.delta}`.slice(-TERMINAL_TAIL_CHARS);
    }
  }
  turn(text: string, images: readonly string[] = [], report?: (turn: CodexTurnReport) => void, commentary?: CodexCommentary): Promise<string> {
    const run = this.queue.then(() => this.runTurn(text, images, report, commentary));
    this.queue = run.catch(() => {});
    return run;
  }
  private async runTurn(text: string, images: readonly string[], report?: (turn: CodexTurnReport) => void, commentary?: CodexCommentary): Promise<string> {
    if (!this.ready || this.closed) throw new Error('Codex conversation is not connected');
    let resolve!: (value: string) => void, reject!: (e: Error) => void;
    const completion = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
    // Attach before awaiting the request: the process can disconnect before its acknowledgement.
    const observedCompletion = completion.then(text => ({ ok: true as const, text }), error => ({ ok: false as const, error }));
    const active: ActiveTurn = { texts: new Map(), resolve, reject, abort: new AbortController(), commentary,
      ...(report ? { reviewItems: { entries: [], bytes: 0 } } : {}),
    };
    this.active = active;
    try {
      const result = await this.request('turn/start', { threadId: this.threadId, input: [{ type: 'text', text, text_elements: [] }, ...images.map(path => ({ type: 'localImage', path }))] });
      if (typeof result.turn?.id !== 'string') throw new Error('Codex returned an invalid turn');
      if (active.id && active.id !== result.turn.id) throw new Error('Codex turn acknowledgement mismatch');
      active.id = result.turn.id;
      const completed = await observedCompletion;
      if (!completed.ok) throw completed.error;
      if (report && this.threadId && active.id) report({ threadId: this.threadId, turnId: active.id, items: active.reviewItems?.entries ?? [] });
      return completed.text;
    } catch (error) {
      if (this.active === active) this.finishTurn(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }
  async interrupt(): Promise<void> {
    const active = this.active;
    if (!active) return;
    active.abort.abort();
    for (const controller of this.ownerRequests.values()) controller.abort();
    this.ownerRequests.clear();
    if (!active.id) { this.close(); return; }
    await this.request('turn/interrupt', { threadId: this.threadId, turnId: active.id });
  }
  close(): void { this.fail(new Error('Codex conversation closed')); }
  busy(): boolean { return Boolean(this.active || this.pending.size || this.serverTasks.size); }
  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true; this.ready = false; this.buffer = '';
    this.options.onClose?.();
    for (const p of this.pending.values()) { this.timers.clearTimer(p.timer); p.reject(error); }
    this.pending.clear(); this.finishTurn(error);
    for (const controller of this.ownerRequests.values()) controller.abort();
    this.ownerRequests.clear();
    const child=this.process;
    if(child){
      // Stop the owned tree before closing stdin: otherwise the server may exit and orphan its tools.
      if(child.pid && process.platform==='win32' && child.exitCode===null && child.signalCode===null){
        // PID-scoped tree termination; never kill another session by executable name.
        // Bun's synchronous timeout uses a stale private clock after idle and can kill
        // taskkill before it terminates the owned tree. This short native command has no sync timeout.
        spawnSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
      }else if(child.pid && process.platform!=='win32'){
        // detached launches establish a dedicated process group, inherited by ordinary tool children.
        try{process.kill(-child.pid,'SIGKILL');}catch{}
      }
      child.stdin.destroy();child.kill();
    }
  }
  private finishTurn(error?: Error): void {
    const active = this.active;
    if (!active) return;
    this.active = undefined; active.abort.abort();
    for (const controller of this.ownerRequests.values()) controller.abort();
    this.ownerRequests.clear();
    if (error) active.reject(error);
    else {
      const values = [...active.texts.values()].filter(item => !active.commentary || item.phase !== 'commentary');
      const final = values.filter(x => x.phase === 'final_answer');
      active.resolve((final.length ? final : values).map(x => x.text).join('\n\n'));
    }
  }
  private request(method: string, params: Json): Promise<any> {
    if (this.closed) return Promise.reject(new Error('Codex conversation disconnected'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = this.timers.setTimer(() => this.fail(new Error(`Codex request timed out: ${method}`)), this.rpcTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); } catch { this.fail(new Error('Codex transport write failed')); }
    });
  }
  private send(message: Json): void {
    if (this.closed || !this.process) throw new Error('Codex conversation disconnected');
    const frame = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(frame) > this.limit) throw new Error('Codex transport buffer limit exceeded');
    this.process.stdin.write(frame);
  }
  private receive(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer += this.decoder.write(chunk);
    for (;;) {
      const end = this.buffer.indexOf('\n');
      if (end < 0) break;
      const frame = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
      if (Buffer.byteLength(frame) > this.limit) { this.fail(new Error('Codex transport buffer limit exceeded')); return; }
      if (!frame.trim()) continue;
      try { this.message(JSON.parse(frame)); } catch { this.fail(new Error('Invalid Codex app-server message')); return; }
      if (this.closed) return;
    }
    if (Buffer.byteLength(this.buffer) > this.limit) this.fail(new Error('Codex transport buffer limit exceeded'));
  }
  private message(message: Json): void {
    if (typeof message !== 'object' || message === null) throw new Error('Invalid RPC');
    if (message.method && message.id !== undefined) {
      let tracked!: Promise<void>;
      tracked = this.serverRequest(message).then(
        () => { this.serverTasks.delete(tracked); },
        () => { this.serverTasks.delete(tracked); this.fail(new Error('Codex server request failed')); },
      );
      this.serverTasks.add(tracked);
      return;
    }
    if (message.id !== undefined) {
      const p = this.pending.get(message.id); if (!p) return;
      this.pending.delete(message.id); this.timers.clearTimer(p.timer);
      if (message.error) p.reject(new Error(`Codex RPC error: ${message.error.message ?? 'unknown'}`)); else p.resolve(message.result);
      return;
    }
    const p = message.params, active = this.active;
    if (!p || p.threadId !== this.threadId) return;
    this.observeStatus(message.method, p);
    if (!active) return;
    if (message.method === 'turn/started' && !active.id && typeof p.turn?.id === 'string') active.id = p.turn.id;
    const turnId = p.turnId ?? p.turn?.id;
    if (!active.id || turnId !== active.id) return;
    if (message.method === 'item/completed' && p.item?.type === 'agentMessage') {
      const { id, phase, text = '' } = p.item;
      const alreadyShown = active.texts.has(id);
      active.texts.set(id, { text, phase });
      if (Buffer.byteLength([...active.texts.values()].map(x=>x.text).join('')) > this.limit) this.fail(new Error('Codex answer buffer limit exceeded'));
      else if (!alreadyShown && phase === 'commentary' && text.trim() && !active.abort.signal.aborted) active.commentary?.(id, text);
    }
    if (message.method === 'item/completed' && active.reviewItems && p.item
      && !['userMessage','reasoning'].includes(p.item.type) && p.item.phase !== 'final_answer') {
      const bytes = Buffer.byteLength(JSON.stringify(p.item));
      if (active.reviewItems.bytes + bytes <= this.limit) {
        active.reviewItems.entries.push(p.item);
        active.reviewItems.bytes += bytes;
      }
    }
    if (message.method === 'turn/completed') this.finishTurn(p.turn.status === 'completed' ? undefined : new Error(p.turn.error?.message ?? `Codex turn ${p.turn.status}`));
  }
  private async serverRequest(message: Json): Promise<void> {
    const { id, method } = message; const p = message.params ?? {};
    const active = this.active;
    const error = (reason: string) => { if (!this.closed) this.send({ id, error: { code: -32601, message: reason } }); };
    if (this.ownerRequests.has(id)) {
      this.ownerRequests.get(id)!.abort(); this.ownerRequests.delete(id);
      error('Duplicate Codex request'); return;
    }
    if (!active || active.abort.signal.aborted || p.threadId !== this.threadId || p.turnId !== active.id) { error('Inactive or foreign Codex request'); return; }
    const controller = new AbortController(); this.ownerRequests.set(id, controller);
    const request: CodexOwnerRequest = { requestId: id, method, threadId: p.threadId, turnId: p.turnId, params: structuredClone(p), signal: controller.signal };
    try {
      let result: Json;
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(method)) {
        const allowed = await this.options.onApproval?.(request) === 'allow';
        result = method === 'item/permissions/requestApproval' ? { permissions: allowed ? p.permissions : {}, scope: 'turn' } : { decision: allowed ? 'accept' : 'decline' };
      } else if (method === 'item/tool/requestUserInput' && this.options.onQuestion) {
        result = { answers: await this.options.onQuestion(request) };
      } else { error('Unsupported Codex server request'); return; }
      if (!this.closed && this.active === active && !controller.signal.aborted && this.ownerRequests.get(id) === controller) this.send({ id, result });
    } catch { if (!controller.signal.aborted && !this.closed) error('Owner response unavailable'); }
    finally { if (this.ownerRequests.get(id) === controller) this.ownerRequests.delete(id); }
  }
}
