import { LIMITS, STAGES } from "@companion/shared";
import type { CompanionState, NewMemory, ReflectionResult, Relationship, Stage, Traits } from "@companion/shared";
import { restingMood } from "./emotion.ts";
import { isSafeToStore } from "./memory.ts";

/** How far a user can shape her. Inside these bounds she is still the same person. */
const TRAIT_BOUNDS: Record<keyof Traits, readonly [min: number, max: number]> = {
  warmth: [0.5, 1],
  playfulness: [0.3, 0.95],
  openness: [0.2, 0.9],
  confidence: [0.3, 0.9],
};

/** Trust and affection grow faster than they shrink: one bad chat should not undo a good week. */
const MAX_BOND_GAIN = 0.04;
const MAX_BOND_LOSS = 0.02;

/** To enter a stage: trust and affection must both reach `bond`, after `days` in the stage before. */
const STAGE_NEEDS: Record<Exclude<Stage, "stranger">, { bond: number; days: number }> = {
  getting_to_know: { bond: 0.2, days: 1 },
  friends: { bond: 0.4, days: 4 },
  close: { bond: 0.6, days: 10 },
  partner: { bond: 0.8, days: 15 },
};

const MAX_NEW_JOKES = 2;
const MAX_JOKES = 10;
const MAX_OPINIONS = 20;
const MAX_LINE_CHARS = 120;
const DIARY_IMPORTANCE = 7;

/** Her state for someone she has just met. */
export function newCompanionState(now: Date): CompanionState {
  const traits: Traits = { warmth: 0.7, playfulness: 0.6, openness: 0.4, confidence: 0.5 };
  return {
    traits,
    relationship: { trust: 0.1, affection: 0.1, stage: "stranger", stageSince: now.toISOString() },
    mood: restingMood(traits, now),
    summary: "",
    insideJokes: [],
    opinions: {},
  };
}

/**
 * Applies one session's reflection. Every change is limited here, so a strange model answer
 * can only nudge her. `diary` is a memory for the caller to save, or null.
 */
export function applyReflection(state: CompanionState, reflection: ReflectionResult, now: Date): { state: CompanionState; diary: NewMemory | null } {
  const traits = { ...state.traits };
  for (const key of Object.keys(TRAIT_BOUNDS) as (keyof Traits)[]) {
    const [min, max] = TRAIT_BOUNDS[key];
    const step = LIMITS.maxTraitChangePerSession;
    traits[key] = clamp(traits[key] + clamp(reflection.traitDeltas[key], -step, step), min, max);
  }

  const bond = (value: number, delta: number) => clamp(value + clamp(delta, -MAX_BOND_LOSS, MAX_BOND_GAIN), 0, 1);
  const relationship = advanceStage({
    ...state.relationship,
    trust: bond(state.relationship.trust, reflection.trustDelta),
    affection: bond(state.relationship.affection, reflection.affectionDelta),
  }, now);

  const known = new Set(state.insideJokes.map((joke) => joke.toLowerCase()));
  const jokes: string[] = [];
  for (const raw of reflection.insideJokes) {
    const joke = line(raw);
    if (!joke || known.has(joke.toLowerCase()) || jokes.length === MAX_NEW_JOKES) continue;
    known.add(joke.toLowerCase());
    jokes.push(joke);
  }

  const opinions = new Map(Object.entries(state.opinions));
  for (const [rawTopic, rawView] of Object.entries(reflection.opinions)) {
    const topic = line(rawTopic);
    const view = line(rawView);
    if (!topic || !view) continue;
    opinions.delete(topic); // A changed opinion counts as the newest.
    opinions.set(topic, view);
  }

  const diary = line(reflection.diaryLine, 240);
  return {
    state: {
      ...state,
      traits,
      relationship,
      insideJokes: [...state.insideJokes, ...jokes].slice(-MAX_JOKES),
      opinions: Object.fromEntries([...opinions].slice(-MAX_OPINIONS)),
    },
    diary: diary ? { text: diary, importance: DIARY_IMPORTANCE } : null,
  };
}

/**
 * Moves up at most one stage at a time, and never down. Losing a stage would punish the user,
 * and nothing here looks at how long they were away.
 */
function advanceStage(relationship: Relationship, now: Date): Relationship {
  const next = STAGES[STAGES.indexOf(relationship.stage) + 1];
  if (!next || next === "stranger") return relationship;
  const { bond, days } = STAGE_NEEDS[next];
  const daysInStage = (now.getTime() - Date.parse(relationship.stageSince)) / 86_400_000;
  // A hair of tolerance, because 0.1 added up in steps can land on 0.3999999.
  const closeEnough = Math.min(relationship.trust, relationship.affection) >= bond - 1e-9;
  return closeEnough && daysInStage >= days ? { ...relationship, stage: next, stageSince: now.toISOString() } : relationship;
}

/** One tidy line that is safe to show the model again later, or null. */
function line(text: unknown, maxChars = MAX_LINE_CHARS): string | null {
  if (typeof text !== "string") return null;
  const tidied = text.replace(/\s+/g, " ").trim();
  return tidied !== "" && tidied.length <= maxChars && isSafeToStore(tidied) ? tidied : null;
}

/** Treats a missing or broken number as 0. */
function clamp(value: number | undefined, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value! : 0));
}
