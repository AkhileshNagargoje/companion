import { describe, expect, it } from "vitest";
import type { ChatTurn } from "@companion/shared";
import { parseAnalysis } from "../workers/companion/src/analysis.ts";
import { parseReflection } from "../workers/companion/src/reflection.ts";
import { parseSummary } from "../workers/companion/src/summary.ts";
import { createMockModel } from "./mock-model.ts";

const SAMPLE_TURNS: ChatTurn[] = [
  { id: "t1", sessionId: "s1", role: "user", text: "i made salt tea again lol", at: "2026-12-30T10:00:00.000Z" },
  { id: "t2", sessionId: "s1", role: "her", text: "salt tea chef is back!!", at: "2026-12-30T10:00:05.000Z" },
];

describe("createMockModel", () => {
  it("streams scripted chat replies in order and logs requests", async () => {
    const mock = createMockModel({
      chat: ["first reply", "second reply"],
      streamChunks: 3,
    });

    const chunks: string[] = [];
    for await (const part of mock.router.generate({
      mode: "safe",
      task: "chat",
      system: "persona",
      messages: [{ role: "user", text: "hi" }],
      maxTokens: 300,
    })) {
      chunks.push(part);
    }

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe("first reply");

    const second = await mock.router.complete({
      mode: "safe",
      task: "chat",
      system: "persona",
      messages: [{ role: "user", text: "hey again" }],
      maxTokens: 300,
    });
    expect(second.text).toBe("second reply");
    expect(mock.calls.requests).toHaveLength(2);

    mock.reset();
    expect(mock.calls.requests).toHaveLength(0);
  });

  it("returns valid analysis JSON accepted by parseAnalysis", async () => {
    const mock = createMockModel({
      analysis: {
        emotion: "joy",
        intensity: "strong",
        facts: [{ key: "city", value: "Pune", wording: "stated" }],
        moments: [{ text: "User got their first internship.", weight: "life_event" }],
      },
    });

    const res = await mock.router.complete({
      mode: "safe",
      task: "analysis",
      system: "analyze",
      messages: [{ role: "user", text: "i moved to Pune for my internship!" }],
      maxTokens: 500,
    });

    const parsed = parseAnalysis(res.text);
    expect(parsed).not.toBeNull();
    expect(parsed?.userEmotion).toBe("joy");
    expect(parsed?.facts).toEqual([{ key: "city", value: "Pune", confidence: 0.9 }]);
    expect(parsed?.moments).toEqual([{ text: "User got their first internship.", importance: 9 }]);
  });

  it("returns valid summary text accepted by parseSummary", async () => {
    const mock = createMockModel({
      summary: "The user moved to Pune and started a new internship.",
    });

    const res = await mock.router.complete({
      mode: "safe",
      task: "summary",
      system: "summarize",
      messages: [{ role: "user", text: "chat" }],
      maxTokens: 400,
    });

    expect(parseSummary(res.text)).toBe("The user moved to Pune and started a new internship.");
  });

  it("returns valid reflection JSON accepted by parseReflection", async () => {
    const mock = createMockModel({
      reflection: {
        diary: "They joked about salt tea again today.",
        feels_closer: "more",
        jokes: ["salt tea chef"],
        opinions: [{ topic: "tea", view: "still chaotic" }],
        traits: { confidence: "same", openness: "same", playfulness: "more", warmth: "same" },
        trusts_more: "a_little_more",
      },
    });

    const res = await mock.router.complete({
      mode: "safe",
      task: "reflection",
      system: "reflect",
      messages: [{ role: "user", text: "chat" }],
      maxTokens: 400,
    });

    const parsed = parseReflection(res.text, SAMPLE_TURNS);
    expect(parsed).not.toBeNull();
    expect(parsed?.insideJokes).toEqual(["salt tea chef"]);
    expect(parsed?.diaryLine).toBe("They joked about salt tea again today.");
    expect(parsed?.opinions).toEqual({ tea: "still chaotic" });
  });

  it("produces deterministic 768-d embeddings and supports pass/block guard verdicts", async () => {
    const mock = createMockModel({
      classify: (text) =>
        text.includes("unsafe")
          ? { allowed: false, categories: ["self_harm"] }
          : { allowed: true, categories: [] },
    });

    const vecs = await mock.router.embed("safe", ["hello", "hello"]);
    expect(vecs).toHaveLength(2);
    expect(vecs[0]).toHaveLength(768);
    expect(vecs[0]).toEqual(vecs[1]);

    expect(await mock.router.classify("safe", "normal message")).toEqual({
      allowed: true,
      categories: [],
    });
    expect(await mock.router.classify("safe", "unsafe message")).toEqual({
      allowed: false,
      categories: ["self_harm"],
    });
  });
});
