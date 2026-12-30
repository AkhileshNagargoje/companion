import type { FactKey, GuardVerdict, ModelRequest, Router, UserEmotion } from "@companion/shared";
import { createRouter } from "../workers/companion/src/router.ts";
import type { Provider } from "../workers/companion/src/router.ts";

/** Output shape matching `ANALYSIS_SCHEMA` in `workers/companion/src/analysis.ts`. */
export interface MockAnalysisPayload {
  emotion: UserEmotion;
  intensity: "mild" | "medium" | "strong";
  facts: Array<{
    key: FactKey;
    value: string;
    wording: "stated" | "guessed";
  }>;
  moments: Array<{
    text: string;
    weight: "small_talk" | "ordinary" | "meaningful" | "life_event";
  }>;
}

export type MockBondStep = "less" | "same" | "a_little_more" | "more" | "much_more";
export type MockTraitStep = "less" | "same" | "more";

/** Output shape matching `REFLECTION_SCHEMA` in `workers/companion/src/reflection.ts`. */
export interface MockReflectionPayload {
  diary: string;
  feels_closer: MockBondStep;
  jokes: string[];
  opinions: Array<{ topic: string; view: string }>;
  traits: {
    confidence: MockTraitStep;
    openness: MockTraitStep;
    playfulness: MockTraitStep;
    warmth: MockTraitStep;
  };
  trusts_more: MockBondStep;
}

export type Scripted<T> = T | T[] | ((req: ModelRequest) => T);

export interface MockModelOptions {
  modelName?: string;
  /** Number of chunks per streamed chat reply (default: 1). */
  streamChunks?: number;
  chat?: Scripted<string>;
  analysis?: Scripted<MockAnalysisPayload>;
  summary?: Scripted<string>;
  reflection?: Scripted<MockReflectionPayload>;
  classify?: GuardVerdict | ((text: string) => GuardVerdict);
  embed?: (texts: string[]) => number[][];
  /** Embedding dimension for the default deterministic embedder (default: 768). */
  embedDimensions?: number;
}

export interface MockCallLog {
  requests: ModelRequest[];
  embeds: string[][];
  classifications: string[];
}

export interface MockModel {
  provider: Provider;
  router: Router;
  calls: MockCallLog;
  reset: () => void;
}

const DEFAULT_CHAT_REPLY = "Hey! I'm right here with you.";

const DEFAULT_ANALYSIS: MockAnalysisPayload = {
  emotion: "neutral",
  intensity: "mild",
  facts: [],
  moments: [],
};

const DEFAULT_SUMMARY = "The user and she had a friendly chat.";

const DEFAULT_REFLECTION: MockReflectionPayload = {
  diary: "",
  feels_closer: "same",
  jokes: [],
  opinions: [],
  traits: {
    confidence: "same",
    openness: "same",
    playfulness: "same",
    warmth: "same",
  },
  trusts_more: "same",
};

const DEFAULT_GUARD: GuardVerdict = { allowed: true, categories: [] };
const DEFAULT_EMBED_DIMENSIONS = 768;

/** Creates a deterministic normalized vector from text so similarity tests are repeatable. */
function deterministicVector(text: string, dimensions: number): number[] {
  const vec = new Array<number>(dimensions).fill(0);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
    const idx = Math.abs(hash) % dimensions;
    vec[idx] = (vec[idx] ?? 0) + 1;
  }
  const norm = Math.hypot(...vec) || 1;
  if (norm === 1 && vec[0] === 0) vec[0] = 1;
  return vec.map((v) => v / norm);
}

function splitIntoChunks(text: string, count: number): string[] {
  if (count <= 1 || text.length <= 1) return [text];
  const size = Math.max(1, Math.ceil(text.length / count));
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

function createScriptResolver<T>(script: Scripted<T> | undefined, fallback: T) {
  let index = 0;
  return {
    next(req: ModelRequest): T {
      if (script === undefined) return fallback;
      if (typeof script === "function") return (script as (req: ModelRequest) => T)(req);
      if (Array.isArray(script)) {
        const item = script[Math.min(index, script.length - 1)];
        index += 1;
        return item ?? fallback;
      }
      return script;
    },
    reset() {
      index = 0;
    },
  };
}

/**
 * Scriptable mock model for unit tests and CI conversation runs.
 * Satisfies `Provider` and returns shapes matching `analysis.ts`, `summary.ts`, and `reflection.ts`.
 */
export function createMockModel(options: MockModelOptions = {}): MockModel {
  const modelName = options.modelName ?? "mock-model";
  const streamChunks = options.streamChunks ?? 1;
  const embedDimensions = options.embedDimensions ?? DEFAULT_EMBED_DIMENSIONS;

  const chatResolver = createScriptResolver(options.chat, DEFAULT_CHAT_REPLY);
  const analysisResolver = createScriptResolver(options.analysis, DEFAULT_ANALYSIS);
  const summaryResolver = createScriptResolver(options.summary, DEFAULT_SUMMARY);
  const reflectionResolver = createScriptResolver(options.reflection, DEFAULT_REFLECTION);

  const calls: MockCallLog = {
    requests: [],
    embeds: [],
    classifications: [],
  };

  function resolveText(req: ModelRequest): string {
    switch (req.task) {
      case "chat":
        return chatResolver.next(req);
      case "analysis":
        return JSON.stringify(analysisResolver.next(req));
      case "summary":
        return summaryResolver.next(req);
      case "reflection":
        return JSON.stringify(reflectionResolver.next(req));
    }
  }

  const provider: Provider = {
    async *stream(req) {
      calls.requests.push(req);
      const text = resolveText(req);
      const chunks = req.task === "chat" ? splitIntoChunks(text, streamChunks) : [text];
      for (const chunk of chunks) {
        yield { text: chunk, model: modelName };
      }
    },

    async embed(texts) {
      calls.embeds.push([...texts]);
      if (options.embed) return options.embed(texts);
      return texts.map((t) => deterministicVector(t, embedDimensions));
    },

    async classify(text) {
      calls.classifications.push(text);
      if (!options.classify) return DEFAULT_GUARD;
      return typeof options.classify === "function" ? options.classify(text) : options.classify;
    },
  };

  const router = createRouter({ safe: provider, private: provider });

  return {
    provider,
    router,
    calls,
    reset() {
      calls.requests.length = 0;
      calls.embeds.length = 0;
      calls.classifications.length = 0;
      chatResolver.reset();
      analysisResolver.reset();
      summaryResolver.reset();
      reflectionResolver.reset();
    },
  };
}
