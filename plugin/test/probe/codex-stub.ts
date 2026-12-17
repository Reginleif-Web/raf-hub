// A local stand-in for the model: a Responses API endpoint that records every request body, so the INSTALLED Codex
// app-server can be driven without an account. Used only by the opt-in probe tests in this folder.
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodexConversationOptions } from '../../src/hub/codex-conversation.ts';

export type Stub = { url: string; bodies: any[]; usage: { total: number }; reply: { text: string }; stop(): void };

export function startStub(): Stub {
  const bodies: any[] = [];
  const usage = { total: 1000 };
  const reply = { text: 'stub answer' };
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/responses')) return new Response('{}', { status: 404 });
      bodies.push(await request.json());
      const n = bodies.length;
      const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      const text = sse('response.created', { response: { id: `resp_${n}` } })
        + sse('response.output_item.done', { item: { type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: reply.text }] } })
        + sse('response.completed', { response: { id: `resp_${n}`, usage: { input_tokens: usage.total, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: usage.total + 5 } } });
      return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, bodies, usage, reply, stop: () => server.stop(true) };
}

/** A Codex home whose only provider is the stub; the owner's real home is never read or written. */
export function stubHome(home: string, baseUrl: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.toml'), ['model = "stub-model"', 'model_provider = "stub"', '[model_providers.stub]', 'name = "stub"',
    `base_url = "${baseUrl}"`, 'wire_api = "responses"', 'requires_openai_auth = false', 'supports_websockets = false', ''].join('\n'));
}

export const spawnIn = (home: string): NonNullable<CodexConversationOptions['spawn']> =>
  (executable, args, options) => nodeSpawn(executable, args, { ...options, env: { ...process.env, CODEX_HOME: home } }) as never;

export const developerText = (body: any): string =>
  (body.input ?? []).filter((item: any) => item.role === 'developer').map((item: any) => (item.content ?? []).map((part: any) => part.text).join('')).join('\n----\n');
