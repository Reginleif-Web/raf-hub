import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { runRig, type RigInvocation } from './rig';

export type CodexReflectionInput = {
  cwd: string;
  session_id: string;
  turn_id: string;
  owner_text: string;
  last_assistant_message: string;
  history?: readonly { role: 'user' | 'assistant' | 'reflection'; text: string }[];
  items?: readonly Record<string, unknown>[];
  origin: 'owner' | 'reflection';
};

const HOOK_RECORD = 'setting:reflection:hook:Stop::reflect.py';
const WAKE_PREFIX = '[reflect-catchup] ';

function reflectionInvocation(rigDir: string, input: CodexReflectionInput): RigInvocation | undefined {
  let contents: string;
  try { contents = readFileSync(join(rigDir, 'state.json'), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const state = JSON.parse(contents);
  if (state?.features?.reflection !== true) return undefined;
  const stored = state.records?.[HOOK_RECORD];
  const hook = typeof stored === 'string' ? JSON.parse(stored)?.value : undefined;
  const repo = state.paths?.repo;
  if (typeof repo !== 'string' || !isAbsolute(repo)
    || hook?.type !== 'command' || hook.asyncRewake !== true
    || typeof hook.command !== 'string' || !isAbsolute(hook.command)
    || !Array.isArray(hook.args) || hook.args.length !== 3
    || hook.args[0] !== '-X' || hook.args[1] !== 'utf8'
    || typeof hook.args[2] !== 'string' || !isAbsolute(hook.args[2])
    || relative(join(repo, 'features', 'reflection', 'hooks', 'reflect.py'), hook.args[2]) !== '') {
    throw new Error('Invalid installed RAF reflection hook');
  }
  return { argv: [hook.command, ...hook.args, '--codex-telegram'], verbatim: false, stdin: JSON.stringify(input) };
}

/** Reuse the installed hook in its own process. Its judges apply their normal budgets and cleanup. */
export async function runCodexReflection(
  rigDir: string,
  input: CodexReflectionInput,
  run: typeof runRig = runRig,
): Promise<string | undefined> {
  if (input.origin !== 'owner') return undefined;
  const invocation = reflectionInvocation(rigDir, input);
  if (!invocation) return undefined;
  const result = await run(invocation);
  if (result.code === 0) return undefined;
  if (result.code === 2 && result.stderr.startsWith(WAKE_PREFIX)) return result.stderr;
  if (result.code === 3) throw new Error('Review was interrupted and has no saved verdict; it will not be charged again');
  throw new Error(`Reflection hook failed (exit ${result.code})`);
}
