import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCodexReflection, type CodexReflectionInput } from '../src/hub/codex-reflection';
import type { RigInvocation } from '../src/hub/rig';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-reflection-'));
  dirs.push(dir);
  const repo = join(dir, 'raf checkout');
  const python = join(dir, 'Python with spaces', 'python');
  const script = join(repo, 'features', 'reflection', 'hooks', 'reflect.py');
  const record = JSON.stringify({ value: { type: 'command', command: python, args: ['-X', 'utf8', script], asyncRewake: true } });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    paths: { repo }, features: { reflection: enabled }, records: { 'setting:reflection:hook:Stop::reflect.py': record },
  }));
  const input: CodexReflectionInput = {
    cwd: repo, session_id: 'session', turn_id: 'turn', origin: 'owner',
    owner_text: 'check ^ command\n', last_assistant_message: 'an answer',
  };
  return { dir, python, script, input };
}

test('uses the installed reflection command and carries owner text over stdin', async () => {
  const { dir, python, script, input } = fixture();
  const invocations: RigInvocation[] = [];
  const wake = '[reflect-catchup] Review findings';
  const reason = await runCodexReflection(dir, input, async invocation => {
    invocations.push(invocation);
    return { code: 2, stdout: '', stderr: wake };
  });
  expect(reason).toBe(wake);
  expect(invocations).toEqual([{ argv: [python, '-X', 'utf8', script, '--codex-telegram'], verbatim: false, stdin: JSON.stringify(input) }]);
});

test('ignores disabled reflection and wake turns before invoking a process', async () => {
  const disabled = fixture(false);
  const enabled = fixture();
  const unexpected = async () => { throw new Error('Review must not start'); };
  expect(await runCodexReflection(disabled.dir, disabled.input, unexpected)).toBeUndefined();
  expect(await runCodexReflection(enabled.dir, { ...enabled.input, origin: 'reflection' }, unexpected)).toBeUndefined();
});

test('a process error cannot become a follow-up prompt', async () => {
  const { dir, input } = fixture();
  await expect(runCodexReflection(dir, input, async () => ({ code: 2, stdout: '', stderr: 'SyntaxError' }))).rejects.toThrow('Reflection hook failed');
  expect(await runCodexReflection(dir, input, async () => ({ code: 0, stdout: '', stderr: '[reflect-catchup]' }))).toBeUndefined();
});
