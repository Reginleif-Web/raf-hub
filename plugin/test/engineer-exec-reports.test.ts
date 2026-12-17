import { afterEach, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hub, type HubOptions } from '../src/hub/hub';
import { loadRuns, saveRuns, type ExecRun } from '../src/hub/exec-runs';
import { FakeExec } from './fake-exec';
import { memLogger, offlineApi, tempDir } from './helpers';
import { manualClock, turn } from './manual-clock';

const SESSION = '11111111-1111-4111-8111-111111111111';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture(owed: ExecRun[] = []) {
  const dir = tempDir();
  const clock = manualClock();
  const file = join(dir, 'exec-runs.json');
  saveRuns(file, owed);
  const sessionsFile = join(dir, 'sessions.json');
  writeFileSync(sessionsFile, JSON.stringify({ [SESSION]: { topicId: 12, title: 'project', project: 'project', enabled: true, cwd: dir } }));
  const api = offlineApi();
  const fake = new FakeExec();
  const reports: { session: string; id: string; text: string }[] = [];
  let provider: 'claude' | 'codex' = 'codex';
  let deliver = async (): Promise<string | undefined> => '';
  const hub = new Hub({
    port: 0, sessionsFile, execRunsFile: file, execClient: fake, execGraceMs: 0, execCheckMs: 1,
    outboxFile: join(dir, 'outbox.json'), filesDir: join(dir, 'files'), inboxDir: join(dir, 'inbox'),
    api, config: () => ({ groupId: '-1001', allowFrom: ['1234'] }), idleMs: 0, timers: clock,
    log: memLogger(), onExit() {}, engineerRouter: {
      provider: () => provider,
      runSystemReport: async (session: string, id: string, text: string) => {
        reports.push({ session, id, text });
        return deliver();
      },
    },
  } as unknown as HubOptions);
  hub['running'] = true;
  const claude: string[] = [];
  hub['conns'].add({ data: { sessionId: SESSION }, send: (text: string) => { claude.push(text); return 1; } } as never);
  const execs = hub['execs']!;
  execs.start();
  cleanups.push(() => { execs.stop(); hub['running'] = false; clock.dispose(); rmSync(dir, { recursive: true, force: true }); });
  return {
    hub, execs, fake, clock, file, reports, claude, settle: turn,
    provider: (next: typeof provider) => { provider = next; },
    delivery: (fn: typeof deliver) => { deliver = fn; },
  };
}

function owedReport(overrides: Partial<ExecRun> = {}): ExecRun {
  return { id: 'existing-exec', sessionId: SESSION, cwd: process.cwd(), messageId: 3, shell: 'bash',
    text: 'do diagnostics', state: 'ended', offset: 0, end: { kind: 'exit', code: 0, at: 1 },
    reported: false, reportTail: 'diagnostic result', ...overrides };
}

test('a topic shell command persists its selected provider and reports only to Codex', async () => {
  const f = fixture();
  f.hub['onExecCommand'](SESSION, 'bash', 'check project', {
    message_id: 50, date: 0, chat: { id: -1001, type: 'supergroup' },
  });
  await f.settle();
  const [rec] = loadRuns(f.file);
  expect(rec?.originProvider).toBe('codex');
  const id = f.fake.last();
  f.fake.write(id, 'failure output\n');
  f.fake.finish(id, { kind: 'exit', code: 1 });
  await f.clock.advance(1);
  await f.settle();
  expect(f.reports).toEqual([{ session: SESSION, id: rec!.id, text: expect.stringContaining('failure output') }]);
  expect(f.claude).toEqual([]);
  expect(loadRuns(f.file)[0]?.reported).toBe(true);
});

test('an owed Codex report survives failed delivery and can be acknowledged after retry', async () => {
  const f = fixture([owedReport({ originProvider: 'codex' })]);
  f.delivery(async () => { throw new Error('test delivery failure'); });
  await f.clock.advance(0);
  await f.settle();
  expect(f.reports.map(report => report.id)).toEqual(['existing-exec']);
  expect(loadRuns(f.file)[0]).toMatchObject({ reported: false, reportTail: 'diagnostic result' });
  f.delivery(async () => '');
  f.execs.retryCodexReports();
  f.execs.retryCodexReports();
  await f.settle();
  expect(f.reports.map(report => report.id)).toEqual(['existing-exec', 'existing-exec']);
  expect(f.claude).toEqual([]);
  expect(loadRuns(f.file)[0]?.reported).toBe(true);
});

test('a Codex report stays owed while Claude is selected and is delivered to Codex after switching back', async () => {
  const f = fixture([owedReport({ originProvider: 'codex' })]);
  f.provider('claude');
  f.delivery(async () => undefined);
  f.execs.retryCodexReports();
  await f.settle();
  expect(f.claude).toEqual([]);
  expect(loadRuns(f.file)[0]).toMatchObject({ reported: false, reportTail: 'diagnostic result' });
  f.provider('codex');
  f.delivery(async () => '');
  f.execs.retryCodexReports();
  await f.settle();
  expect(f.claude).toEqual([]);
  expect(loadRuns(f.file)[0]?.reported).toBe(true);
});

test('legacy reports without a provider still go to the Claude connection', async () => {
  const f = fixture([owedReport()]);
  f.execs.connected(SESSION);
  await f.settle();
  expect(f.reports).toEqual([]);
  expect(f.claude.map(line => JSON.parse(line)).some(message => message.type === 'inbound' && message.meta.exec_id === 'existing-exec')).toBe(true);
  expect(loadRuns(f.file)[0]?.reported).toBe(true);
});
