import { describe, test, expect } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { CodexConversation } from '../src/hub/codex-conversation';

class Server extends EventEmitter {
  stdout = new PassThrough(); stderr = new PassThrough(); messages: any[] = [];
  stdin = new Writable({ write: (chunk, _enc, done) => { const m = JSON.parse(String(chunk)); this.messages.push(m); if (m.method === 'initialize') this.reply(m.id, {}); if (m.method === 'thread/start' || m.method === 'thread/resume') this.reply(m.id, { thread: { id: 'thread-1' } }); if (m.method === 'turn/start') { const id = `turn-${this.messages.filter(x => x.method === 'turn/start').length}`; this.reply(m.id, { turn: { id } }); this.note('turn/started', { threadId: 'thread-1', turn: { id } }); } done(); } });
  kill() { this.emit('exit', 0); return true; }
  reply(id: number | string, result: any) { this.stdout.write(JSON.stringify({ id, result }) + '\n'); }
  note(method: string, params: any) { this.stdout.write(JSON.stringify({ method, params }) + '\n'); }
  request(id: number, method: string, params: any) { this.stdout.write(JSON.stringify({ id, method, params }) + '\n'); }
  finish(id: string, text: string) { this.note('item/completed', { threadId: 'thread-1', turnId: id, item: { id: 'msg', type: 'agentMessage', phase: 'final_answer', text } }); this.note('turn/completed', { threadId: 'thread-1', turn: { id, status: 'completed', items: [] } }); }
}
const settle = async () => { for (let i=0;i<20;i++) await Promise.resolve(); };
const setup = (extra: any = {}) => { const server = new Server(); const client = new CodexConversation({ spawn: () => server as any, ...extra }); return { server, client }; };
describe('CodexConversation', () => {
  test('persists before work, preserves configuration and serializes turns', async () => {
    let persisted = false; const {client,server} = setup({ onThreadId: async () => { persisted = true; } });
    await client.start({ cwd: process.cwd() }); expect(persisted).toBe(true);
    expect(server.messages.find(x => x.method === 'thread/start').params).toEqual({ cwd: process.cwd(), approvalsReviewer: 'user', approvalPolicy: 'on-request', sandbox: 'workspace-write' });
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
