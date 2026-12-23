import type { Mood, Traits } from "@companion/shared";
import { describe, expect, test } from "vitest";
import { parseAnalysis } from "./analysis.ts";
import { currentMood, moodLabel, restingMood, updateMood } from "./emotion.ts";

const start = new Date("2026-12-23T10:00:00Z");
const later = (hours: number) => new Date(start.getTime() + hours * 3_600_000);
const traits: Traits = { warmth: 0.7, playfulness: 0.6, openness: 0.4, confidence: 0.5 };
const rest = restingMood(traits, start);
const feel = (mood: Mood, emotion: string, intensity = "strong", at = start) =>
  updateMood(mood, traits, parseAnalysis(JSON.stringify({ emotion, intensity }))!, at);

test("she is happy by default, and playful when that is who she is", () => {
  expect(rest.label).toBe("happy");
  expect(restingMood({ ...traits, playfulness: 0.8 }, start).label).toBe("playful");
});

describe("one strong feeling is enough to notice", () => {
  test.each([
    ["joy", "excited"], ["love", "tender"], ["sadness", "worried"], ["fear", "worried"], ["stress", "worried"], ["anger", "worried"], ["neutral", "happy"],
  ])("%s makes her %s", (emotion, label) => expect(feel(rest, emotion).label).toBe(label));

  test("medium sadness worries her too", () => expect(feel(rest, "sadness", "medium").label).toBe("worried"));

  test("a mild one does not worry her", () => {
    expect(["sadness", "stress", "anger"].map((e) => feel(rest, e, "mild").label)).not.toContain("worried");
  });
});

test("good news lifts her even after a long sad talk", () => {
  let mood = rest;
  for (let i = 0; i < 10; i++) mood = feel(mood, "sadness");
  expect(mood.valence).toBeLessThan(-0.5);
  expect(feel(mood, "joy").valence).toBeGreaterThan(0);
});

describe("time", () => {
  const sad = feel(feel(rest, "sadness"), "sadness");

  test("moves her halfway back in three hours, and all the way in a day", () => {
    expect(currentMood(sad, traits, later(3)).valence).toBeCloseTo((sad.valence + rest.valence) / 2);
    expect(currentMood(sad, traits, later(24)).label).toBe("happy");
  });

  test("being away for months leaves her happy, not hurt", () => {
    expect(currentMood(rest, traits, later(24 * 90)).label).toBe("happy");
  });

  test("looking twice changes nothing", () => {
    const once = currentMood(sad, traits, later(4));
    const twice = currentMood(currentMood(sad, traits, later(2)), traits, later(4));
    expect(twice.valence).toBeCloseTo(once.valence);
  });

  test("a clock that runs backwards is ignored", () => {
    expect(currentMood(sad, traits, later(-5)).valence).toBeCloseTo(sad.valence);
  });
});

test("every possible mood has a label, and it is never sulky", () => {
  const labels = new Set<string>();
  for (let v = -10; v <= 10; v++) for (let a = -10; a <= 10; a++) labels.add(moodLabel({ valence: v / 10, arousal: a / 10 }));
  expect([...labels].sort()).toEqual(["calm", "excited", "happy", "playful", "sad", "sleepy", "tender", "worried"]);
});

test("stays between -1 and 1", () => {
  const mood = updateMood(rest, traits, { moodDelta: { valence: 9, arousal: -9 } }, start);
  expect(mood).toMatchObject({ valence: 1, arousal: -1 });
});
