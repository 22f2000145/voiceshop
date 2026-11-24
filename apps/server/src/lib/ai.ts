import { z } from 'zod';

/**
 * Small client for free AI models, through the OpenAI-style API that both Groq and Gemini offer.
 * The model only ever *proposes*: output must match the schema, and the shopkeeper confirms before anything is saved.
 * Errors never contain the prompt, the answer or the key.
 */
export interface AiClient {
  json<T extends z.ZodType>(o: { name: string; schema: T; system: string; text: string; jpegBase64?: string }): Promise<z.infer<T>>;
}

export const AI_PROVIDERS = {
  groq: { base: 'https://api.groq.com/openai/v1', model: 'qwen/qwen3.8-27b', extra: { reasoning_effort: 'none' } },
  gemini: { base: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.5-flash-lite', extra: {} },
} as const;

export class HttpAi implements AiClient {
  constructor(
    private o: { base: string; model: string; key: string; extra?: Record<string, unknown>; timeoutMs?: number },
  ) {}

  async json<T extends z.ZodType>(r: { name: string; schema: T; system: string; text: string; jpegBase64?: string }): Promise<z.infer<T>> {
    const { $schema, ...schema } = z.toJSONSchema(r.schema) as Record<string, unknown>;
    const content = r.jpegBase64
      ? [{ type: 'text', text: r.text }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${r.jpegBase64}` } }]
      : r.text;
    let raw: unknown;
    try {
      const res = await fetch(`${this.o.base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.key}` },
        body: JSON.stringify({
          model: this.o.model,
          messages: [{ role: 'system', content: r.system }, { role: 'user', content }],
          response_format: { type: 'json_schema', json_schema: { name: r.name, strict: true, schema } },
          max_completion_tokens: 3000,
          ...this.o.extra,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.o.timeoutMs ?? (r.jpegBase64 ? 30_000 : 10_000)),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new AiError(res.status === 429 ? 'busy' : `http ${res.status}`);
      }
      raw = JSON.parse(((await res.json()) as any).choices[0].message.content);
    } catch (e) {
      throw e instanceof AiError ? e : new AiError('unavailable');
    }
    const out = r.schema.safeParse(raw);
    if (!out.success) throw new AiError('bad output');
    return out.data;
  }
}

export class AiError extends Error {}
