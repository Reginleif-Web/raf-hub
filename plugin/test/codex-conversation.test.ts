import { describe, test, expect } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { CodexConversation } from '../src/hub/codex-conversation';

class Server extends EventEmitter {
  stdout = new PassThrough(); stderr = new PassThrough(); messages: any[] = []; startResult: any = { thread: { id: 'thread-1' } };
  stdin = new Writable({ write: (chunk, _enc, done) => { const m = JSON.parse(String(chunk)); this.messages.push(m); if (m.method === 'initialize') this.reply(m.id, {}); if (m.method === 'thread/start' || m.method === 'thread/resume') this.reply(m.id, this.startResult); if (m.method === 'turn/start') { const id = `turn-${this.messages.filter(x => x.method === 'turn/start').length}`; this.reply(m.id, { turn: { id } }); this.note('turn/started', { threadId: 'thread-1', turn: { id } }); } done(); } });
  kill() { this.emit('exit', 0); return true; }
  reply(id: number | string, result: any) { this.stdout.write(JSON.stringify({ id, result }) + '\n'); }
  note(method: string, params: any) { this.stdout.write(JSON.stringify({ method, params }) + '\n'); }
  request(id: number, method: string, params: any) { this.stdout.write(JSON.stringify({ id, method, params }) + '\n'); }
  finish(id: string, text: string) { this.note('item/completed', { threadId: 'thread-1', turnId: id, item: { id: 'msg', type: 'agentMessage', phase: 'final_answer', text } }); this.note('turn/completed', { threadId: 'thread-1', turn: { id, status: 'completed', items: [] } }); }
}
const settle = async () => { for (let i=0;i<20;i++) await Promise.resolve(); };
const setup = (extra: any = {}) => { const server = new Server(); const client = new CodexConversation({ spawn: () => server as any, ...extra }); return { server, client }; };

test('native compaction waits for completion and cannot be overlapped by a normal turn', async () => {
  const {client,server} = setup();
  await client.start({cwd:process.cwd()});
  try {
    const compact = client.compact();
    const turn = client.turn('After compaction');
    await settle();
    const request = server.messages.find(entry => entry.method === 'thread/compact/start');
    expect(request?.params).toEqual({threadId: 'thread-1'});
    server.reply(request.id, {});
    server.note('turn/started', {threadId:'thread-1',turn:{id:'compact-1'}});
    server.note('turn/completed', {threadId:'foreign',turn:{id:'compact-1',status:'completed'}});
    await settle();
    expect(server.messages.some(entry => entry.method === 'turn/start')).toBe(false);
    server.note('item/completed', {threadId:'thread-1',turnId:'compact-1',item:{type:'contextCompaction',id:'checkpoint'}});
    server.note('turn/completed', {threadId:'thread-1',turn:{id:'compact-1',status:'completed'}});
    await compact;
    await settle();
    server.finish('turn-1','done');
    expect(await turn).toBe('done');
  } finally { client.close(); }
});

test('compaction failure is rejected even when the native turn says completed', async () => {
  const {client,server} = setup();
  await client.start({cwd:process.cwd()});
  try {
    const outcome = client.compact().then(() => 'success', error => error.message);
    await settle();
    const request = server.messages.find(entry => entry.method === 'thread/compact/start');
    server.reply(request.id, {});
    server.note('turn/started', {threadId:'thread-1',turn:{id:'compact-1'}});
    server.note('error', {threadId:'thread-1',turnId:'compact-1',willRetry:false,error:{message:'Compaction quota exhausted'}});
    server.note('turn/completed', {threadId:'thread-1',turn:{id:'compact-1',status:'completed'}});
    expect(await outcome).toBe('Compaction quota exhausted');
  } finally { client.close(); }
});
const usage = (used: number, window = 100000) => ({ threadId: 'thread-1', turnId: 'x', tokenUsage: { last: { totalTokens: used }, total: { totalTokens: used }, modelContextWindow: window } });
async function compactWith(server: any, client: CodexConversation, updates: number[]) {
  const outcome = client.compact();
  await settle();
  const request = server.messages.find((entry: any) => entry.method === 'thread/compact/start');
  server.reply(request.id, {});
  server.note('turn/started', { threadId: 'thread-1', turn: { id: 'compact-1' } });
  for (const used of updates) server.note('thread/tokenUsage/updated', usage(used));
  server.note('item/completed', { threadId: 'thread-1', turnId: 'compact-1', item: { type: 'contextCompaction', id: 'checkpoint' } });
  server.note('turn/completed', { threadId: 'thread-1', turn: { id: 'compact-1', status: 'completed' } });
  return outcome;
}

test('compaction reports the context size before it and the size the app-server reports after it', async () => {
  const { client, server } = setup();
  await client.start({ cwd: process.cwd() });
  try {
    server.note('thread/tokenUsage/updated', usage(90000));
    await settle();
    // The first update of a compaction is its own request; the last one is the recomputed context.
    expect(await compactWith(server, client, [95000, 21000])).toEqual({ before: 90000, after: 21000 });
    expect(client.tokens()).toEqual({ used: 21000, window: 100000 });
  } finally { client.close(); }
});

test('a compaction that reports no new size leaves the size after it unknown, never the old one', async () => {
  const { client, server } = setup();
  await client.start({ cwd: process.cwd() });
  try {
    server.note('thread/tokenUsage/updated', usage(90000));
    await settle();
    expect(await compactWith(server, client, [])).toEqual({ before: 90000 });
  } finally { client.close(); }
});

test('the thread file, the model provider and the thread name of a started thread are exposed', async () => {
  const { client, server } = setup();
  server.startResult = { thread: { id: 'thread-1', path: 'C:\\codex\\rollout-1.jsonl', name: 'Named' }, modelProvider: 'openai' };
  await client.start({ cwd: process.cwd() });
  try { expect({ path: client.rolloutPath, provider: client.modelProvider, name: client.threadName }).toEqual({ path: 'C:\\codex\\rollout-1.jsonl', provider: 'openai', name: 'Named' }); }
  finally { client.close(); }
});

test('status names why the account limits could not be read instead of dropping them silently', async () => {
  const { client, server } = setup();
  await client.start({ cwd: process.cwd() });
  try {
    const status = client.info();
    await settle();
    const request = server.messages.find((entry: any) => entry.method === 'account/rateLimits/read');
    server.stdout.write(JSON.stringify({ id: request.id, error: { message: 'not signed in with ChatGPT' } }) + '\n');
    expect(await status).toMatchObject({ threadId: 'thread-1', limitsError: 'Codex RPC error: not signed in with ChatGPT' });
  } finally { client.close(); }
});

describe('CodexConversation', () => {
  test('persists before work, preserves configuration and serializes turns', async () => {
    let persisted = false; const {client,server} = setup({ onThreadId: async () => { persisted = true; } });
    await client.start({ cwd: process.cwd() }); expect(persisted).toBe(true);
    expect(server.messages.find(x => x.method === 'thread/start').params).toEqual({ cwd: process.cwd(), approvalPolicy: 'never' });
    const one = client.turn('first'); const two = client.turn('second'); await settle(); expect(server.messages.filter(x => x.method === 'turn/start')).toHaveLength(1);
    server.finish('turn-1','One'); expect(await one).toBe('One'); await settle(); server.finish('turn-2','Two'); expect(await two).toBe('Two'); client.close();
  });
  test('approval is exact, foreign rejected, late owner response cannot outlive close', async () => {
    let allow!: (v: 'allow') => void; const requests: any[] = [];
    const {client,server} = setup({ onApproval: (r: any) => { requests.push(r); return new Promise(r => allow = r); } }); await client.start({cwd:process.cwd()});
    const turn = client.turn('work'); await settle(); const params = {threadId:'thread-1',turnId:'turn-1',itemId:'cmd',command:'read'};
    server.request(91,'item/commandExecution/requestApproval', {...params,threadId:'foreign'}); server.request(92,'item/commandExecution/requestApproval', params); await settle();
    expect(requests).toHaveLength(1); expect(requests[0].requestId).toBe(92); expect(server.messages.find(x=>x.id===91).error).toBeDefined();
    const rejected = turn.catch(error => error); client.close(); allow('allow'); await settle(); expect(await rejected).toBeInstanceOf(Error); expect(server.messages.find(x=>x.id===92)).toBeUndefined();
  });
  test('disconnect rejects turn and unsupported requests fail closed', async () => {
    const {client,server}=setup(); await client.start({cwd:process.cwd(),threadId:'thread-1'}); const turn=client.turn('work'); await settle();
    server.request(8,'unrecognized/action',{}); await settle(); expect(server.messages.find(x=>x.id===8).error).toBeDefined();
    const rejected=turn.catch(error=>error); server.emit('exit',1); expect((await rejected).message).toContain('disconnected');
  });
  test('bounded input rejects malformed or oversized transport', async () => {
    const {client,server}=setup({maxBufferBytes:256}); await client.start({cwd:process.cwd()}); const turn=client.turn('work'); await settle(); const rejected=turn.catch(error=>error); server.stdout.write('x'.repeat(257)); expect((await rejected).message).toContain('limit');
  });
  test('owner deny is scoped, unsupported approval errors do not grant, questions bind answers', async () => {
    const {client,server}=setup({onApproval:async()=> 'deny',onQuestion:async()=>({choice:{answers:['A']}})});
    await client.start({cwd:process.cwd()}); const turn=client.turn('work'); await settle();
    const params={threadId:'thread-1',turnId:'turn-1',itemId:'action',permissions:{network:{enabled:true}}};
    server.request(80,'item/permissions/requestApproval',params);
    server.request(81,'item/fileChange/requestApproval',params);
    server.request(82,'item/tool/requestUserInput',{...params,questions:[{id:'choice'}]}); await settle();
    expect(server.messages.find(x=>x.id===80).result).toEqual({permissions:{},scope:'turn'});
    expect(server.messages.find(x=>x.id===81).result).toEqual({decision:'decline'});
    expect(server.messages.find(x=>x.id===82).result).toEqual({answers:{choice:{answers:['A']}}});
    server.finish('turn-1','done'); await turn; client.close();
  });
  test('RPC deadline uses injected timer and stops owned process', async () => {
    const callbacks=new Set<()=>void>(); let killed=false; const server=new Server(); server.kill=()=>{killed=true;return true;};
    server.stdin=new Writable({write:(_chunk,_enc,done)=>done()});
    const timers:any={now:()=>0,setTimer:(fn:()=>void)=>{callbacks.add(fn);return fn;},clearTimer:(fn:()=>void)=>callbacks.delete(fn)};
    const client=new CodexConversation({spawn:()=>server as any,timers}); const start=client.start({cwd:process.cwd()}).catch(error=>error);
    for(const fn of callbacks) fn(); expect((await start).message).toContain('timed out'); expect(killed).toBe(true); expect(callbacks.size).toBe(0);
  });
  test('interrupt invalidates owner callback before server completion', async () => {
    let respond!:(decision:'allow')=>void; let signal!:AbortSignal;
    const {client,server}=setup({onApproval:(request:any)=>{signal=request.signal;return new Promise(resolve=>respond=resolve);}});
    await client.start({cwd:process.cwd()}); const turn=client.turn('work').catch(error=>error); await settle();
    server.request(83,'item/commandExecution/requestApproval',{threadId:'thread-1',turnId:'turn-1',itemId:'cmd'}); await settle();
    const interrupt=client.interrupt(); const rpc=server.messages.find(x=>x.method==='turn/interrupt'); server.reply(rpc.id,{}); await interrupt;
    expect(signal.aborted).toBe(true); respond('allow'); await settle(); expect(server.messages.find(x=>x.id===83)).toBeUndefined();
    server.note('turn/completed',{threadId:'thread-1',turn:{id:'turn-1',status:'interrupted'}}); expect((await turn).message).toContain('interrupted'); client.close();
  });
});

test('owner callback remains visible as busy until settled after turn close',async()=>{
 let respond!:(decision:'allow')=>void;
 const {client,server}=setup({onApproval:()=>new Promise(resolve=>respond=resolve)});await client.start({cwd:process.cwd()});const turn=client.turn('work').catch(error=>error);await settle();
 server.request(84,'item/commandExecution/requestApproval',{threadId:'thread-1',turnId:'turn-1',itemId:'cmd'});await settle();client.close();await turn;expect(client.busy()).toBe(true);respond('allow');await settle();expect(client.busy()).toBe(false);expect(server.messages.find(x=>x.id===84)).toBeUndefined();
});

test('Telegram disables prompts and inherits the owners access profile on start and resume', async () => {
  for (const threadId of [undefined, 'thread-1']) {
    const {client,server} = setup();
    try {
      await client.start({cwd:process.cwd(),threadId});
      const request = server.messages.find(x => x.method === (threadId ? 'thread/resume' : 'thread/start'));
      expect(request.params).toEqual({ cwd:process.cwd(), ...(threadId ? {threadId} : {}), approvalPolicy:'never' });
    } finally { client.close(); }
  }
});

test('Telegram images are attached as native inputs', async () => {
  const {client,server} = setup();
  await client.start({cwd:process.cwd()});
  try {
    const answer = client.turn('Look at this', ['photo.jpg']); await settle();
    expect(server.messages.find(x => x.method === 'turn/start').params.input).toEqual([
      {type:'text',text:'Look at this',text_elements:[]}, {type:'localImage',path:'photo.jpg'},
    ]);
    server.finish('turn-1','done'); await answer;
  } finally { client.close(); }
});

test('the Telegram file service is configured when resuming an existing Codex thread', async () => {
  const telegramMcp = {url:'http://127.0.0.1:123/engineer/files',http_headers:{Authorization:'Bearer fixture'}};
  const {client,server} = setup({ telegramMcp });
  await client.start({cwd:process.cwd(),threadId:'thread-1'});
  try {
    expect(server.messages.find(x => x.method === 'thread/resume').params.config?.mcp_servers.raf_telegram).toEqual(telegramMcp);
  } finally { client.close(); }
});
test('completed work is reported to the caller with native turn identity and tool results', async () => {
  const {client,server} = setup();
  const reports: unknown[] = [];
  await client.start({cwd:process.cwd()});
  try {
    const answer = client.turn('Work', [], (turn: unknown) => reports.push(turn));
    await settle();
    const item = { id:'cmd',type:'commandExecution',command:'git status',aggregatedOutput:'clean',status:'completed',exitCode:0 };
    server.note('item/completed',{threadId:'thread-1',turnId:'foreign',item});
    server.note('item/completed',{threadId:'thread-1',turnId:'turn-1',item});
    expect(reports).toEqual([]);
    server.finish('turn-1','Done');
    expect(await answer).toBe('Done');
    expect(reports).toEqual([{threadId:'thread-1',turnId:'turn-1',items:[item]}]);
  } finally { client.close(); }
});

test('commentary is shown before the native turn completes and is not repeated in the answer', async () => {
  const {client,server} = setup();
  const progress: string[] = [];
  await client.start({cwd:process.cwd()});
  try {
    const answer = client.turn('Work', [], undefined, (_id: string, text: string) => progress.push(text));
    await settle();
    const commentary = {id:'step',type:'agentMessage',phase:'commentary',text:'Choose a route next.'};
    for (const turnId of ['foreign','turn-1','turn-1']) server.note('item/completed',{threadId:'thread-1',turnId,item:commentary});
    expect(progress).toEqual(['Choose a route next.']);
    server.note('turn/completed',{threadId:'thread-1',turn:{id:'turn-1',status:'completed',items:[]}});
    expect(await answer).toBe('');
  } finally { client.close(); }
});

test('RAF delegation and question guidance reach both new and resumed Telegram conversations', async () => {
  for (const threadId of [undefined, 'thread-1']) {
    const {client,server} = setup({
      telegramMcp: {url:'http://127.0.0.1:123/engineer/files',http_headers:{}},
      developerInstructions: async () => 'Use the RAF delegation ladder.',
    });
    try {
      await client.start({cwd:process.cwd(),threadId});
      const {params} = server.messages.find(x => x.method === (threadId ? 'thread/resume' : 'thread/start'));
      expect(params.developerInstructions).toContain('Use the RAF delegation ladder.');
      expect(params.developerInstructions).toContain('tg_ask_user');
      expect(params.approvalPolicy).toBe('never');
    } finally { client.close(); }
  }
});
