// A local stand-in for the model: a Responses API endpoint that records every request body, so the INSTALLED Codex
// app-server can be driven without an account. Used only by the opt-in probe tests in this folder.
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodexConversationOptions } from '../../src/hub/codex-conversation.ts';

/**
 * One scripted model response. A request takes the next step; with an empty script the model answers `reply.text`.
 * `commentary` is an assistant message item with phase "commentary" (what the engineer says before acting);
 * `call` is a function call to the tool whose name ends with `tool`, its arguments the JSON of `args`;
 * a step without `call` ends with a final-answer message (`final`, else `reply.text`).
 */
export type ScriptStep = { commentary?: string; call?: { tool: string; args: unknown; id?: string }; final?: string };
export type Stub = { url: string; bodies: any[]; usage: { total: number }; reply: { text: string }; script: ScriptStep[]; stop(): void };

/** The model-visible tools of a request: plain functions, and functions inside a namespace (how MCP tools are offered). */
export function toolsOf(body: any): { name: string; namespace?: string }[] {
  const out: { name: string; namespace?: string }[] = [];
  const walk = (list: any[], namespace?: string) => {
    for (const tool of list ?? []) {
      if (Array.isArray(tool.tools)) walk(tool.tools, tool.name);
      else if (typeof tool.name === 'string') out.push({ name: tool.name, ...(namespace ? { namespace } : {}) });
    }
  };
  walk(body.tools ?? []);
  return out;
}

/**
 * The function_call_output items a request carries, by call id, their output as one string. An MCP tool's output comes
 * as a list of text parts after a "Wall time" line (Codex 0.172.0): the parts after it are the tool's own text.
 */
export function callOutputs(body: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of body.input ?? []) {
    if (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output') continue;
    out[item.call_id] = typeof item.output === 'string' ? item.output
      : Array.isArray(item.output) ? item.output.filter((part: any) => typeof part.text === 'string' && !part.text.startsWith('Wall time:')).map((part: any) => part.text).join('\n').replace(/^Output:\n?/, '')
      : JSON.stringify(item.output);
  }
  return out;
}

export function startStub(): Stub {
  const bodies: any[] = [];
  const usage = { total: 1000 };
  const reply = { text: 'stub answer' };
  const script: ScriptStep[] = [];
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/responses')) return new Response('{}', { status: 404 });
      const body = await request.json();
      bodies.push(body);
      const n = bodies.length;
      const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      const message = (id: string, text: string, phase?: string) => sse('response.output_item.done', { item: { type: 'message', role: 'assistant', id, ...(phase ? { phase } : {}), content: [{ type: 'output_text', text }] } });
      const step = script.shift();
      let items: string;
      if (!step) items = message(`msg_${n}`, reply.text);
      else {
        items = step.commentary ? message(`msg_${n}_c`, step.commentary, 'commentary') : '';
        if (step.call) {
          const tool = toolsOf(body).find(t => t.name.endsWith(step.call!.tool));
          if (!tool) throw new Error(`the stub's request ${n} offers no tool ending with ${step.call.tool}: ${JSON.stringify(toolsOf(body))}`);
          const id = step.call.id ?? `call_${++calls}`;
          items += sse('response.output_item.done', { item: { type: 'function_call', id: `fc_${id}`, call_id: id, name: tool.name, ...(tool.namespace ? { namespace: tool.namespace } : {}), arguments: JSON.stringify(step.call.args) } });
        } else items += message(`msg_${n}`, step.final ?? reply.text, 'final_answer');
      }
      const text = sse('response.created', { response: { id: `resp_${n}` } })
        + items
        + sse('response.completed', { response: { id: `resp_${n}`, usage: { input_tokens: usage.total, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: usage.total + 5 } } });
      return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, bodies, usage, reply, script, stop: () => server.stop(true) };
}

/** A Codex home whose only provider is the stub; the owner's real home is never read or written. */
export function stubHome(home: string, baseUrl: string, extra: string[] = []): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.toml'), ['model = "stub-model"', 'model_provider = "stub"', ...extra, '[model_providers.stub]', 'name = "stub"',
    `base_url = "${baseUrl}"`, 'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', ''].join('\n'));
}

export const spawnIn = (home: string): NonNullable<CodexConversationOptions['spawn']> =>
  (executable, args, options) => nodeSpawn(executable, args, { ...options, env: { ...process.env, CODEX_HOME: home } }) as never;

export const developerText = (body: any): string =>
  (body.input ?? []).filter((item: any) => item.role === 'developer').map((item: any) => (item.content ?? []).map((part: any) => part.text).join('')).join('\n----\n');
