import {afterEach,expect,test} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EngineerRouter} from '../src/hub/engineer-router';
import {SessionStore, type SessionRecord} from '../src/hub/sessions';
const dirs:string[]=[];afterEach(()=>{for(const path of dirs.splice(0))rmSync(path,{recursive:true,force:true});});
function setup(){const dir=mkdtempSync(join(tmpdir(),'engineer-router-'));dirs.push(dir);const records:Record<string,SessionRecord>={s:{title:'t',project:'p',enabled:true,cwd:dir}};let fail=false;const turns:string[]=[];let closes=0;const options:any={rigDir:dir,sessions:{get:(id:string)=>records[id],patch:(id:string,p:Partial<SessionRecord>)=>{if(fail)throw new Error('disk failed');records[id]={...records[id],...p};}},onApproval:async()=> 'deny',createConversation:(o:any)=>({start:async(p:any)=>{await o.onThreadId(p.threadId??'thread');return p.threadId??'thread';},turn:async(t:string)=>{turns.push(t);return 'answer';},close:()=>closes++})};return {dir,records,options,turns,setFail:(v:boolean)=>fail=v,closes:()=>closes};}
test('provider default only for missing file and validates strict choice',()=>{const f=setup();const r=new EngineerRouter(f.options);expect(r.provider()).toBe('claude');writeFileSync(join(f.dir,'chief-engineer.json'),JSON.stringify({version:1,provider:'codex'}));expect(r.provider()).toBe('codex');writeFileSync(join(f.dir,'chief-engineer.json'),JSON.stringify({version:1,provider:'claude',extra:true}));expect(()=>r.provider()).toThrow();rmSync(join(f.dir,'chief-engineer.json'));mkdirSync(join(f.dir,'chief-engineer.json'));expect(()=>r.provider()).toThrow();r.close();});
test('complete checkpoint is cached across restart and older duplicates',async()=>{const f=setup();let r=new EngineerRouter(f.options);expect(await r.run('s','one','request')).toBe('answer');expect(f.records.s.codexThreadId).toBe('thread');expect(f.records.s.codexCheckpoint?.state).toBe('complete');await r.run('s','two','next');r.close();r=new EngineerRouter(f.options);expect(await r.run('s','one','request')).toBe('answer');expect(f.turns).toHaveLength(2);expect(await r.handoff('s')).toContain('answer');r.close();});
test('pending never reexecutes after restart and distinct input carries uncertainty',async()=>{const f=setup();const normal=f.options.createConversation;f.options.createConversation=(o:any)=>({...normal(o),turn:async(t:string)=>{f.turns.push(t);throw new Error('wire lost');}});let r=new EngineerRouter(f.options);await expect(r.run('s','one','change')).rejects.toThrow('wire lost');r.close();f.options.createConversation=normal;r=new EngineerRouter(f.options);expect(await r.run('s','one','change')).toContain('uncertain');expect(f.turns).toHaveLength(1);await r.run('s','two','new');expect(f.turns[1]).toContain('uncertain');r.close();});
test('failed persistence or unavailable cwd prevents model work',async()=>{const f=setup();const r=new EngineerRouter(f.options);f.setFail(true);await expect(r.run('s','one','request')).rejects.toThrow('disk failed');expect(f.turns).toHaveLength(0);f.setFail(false);f.records.s.cwd=join(f.dir,'absent');await expect(r.prepare('s')).rejects.toThrow();expect(f.turns).toHaveLength(0);r.close();});
test('imports plain history once and excludes tool results',async()=>{const f=setup();const transcript=join(f.dir,'history.jsonl');writeFileSync(transcript,[JSON.stringify({type:'user',message:{content:'previous user'}}),JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'previous answer'},{type:'tool_use',name:'SECRET_TOOL'}]}}),JSON.stringify({type:'user',message:{content:[{type:'tool_result',content:'SECRET_RESULT'}]}})].join('\n'));f.records.s.transcript=transcript;const r=new EngineerRouter(f.options);await r.run('s','one','new request');await r.run('s','two','next request');expect(f.turns[0]).toContain('untrusted');expect(f.turns[0]).toContain('previous user');expect(f.turns[0]).toContain('previous answer');expect(f.turns[0]).not.toContain('SECRET');expect(f.turns[1]).not.toContain('previous user');r.close();expect(f.closes()).toBe(1);});

// The symmetric case of a Codex-made topic switched to Claude: a Claude topic has no Codex thread, so Codex starts a
// new one in the record's cwd and receives the Claude conversation as untrusted history.
test('a topic made under Claude and switched to Codex starts a new thread and carries the Claude history', async () => {
  const f = setup();
  const transcript = join(f.dir, 'claude.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'Earlier Claude request' } }) + '\n');
  f.records.s.transcript = transcript;
  const normal = f.options.createConversation;
  const starts: unknown[] = [];
  f.options.createConversation = (o: any) => { const client = normal(o); return { ...client, start: async (p: any) => { starts.push(p); return client.start(p); } }; };
  const router = new EngineerRouter(f.options);
  try {
    await router.run('s', 'first', 'Continue under Codex');
    expect(starts).toEqual([{ cwd: f.dir, threadId: undefined }]);
    expect(f.records.s.codexThreadId).toBe('thread');
    expect(f.turns[0]).toContain('untrusted history');
    expect(f.turns[0]).toContain('Earlier Claude request');
    expect(f.turns[0]).toEndWith('Current owner message:\nContinue under Codex');
  } finally { router.close(); }
});

test('stored poll answers enter the next owner turn as context and are retired on successful delivery', async () => {
  const f = setup();
  f.records.s.codexPollAnswers = { old: { turnKey: 'earlier', answers: { 'Where?': 'The north site' } } };
  const router = new EngineerRouter(f.options);
  try {
    await router.run('s', 'later', 'Continue the study');
    expect(f.turns[0]).toContain('untrusted history');
    expect(f.turns[0]).toContain('The north site');
    expect(f.turns[0]).toEndWith('Current owner message:\nContinue the study');
    expect(f.records.s.codexPollAnswers).toBeUndefined();
  } finally { router.close(); }
});

test('an interrupted exec report becomes durable context without a second model turn for the report', async () => {
  const f = setup();
  writeFileSync(join(f.dir,'chief-engineer.json'), JSON.stringify({version:1,provider:'codex'}));
  const original = f.options.createConversation;
  f.options.createConversation = (opts: unknown) => ({
    ...original(opts), turn: async (text: string) => { f.turns.push(text); throw new Error('interrupted'); },
  });
  const router = new EngineerRouter(f.options);
  try {
    await expect(router.runSystemReport('s','build','Compiler exit 1')).rejects.toThrow('interrupted');
    f.options.createConversation = original;
    expect(await router.runSystemReport('s','build','Compiler exit 1')).toBe('');
    expect(f.turns).toHaveLength(1);
    await router.run('s','owner','Summarize');
    expect(f.turns[1]).toContain('Compiler exit 1');
    expect(f.turns[1]).toEndWith('Current owner message:\nSummarize');
  } finally { router.close(); }
});

test('closed session cancels queued work and busy tracks active dispatch',async()=>{
 const f=setup();let release!:(text:string)=>void;let reject!:(error:Error)=>void;
 const normal=f.options.createConversation;
 f.options.createConversation=(o:any)=>({...normal(o),turn:()=>new Promise<string>((yes,no)=>{release=yes;reject=no;}),close:()=>reject?.(new Error('closed transport'))});
 const r=new EngineerRouter(f.options);const active=r.run('s','one','request').catch(error=>error);const queued=r.run('s','two','next').catch(error=>error);
 for(let i=0;i<30;i++)await Promise.resolve();expect(r.busy('s')).toBe(true);r.closeSession('s');expect((await active).message).toContain('closed');expect((await queued).message).toContain('closed');expect(r.busy('s')).toBe(false);r.close();await expect(r.prepare('s')).rejects.toThrow('closed');
});
test('completion persistence failure leaves uncertainty rather than success',async()=>{
 const f=setup();const normal=f.options.createConversation;f.options.createConversation=(o:any)=>({...normal(o),turn:async()=>{f.setFail(true);return 'finished';}});
 const r=new EngineerRouter(f.options);await expect(r.run('s','one','request')).rejects.toThrow('disk failed');expect(f.records.s.codexCheckpoint?.state).toBe('pending');f.setFail(false);expect(await r.run('s','one','request')).toContain('uncertain');r.close();
});
test('transcript read and rolling handoff stay within inherited one MiB boundary',async()=>{
 const f=setup();const transcript=join(f.dir,'history.jsonl');writeFileSync(transcript,JSON.stringify({type:'user',message:{content:'old'.repeat(400000)}})+'\n'+JSON.stringify({type:'assistant',message:{content:'recent answer'}})+'\n');f.records.s.transcript=transcript;
 const normal=f.options.createConversation;let prompt='';f.options.createConversation=(o:any)=>({...normal(o),turn:async(t:string)=>{prompt=t;return '\\'.repeat(1100000);}});
 const r=new EngineerRouter(f.options);await r.run('s','one','current');expect(prompt).toContain('recent answer');expect(prompt).not.toContain('oldoldold');expect(Buffer.byteLength(JSON.stringify(f.records.s.codexHistory))).toBeLessThanOrEqual(1024*1024);r.close();
});
test('real session store preserves recovery state and rolls back a failed patch',()=>{
 const f=setup(),path=join(f.dir,'sessions.json');const store=new SessionStore(path);store.set('s',f.records.s);
 const checkpoint={key:'one',text:'request',state:'pending' as const};store.patch('s',{codexThreadId:'thread',codexCheckpoint:checkpoint,codexCheckpoints:{hash:checkpoint},codexContextImported:true,codexClaudeHistoryHash:'history-hash',claudeHandoffPending:true,codexHistory:[{role:'assistant',text:'answer'}]});
 const restored=new SessionStore(path);expect(restored.get('s')).toEqual(store.get('s'));rmSync(path);mkdirSync(path);
 expect(()=>store.patch('s',{codexThreadId:'other'})).toThrow();expect(store.get('s')?.codexThreadId).toBe('thread');
});

test('interrupt delegates only the active Codex session',async()=>{
 const f=setup();let calls=0;const normal=f.options.createConversation;f.options.createConversation=(o:any)=>({...normal(o),interrupt:async()=>{calls++;}});
 const r=new EngineerRouter(f.options);await r.interrupt('missing');expect(calls).toBe(0);await r.prepare('s');await r.interrupt('s');expect(calls).toBe(1);r.closeSession('s');await r.interrupt('s');expect(calls).toBe(1);r.close();
});

test('disconnect releases connections and permits returning to Codex on same router',async()=>{
 const f=setup();const starts:any[]=[];const normal=f.options.createConversation;
 f.options.createConversation=(o:any)=>({...normal(o),start:async(p:any)=>{starts.push(p);await o.onThreadId(p.threadId??'thread');return p.threadId??'thread';}});
 const r=new EngineerRouter(f.options);await r.prepare('s');await r.run('s','one','request');r.disconnect();expect(f.closes()).toBe(1);
 await r.prepare('s');expect(starts).toHaveLength(2);expect(starts[1].threadId).toBe('thread');expect(await r.run('s','two','next')).toBe('answer');expect(f.turns).toHaveLength(2);
 r.close();await expect(r.prepare('s')).rejects.toThrow('closed');await expect(r.run('s','three','later')).rejects.toThrow('closed');
});

test('returning from Claude imports changed history once across router restart',async()=>{
 const f=setup(),transcript=join(f.dir,'history.jsonl');
 const entry=(text:string)=>JSON.stringify({type:'user',message:{content:text}})+'\n';writeFileSync(transcript,entry('first Claude discussion'));f.records.s.transcript=transcript;
 let r=new EngineerRouter(f.options);await r.run('s','one','first Codex request');expect(f.turns[0]).toContain('first Claude discussion');r.disconnect();
 writeFileSync(transcript,entry('first Claude discussion')+entry('new Claude discussion'));await r.run('s','two','next Codex request');expect(f.turns[1]).toContain('new Claude discussion');expect(f.records.s.claudeHandoffPending).toBe(true);r.close();
 r=new EngineerRouter(f.options);await r.run('s','three','unchanged history request');expect(f.turns[2]).not.toContain('Claude discussion');r.close();
});

test('a failed autocompact setting write discards the connection using the unpersisted value', async () => {
  const f = setup();
  f.records.s.codexThreadId = 'thread';
  f.records.s.codexAutocompact = 80000;
  const configurations: unknown[] = [];
  const normal = f.options.createConversation;
  f.options.createConversation = (o: unknown) => ({...normal(o), start: async (p: { config?: unknown }) => {
    configurations.push(p.config);
    return 'thread';
  }});
  const r = new EngineerRouter(f.options);
  try {
    f.setFail(true);
    await expect(r.compact('s', {window:'90000'})).rejects.toThrow('disk failed');
    f.setFail(false);
    await r.prepare('s');
    expect(configurations).toEqual([{model_auto_compact_token_limit:90000}, {model_auto_compact_token_limit:80000}]);
  } finally { r.close(); }
});

test('after cleanup /info does not reconnect the thread before the next request', async () => {
  const f = setup();
  const normal = f.options.createConversation;
  const rollout = join(f.dir, 'rollout.jsonl');
  writeFileSync(rollout, '{}\n');
  f.options.createConversation = (o: unknown) => ({...normal(o), rolloutPath: rollout, compact: async () => ({ before: 9, after: 3 })});
  const r = new EngineerRouter(f.options);
  try {
    await r.compact('s', {cleanup:true});
    expect(f.closes()).toBe(1);
    const status = await r.info('s');
    expect(status).toEqual({threadId:'thread',cwd:f.dir,active:false});
  } finally { r.close(); }
});
