import { ModelUnavailable } from "@companion/shared";
import type { ModelRequest, ModelTask } from "@companion/shared";
import { ANALYSIS_SCHEMA } from "./analysis.ts";
import { readLines } from "./read-lines.ts";
import type { Provider } from "./router.ts";
import { REFLECTION_SCHEMA } from "./reflection.ts";

/** Ollama on the owner's PC. */
export interface LocalNodeConfig {
  /** `http://localhost:11434`. Through a Workers VPC binding only the path matters. */
  url: string;
  chatModel: string;
  embedModel: string;
  headers?: Record<string, string>;
  /** In the Worker: `(url, init) => env.LOCAL_NODE.fetch(url, init)`, the Workers VPC binding. */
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
        // Ollama never redirects, so a redirect is not an answer.
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // The original error is dropped on purpose: it could hold an address.
      throw new ModelUnavailable("offline");
    }
    if (response.ok && response.body) return response;
    // Workers VPC reports an unreachable PC as a 500 such as "ProxyError: destination_not_found".
    const unreachable = response.status === 500 && (await response.text().catch(() => "")).startsWith("ProxyError:");
    if (!response.bodyUsed) await response.body?.cancel();
    throw new ModelUnavailable(unreachable || OFFLINE_STATUS.has(response.status) ? "offline" : "error");
  }

  return {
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
      for await (const raw of readLines(response.body!)) {
        const line = readJsonLine(raw);
        if ("error" in line) throw new ModelUnavailable("error");
        const text = (line.message as { content?: unknown } | undefined)?.content;
        if (typeof text === "string" && text !== "") yield { text, model: config.chatModel };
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

function readJsonLine(line: string): Record<string, unknown> {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    // Not Ollama: probably an error page from the tunnel.
    throw new ModelUnavailable("offline");
  }
}
