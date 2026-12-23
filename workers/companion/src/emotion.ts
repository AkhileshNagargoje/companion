import type { AnalysisResult, Mood, MoodLabel, Traits } from "@companion/shared";

/** Away from the chat, half of the distance to her usual mood is gone after this long. */
const HALF_LIFE_HOURS = 3;
/** Each analysis first brings her this far back, so good news after a sad hour can lift her at once. */
const SETTLE_PER_ANALYSIS = 0.5;

type Feeling = Pick<Mood, "valence" | "arousal">;

/** Where her mood rests: content, and livelier the more playful she is. */
function baseline(traits: Traits): Feeling {
  return { valence: 0.3, arousal: 0.4 * (traits.playfulness - 0.5) };
}

/**
 * "sulky" is never returned. A sulking companion makes the user feel guilty, and the project
 * does not allow that. "sleepy" only means low energy.
 */
export function moodLabel({ valence, arousal }: Feeling): MoodLabel {
  if (valence <= -0.1) return arousal < -0.1 ? "sad" : "worried";
  if (valence < 0.15) return arousal < -0.3 ? "sleepy" : "calm";
  if (arousal >= 0.45) return "excited";
  if (arousal >= 0.1) return "playful";
  if (arousal < -0.1) return valence >= 0.4 ? "tender" : "calm";
  return "happy";
}

export function restingMood(traits: Traits, now: Date): Mood {
  return toMood(baseline(traits), now);
}

/** Her mood right now. Call it before building a prompt, since time has passed since it was saved. */
export function currentMood(mood: Mood, traits: Traits, now: Date): Mood {
  const hours = Math.max(0, (now.getTime() - Date.parse(mood.updatedAt)) / 3_600_000);
  return toMood(towards(mood, baseline(traits), 1 - 0.5 ** (hours / HALF_LIFE_HOURS)), now);
}

export function updateMood(mood: Mood, traits: Traits, { moodDelta }: Pick<AnalysisResult, "moodDelta">, now: Date): Mood {
  const settled = towards(currentMood(mood, traits, now), baseline(traits), SETTLE_PER_ANALYSIS);
  return toMood({ valence: settled.valence + moodDelta.valence, arousal: settled.arousal + moodDelta.arousal }, now);
}

function towards(from: Feeling, to: Feeling, share: number): Feeling {
  return {
    valence: from.valence + (to.valence - from.valence) * share,
    arousal: from.arousal + (to.arousal - from.arousal) * share,
  };
}

function toMood(feeling: Feeling, now: Date): Mood {
  const limit = (n: number) => Math.min(1, Math.max(-1, n));
  const valence = limit(feeling.valence);
  const arousal = limit(feeling.arousal);
  return { valence, arousal, label: moodLabel({ valence, arousal }), updatedAt: now.toISOString() };
}
