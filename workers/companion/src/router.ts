import { ModelUnavailable } from "@companion/shared";
import type { GuardVerdict, Mode, ModelRequest, Router } from "@companion/shared";

/** One place that runs models: the owner's PC, or a cloud service. */
export interface Provider {
  /** For logs. */
  readonly model: string;
  stream(req: ModelRequest): AsyncIterable<string>;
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
      yield* choose(req.mode).stream(req);
    },

    async complete(req) {
      const provider = choose(req.mode);
      let text = "";
      for await (const part of provider.stream(req)) text += part;
      return { text: text.trim(), model: provider.model };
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
