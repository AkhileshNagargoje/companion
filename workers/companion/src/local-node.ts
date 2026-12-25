import { ModelUnavailable } from "@companion/shared";
import type { ModelRequest, ModelTask } from "@companion/shared";
import { ANALYSIS_SCHEMA } from "./analysis.ts";
import type { Provider } from "./router.ts";
import { REFLECTION_SCHEMA } from "./reflection.ts";

/** Ollama on the owner's PC. */
export interface LocalNodeConfig {
  url: string;
  chatModel: string;
  embedModel: string;
  /** Extra headers, such as the Cloudflare Access service token. Comes from Worker secrets. */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

/** Covers loading the model from disk (about 30 s) plus a full reply. */
const TIMEOUT_MS = 120_000;
/** Cloudflare's own errors for a tunnel whose PC is off. */
const OFFLINE_STATUS = new Set([502, 503, 504, 521, 522, 523, 524, 530]);

const FORMATS: Partial<Record<ModelTask, object>> = { analysis: ANALYSIS_SCHEMA, reflection: REFLECTION_SCHEMA };

export function createLocalNode(config: LocalNodeConfig): Provider {
  const send = config.fetch ?? fetch;

  async function post(path: string, body: object): Promise<Response> {
    let response: Response;
    try {
      response = await send(new URL(path, config.url).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", ...config.headers },
        body: JSON.stringify(body),
        // A login page instead of an answer means the Access token is wrong.
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // The original error is dropped on purpose: it could hold the tunnel address.
      throw new ModelUnavailable("offline");
    }
    if (response.ok && response.body) return response;
    await response.body?.cancel();
    throw new ModelUnavailable(OFFLINE_STATUS.has(response.status) ? "offline" : "error");
  }

  return {
    model: config.chatModel,

    // Always streams, also for background jobs: Cloudflare gives up on a silent connection.
    async *stream(req: ModelRequest) {
      const response = await post("/api/chat", {
        model: config.chatModel,
        think: false,
        stream: true,
        keep_alive: "15m",
        ...(FORMATS[req.task] && { format: FORMATS[req.task] }),
        // Chat uses the Modelfile's temperature. Background jobs should be steady, not creative.
        options: { num_predict: req.maxTokens, ...(req.task !== "chat" && { temperature: 0.2 }) },
        messages: [
          { role: "system", content: req.system },
          ...req.messages.map(({ role, text }) => ({ role: role === "her" ? "assistant" : "user", content: text })),
        ],
      });
      let finished = false;
      for await (const line of jsonLines(response.body!)) {
        if ("error" in line) throw new ModelUnavailable("error");
        const text = (line.message as { content?: unknown } | undefined)?.content;
        if (typeof text === "string" && text !== "") yield text;
        if (line.done === true) finished = true;
      }
      // The PC went to sleep or lost its connection in the middle of a reply.
      if (!finished) throw new ModelUnavailable("offline");
    },

    async embed(texts) {
      // Runs on the processor (about 35 ms). The chat model needs the whole 4 GB GPU.
      const response = await post("/api/embed", { model: config.embedModel, input: texts, truncate: true, keep_alive: "15m", options: { num_gpu: 0 } });
      const { embeddings } = await response.json<{ embeddings?: number[][] }>().catch(() => ({ embeddings: undefined }));
      if (!Array.isArray(embeddings) || embeddings.length !== texts.length) throw new ModelUnavailable("error");
      return embeddings;
    },
  };
}

/** Reads one JSON object per line. Lines and letters can be split between two chunks. */
async function* jsonLines(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = rest.split("\n");
      rest = done ? "" : lines.pop()!;
      for (const line of lines) if (line.trim()) yield JSON.parse(line) as Record<string, unknown>;
      if (done) return;
    }
  } catch {
    throw new ModelUnavailable("offline");
  } finally {
    // Also runs when the reader stops early, for example because the reply was blocked.
    await reader.cancel().catch(() => {});
  }
}
