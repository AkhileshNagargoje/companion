import { ModelUnavailable } from "@companion/shared";
import type { ModelRequest, ModelTask } from "@companion/shared";
import { ANALYSIS_SCHEMA } from "./analysis.ts";
import { readLines } from "./read-lines.ts";
import { REFLECTION_SCHEMA } from "./reflection.ts";
import type { Provider } from "./router.ts";

/** One cloud model behind an OpenAI-style `chat/completions` address. Gemini, Groq and Workers AI all offer it. */
export interface CloudModel {
  /** Without `/chat/completions`. The service itself, not Cloudflare AI Gateway, which keeps logs of chats. */
  baseUrl: string;
  model: string;
  /** From Worker secrets. Never logged. */
  apiKey: string;
  /**
   * How much the model may think first. Keep it as low as the model allows.
   * "off" is for Workers AI, where Gemma and GLM ignore `reasoning_effort` and need their own switch.
   */
  reasoningEffort?: "off" | "none" | "minimal" | "low";
  headers?: Record<string, string>;
}

/** Her normal-mode model. Chosen on 25 December 2026 because it sounded most like her. */
const SAFE_MODEL = "@cf/google/gemma-4-26b-a4b-it";

/**
 * Turns text into 768 numbers for memory search. Chosen because it finds memories from Hinglish
 * messages too. Another model needs a new Vectorize index and a new `MIN_SIMILARITY`.
 */
const EMBED_MODEL = "@cf/google/embeddinggemma-2";

/** The normal setup: one Workers AI model for every job. Both values come from Worker secrets. */
export function workersAiModels(accountId: string, apiKey: string): Record<ModelTask, CloudModel[]> {
  const models: CloudModel[] = [
    { baseUrl: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`, model: SAFE_MODEL, apiKey, reasoningEffort: "off" },
  ];
  return { chat: models, analysis: models, summary: models, reflection: models };
}

export interface CloudConfig {
  /** In order of preference. The next one is tried when a model is out of quota or down. */
  models: Record<ModelTask, CloudModel[]>;
  /** Workers AI, for embeddings. */
  ai: { run(model: string, input: { input: string[] }): Promise<unknown> };
  fetch?: typeof fetch;
}

const TIMEOUT_MS = 60_000;
/** Thinking counts as output, so without room for it a reply can be cut off or empty. */
const ROOM_FOR_THINKING = 700;
const SCHEMAS: Partial<Record<ModelTask, object>> = { analysis: ANALYSIS_SCHEMA, reflection: REFLECTION_SCHEMA };

export function createCloud(config: CloudConfig): Provider {
  const send = config.fetch ?? fetch;

  async function* attempt(target: CloudModel, req: ModelRequest): AsyncGenerator<string> {
    let response: Response;
    try {
      response = await send(`${target.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${target.apiKey}`, ...target.headers },
        body: JSON.stringify(toBody(target, req)),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new ModelUnavailable("offline");
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new ModelUnavailable(response.status === 429 ? "quota" : response.status >= 500 ? "offline" : "error");
    }
    if (SCHEMAS[req.task]) {
      const { text, finish } = readChoice(await response.text().catch(() => ""));
      if (finish !== "stop") throw new ModelUnavailable("error");
      if (text) yield text;
      return;
    }
    let finished = false;
    for await (const line of readLines(response.body)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") break;
      const { text, finish } = readChoice(data);
      if (text) yield text;
      // Anything but a normal end, such as "content_filter", means this is not a real reply.
      if (finish && finish !== "stop" && finish !== "length") throw new ModelUnavailable("error");
      if (finish) finished = true;
    }
    if (!finished) throw new ModelUnavailable("offline");
  }

  return {
    async *stream(req) {
      // The router already guarantees this. Checked again because a mistake here would leak private text.
      if (req.mode !== "safe") throw new ModelUnavailable("error");

      let failure = new ModelUnavailable("offline");
      for (const target of config.models[req.task]) {
        let started = false;
        try {
          for await (const text of attempt(target, req)) {
            started = true;
            yield { text, model: target.model };
          }
          if (started) return;
          failure = new ModelUnavailable("error"); // An empty reply.
        } catch (error) {
          if (!(error instanceof ModelUnavailable)) throw error;
          // Half of a reply is already on the screen, and another model would not continue it.
          if (started) throw error;
          // "quota" explains the most: she is tired until tomorrow.
          if (failure.reason !== "quota") failure = error;
        }
      }
      throw failure;
    },

    async embed(texts) {
      const result = await config.ai.run(EMBED_MODEL, { input: texts }).catch(() => null);
      const data = (result as { data?: { embedding?: number[] }[] } | null)?.data;
      if (!Array.isArray(data) || data.length !== texts.length) throw new ModelUnavailable("error");
      return data.map(({ embedding }) => {
        if (!Array.isArray(embedding) || embedding.length === 0) throw new ModelUnavailable("error");
        return embedding;
      });
    },
  };
}

function toBody({ model, reasoningEffort }: CloudModel, req: ModelRequest): object {
  const schema = SCHEMAS[req.task];
  const thinks = reasoningEffort !== "off" && reasoningEffort !== "none";
  return {
    model,
    // Groq cannot stream an answer with a fixed JSON format.
    stream: !schema,
    max_tokens: req.maxTokens + (thinks ? ROOM_FOR_THINKING : 0),
    ...(reasoningEffort === "off"
      ? { chat_template_kwargs: { enable_thinking: false } }
      : reasoningEffort && { reasoning_effort: reasoningEffort }),
    // Chat keeps the model's own temperature. Background jobs should be steady, not creative.
    ...(req.task !== "chat" && { temperature: 0.2 }),
    ...(schema && { response_format: { type: "json_schema", json_schema: { name: req.task, strict: true, schema: withoutLimits(schema) } } }),
    messages: [
      { role: "system", content: req.system },
      ...req.messages.map(({ role, text }) => ({ role: role === "her" ? "assistant" : "user", content: text })),
    ],
  };
}

/** Strict mode does not promise to support `maxItems`. The parsers cut long lists anyway. */
function withoutLimits(schema: object): unknown {
  return JSON.parse(JSON.stringify(schema, (key, value: unknown) => (key === "maxItems" ? undefined : value)));
}

type Content = { content?: unknown };

/** Reads a streamed part (`delta`) or a whole answer (`message`). */
function readChoice(data: string): { text: string; finish: string | null } {
  try {
    const chunk = JSON.parse(data) as { error?: unknown; choices?: { delta?: Content; message?: Content; finish_reason?: unknown }[] };
    if (chunk.error) return { text: "", finish: "error" };
    const choice = chunk.choices?.[0];
    const content = (choice?.delta ?? choice?.message)?.content;
    return {
      text: typeof content === "string" ? content : "",
      finish: typeof choice?.finish_reason === "string" ? choice.finish_reason : null,
    };
  } catch {
    return { text: "", finish: "error" };
  }
}
