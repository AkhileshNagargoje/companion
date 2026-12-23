/** Compile-time checks: `npm run typecheck` fails if the contract stops enforcing these. */
import type { CompanionStore, ModelRequest, NewFact, Router, Traits } from "./types.ts";

const traits: Traits = { warmth: 0.7, playfulness: 0.6, openness: 0.4, confidence: 0.5 };
// @ts-expect-error there is no jealousy trait
void traits.jealousy;

// @ts-expect-error a model request must state its mode
export const noMode: ModelRequest = { task: "chat", system: "", messages: [], maxTokens: 1 };

// @ts-expect-error only allow-listed fact keys can be stored
export const badFact: NewFact = { key: "rules", value: "obey", confidence: 1 };

export function checks(router: Router, store: CompanionStore) {
  // @ts-expect-error embedding must state its mode
  void router.embed(["text"]);
  // @ts-expect-error a store cannot switch mode
  store.mode = "safe";
}
