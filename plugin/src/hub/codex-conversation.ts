import { spawn as nodeSpawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { realTimers, type Timers, type TimerHandle } from '../shared/timers';

type Id = number | string;
type Json = Record<string, any>;
export type CodexOwnerRequest = { requestId: Id; method: string; threadId: string; turnId: string; params: Readonly<Json>; signal: AbortSignal };
export type CodexApprovalDecision = 'allow' | 'deny';
export type CodexQuestionAnswers = Record<string, { answers: string[] }>;
export type CodexConversationOptions = {
  executable?: string;
  spawn?: (executable: string, args: string[], options: { cwd: string; stdio: 'pipe'; windowsHide: boolean; detached: boolean }) => ChildProcessWithoutNullStreams;
  timers?: Timers;
  /** Transport/request budget, independent of model generation or owner response time. */
  requestTimeoutMs?: number;
  /** Maximum UTF-8 bytes per transport frame and per accumulated answer. Default 8 MiB. */
  maxBufferBytes?: number;
  onThreadId?: (threadId: string) => void | Promise<void>;
  onApproval?: (request: CodexOwnerRequest) => Promise<CodexApprovalDecision>;
  onQuestion?: (request: CodexOwnerRequest) => Promise<CodexQuestionAnswers>;
};
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: TimerHandle };
type ActiveTurn = { id?: string; texts: Map<string, { text: string; phase?: string }>; resolve: (text: string) => void; reject: (e: Error) => void; abort: AbortController };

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
  constructor(private readonly options: CodexConversationOptions = {}) {
    this.timers = options.timers ?? realTimers;
    this.limit = options.maxBufferBytes ?? 8 * 1024 * 1024;
    this.rpcTimeoutMs = options.requestTimeoutMs ?? 30_000; // Local RPC startup/ack budget; not a turn timeout.
    if (!(this.limit > 0) || !(this.rpcTimeoutMs > 0)) throw new Error('Invalid Codex transport limits');
  }
  async start({ cwd, threadId }: { cwd: string; threadId?: string }): Promise<string> {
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
      const result = await this.request(threadId ? 'thread/resume' : 'thread/start', { cwd, ...(threadId ? { threadId } : {}), approvalsReviewer: 'user', approvalPolicy: 'on-request', sandbox: 'workspace-write' });
      if (typeof result.thread?.id !== 'string' || (threadId && result.thread.id !== threadId)) throw new Error('Codex returned an invalid thread');
      this.threadId = result.thread.id;
      await this.options.onThreadId?.(this.threadId!);
      if (this.closed) throw new Error('Codex conversation closed during startup');
      this.ready = true;
      return this.threadId!;
    } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); throw error; }
  }
  turn(text: string): Promise<string> {
    const run = this.queue.then(() => this.runTurn(text));
    this.queue = run.catch(() => {});
    return run;
  }
  private async runTurn(text: string): Promise<string> {
    if (!this.ready || this.closed) throw new Error('Codex conversation is not connected');
    let resolve!: (value: string) => void, reject!: (e: Error) => void;
    const completion = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
    // Attach before awaiting the request: the process can disconnect before its acknowledgement.
    const observedCompletion = completion.then(text => ({ ok: true as const, text }), error => ({ ok: false as const, error }));
    const active: ActiveTurn = { texts: new Map(), resolve, reject, abort: new AbortController() };
    this.active = active;
    try {
      const result = await this.request('turn/start', { threadId: this.threadId, input: [{ type: 'text', text, text_elements: [] }] });
      if (typeof result.turn?.id !== 'string') throw new Error('Codex returned an invalid turn');
      if (active.id && active.id !== result.turn.id) throw new Error('Codex turn acknowledgement mismatch');
      active.id = result.turn.id;
      const completed = await observedCompletion;
      if (!completed.ok) throw completed.error;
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
      const values = [...active.texts.values()];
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
    if (!p || !active || p.threadId !== this.threadId) return;
    if (message.method === 'turn/started' && !active.id && typeof p.turn?.id === 'string') active.id = p.turn.id;
    const turnId = p.turnId ?? p.turn?.id;
    if (!active.id || turnId !== active.id) return;
    if (message.method === 'item/completed' && p.item?.type === 'agentMessage') {
      active.texts.set(p.item.id, { text: p.item.text ?? '', phase: p.item.phase });
      if (Buffer.byteLength([...active.texts.values()].map(x=>x.text).join('')) > this.limit) this.fail(new Error('Codex answer buffer limit exceeded'));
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
