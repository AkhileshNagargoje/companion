import { ModelUnavailable } from "@companion/shared";
import type { GuardVerdict, Mode, ModelRequest, Router } from "@companion/shared";

/** One place that runs models: the owner's PC, or a cloud service. */
export interface Provider {
  /** Each part says which model wrote it, because a backup may have taken over. */
  stream(req: ModelRequest): AsyncIterable<{ text: string; model: string }>;
  embed(texts: string[]): Promise<number[][]>;
  /** Not every provider has one yet. Without it, `classify` fails instead of allowing the text. */
  classify?(text: string): Promise<GuardVerdict>;
}

export interface Providers {
  /** Private mode. Must run entirely on the owner's PC. */
  private?: Provider;
  /** Safe mode. */
  safe?: Provider;
}

/**
 * The only way to reach any model. The mode alone picks the provider. There is no fallback
 * between the two, so private text can never reach a cloud service.
 */
export function createRouter(providers: Providers): Router {
  function choose(mode: Mode): Provider {
    // Spelled out, so a mode that is misspelled or missing at runtime reaches no model at all.
    const provider = mode === "private" ? providers.private : mode === "safe" ? providers.safe : undefined;
    if (!provider) throw new ModelUnavailable("offline");
    return provider;
  }

  return {
    async *generate(req) {
      for await (const { text } of choose(req.mode).stream(req)) yield text;
    },

    async complete(req) {
      const provider = choose(req.mode);
      const answer = { text: "", model: "" };
      for await (const { text, model } of provider.stream(req)) {
        answer.text += text;
        answer.model = model;
      }
      return { ...answer, text: answer.text.trim() };
    },

    async embed(mode, texts) {
      const provider = choose(mode);
      return texts.length === 0 ? [] : provider.embed(texts);
    },

    async classify(mode, text) {
      const provider = choose(mode);
      if (!provider.classify) throw new ModelUnavailable("error");
      return provider.classify(text);
    },
  };
}
