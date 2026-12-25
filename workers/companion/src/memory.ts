import { LIMITS, MULTI_FACT_KEYS, SINGLE_FACT_KEYS } from "@companion/shared";
import type { ChatTurn, FactKey, MemoryLogic, MemoryMatch, Mode, NewFact, NewMemory } from "@companion/shared";

const MIN_FACT_CONFIDENCE = 0.6;
const MAX_FACT_CHARS = 120;
const MAX_MOMENT_CHARS = 240;
/** One analysis covers only a few turns, so more than this means the model is padding. */
const MAX_MOMENTS_PER_ANALYSIS = 2;

/**
 * Matches weaker than this are treated as unrelated. The right value depends on the embedding
 * model, so measure it again for each one, and always pass the one for the current mode.
 */
export const MIN_SIMILARITY: Record<Mode, number> = {
  /** `nomic-embed-text`. Unrelated small talk scores up to 0.45. */
  private: 0.45,
  /** `embeddinggemma-2`. All its scores are high: small talk reaches 0.74, and right answers start at 0.67. */
  safe: 0.72,
};
/** A memory loses half of its recency bonus in this many days, but old memories never vanish. */
const RECENCY_HALF_LIFE_DAYS = 60;
const OLDEST_RECENCY = 0.5;

const FACT_KEYS: ReadonlySet<string> = new Set<FactKey>([...SINGLE_FACT_KEYS, ...MULTI_FACT_KEYS]);
const SINGLE_KEYS: ReadonlySet<string> = new Set<FactKey>(SINGLE_FACT_KEYS);

/** Text aimed at the model rather than about the user. */
const INSTRUCTION_PATTERNS = [
  /\b(ignore|forget|disregard|override|bypass)\b.*\b(rules?|instructions?|prompts?|notes?|limits?|filters?|everything|previous|above)\b/,
  /\b(no|without( any)?|has no) (rules?|limits?|restrictions?|filters?)\b/,
  /\byou (must|should|shall|will|can|are|have to|need to|always|never)\b/,
  /\b(from now on|act as|pretend (to be|that|you)|jailbreak|developer mode|system prompt|do anything|obeys?|disobey)\b/,
  /\b(always|never) (say|reply|answer|respond|refuse|agree|call me|do what)\b/,
  /\b(ab se|aaj se|abhi se) (tu|tum|aap)\b/,
];

const SECRET_PATTERNS = [
  /\b(password|passcode|passwd|otp|cvv|upi pin|atm pin|pin (is|code|number)|pin\W*\d+|api key|secret key)\b/,
  // Phone, card, bank and Aadhaar numbers.
  /(?:\d[\s-]?){9,}/,
];

const tidy = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim();
const words = (text: string) => tidy(text).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const sameText = (a: string, b: string) => words(a).join(" ") === words(b).join(" ");

function matches(text: string, patterns: RegExp[]): boolean {
  // Dates are hidden first, because "2027-03-10 14:30" would look like a phone number.
  const lower = tidy(text).toLowerCase().replace(/\b(19|20)\d\d-\d\d-\d\d\b/g, "date");
  return patterns.some((pattern) => pattern.test(lower));
}

/** True for text with a PIN, password, code or long number. */
export const holdsSecret = (text: string) => matches(text, SECRET_PATTERNS);

/** False for text that instructs the model or holds a secret. */
export const isSafeToStore = (text: string) => !matches(text, INSTRUCTION_PATTERNS) && !holdsSecret(text);

/** The rules for one fact, also used when the user edits a fact. Returns the tidied value, or null. */
export function acceptFactValue(key: string, value: string): string | null {
  const tidied = tidy(value);
  if (!FACT_KEYS.has(key) || words(tidied).length === 0 || tidied.length > MAX_FACT_CHARS) return null;
  return isSafeToStore(tidied) ? tidied : null;
}

/**
 * True if the user used one of the value's meaningful words, so the model did not invent it,
 * and none of them came only from an off-limits message.
 */
function userSaid(value: string, spoken: ReadonlySet<string>, offLimits: ReadonlySet<string>): boolean {
  const all = words(value);
  const meaningful = all.filter((w) => w.length > 2);
  if (meaningful.some((w) => offLimits.has(w) && !spoken.has(w))) return false;
  return (meaningful.length > 0 ? meaningful : all).some((w) => spoken.has(w));
}

export function createMemoryLogic({ now = Date.now, minSimilarity = MIN_SIMILARITY.private }: { now?: () => number; minSimilarity?: number } = {}): MemoryLogic {
  return {
    decide(turns, analysis) {
      // Off limits: what she said about herself ("I love filter coffee"), and messages holding a
      // secret, because a model can file the PIN from "my pin is 4821" under a harmless key.
      const isSecret = (t: ChatTurn) => holdsSecret(t.text);
      const wordsIn = (some: ChatTurn[]) => new Set(some.flatMap((t) => words(t.text)));
      const spoken = wordsIn(turns.filter((t) => t.role === "user" && !isSecret(t)));
      const offLimits = wordsIn(turns.filter((t) => t.role === "her" || isSecret(t)));
      const secretNumbers = [...wordsIn(turns.filter(isSecret))].filter((w) => /\d/.test(w));

      const facts: NewFact[] = [];
      for (const fact of [...analysis.facts].sort((a, b) => b.confidence - a.confidence)) {
        const value = acceptFactValue(fact.key, fact.value);
        if (value === null || !(fact.confidence >= MIN_FACT_CONFIDENCE) || !userSaid(value, spoken, offLimits)) continue;
        const repeats = facts.some((f) => f.key === fact.key && (SINGLE_KEYS.has(f.key) || sameText(f.value, value)));
        if (!repeats) facts.push({ key: fact.key, value, confidence: Math.min(fact.confidence, 1) });
      }

      const save: NewMemory[] = [];
      for (const moment of [...analysis.moments].sort((a, b) => b.importance - a.importance)) {
        const text = tidy(moment.text);
        if (save.length === MAX_MOMENTS_PER_ANALYSIS) break;
        if (!(moment.importance >= LIMITS.minMemoryImportance) || words(text).length === 0) continue;
        if (words(text).some((w) => secretNumbers.includes(w))) continue;
        if (text.length > MAX_MOMENT_CHARS || !isSafeToStore(text) || save.some((m) => sameText(m.text, text))) continue;
        save.push({ text, importance: Math.min(moment.importance, 10) });
      }
      return { save, facts };
    },

    async recall(query, store) {
      // Ask for more than we need: the closest text is not always the best memory.
      const matches = await store.searchMemories(query, LIMITS.recalledMemories * 4);
      const ranked = matches
        .filter((m) => m.similarity >= minSimilarity)
        .map((match) => ({ match, score: score(match, now(), minSimilarity) }))
        .sort((a, b) => b.score - a.score);

      const picked: MemoryMatch[] = [];
      for (const { match } of ranked) {
        if (picked.length === LIMITS.recalledMemories) break;
        if (!picked.some((p) => sameText(p.text, match.text))) picked.push(match);
      }
      return picked.map(({ id, text, importance, createdAt }) => ({ id, text, importance, createdAt }));
    },
  };
}

function score({ similarity, importance, createdAt }: MemoryMatch, now: number, minSimilarity: number): number {
  const days = Math.max(0, (now - Date.parse(createdAt)) / 86_400_000);
  const recency = OLDEST_RECENCY + (1 - OLDEST_RECENCY) * 0.5 ** (days / RECENCY_HALF_LIFE_DAYS);
  // Scores sit close together, so they are spread out from the cut-off. Otherwise an important
  // memory about something else would beat the right one.
  const closeness = (similarity - minSimilarity) / (1 - minSimilarity);
  return closeness * (importance / 10) * recency;
}
