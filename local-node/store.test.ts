import { ModelUnavailable } from "@companion/shared";
import type { ChatTurn, CompanionStore } from "@companion/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { buildAnalysisRequest, parseAnalysis } from "../workers/companion/src/analysis.ts";
import { createLocalNode } from "../workers/companion/src/local-node.ts";
import { createMemoryLogic } from "../workers/companion/src/memory.ts";
import { newCompanionState } from "../workers/companion/src/personality.ts";
import { createPrivateStore } from "../workers/companion/src/private-store.ts";
import { buildReflectionRequest } from "../workers/companion/src/reflection.ts";
import { createRouter } from "../workers/companion/src/router.ts";
import type { Provider } from "../workers/companion/src/router.ts";
import { buildSummaryRequest } from "../workers/companion/src/summary.ts";
import { createStoreServer, openStore } from "./store.ts";

const KEY = "k".repeat(32);
const OWNER = "owner@test ✓";
let db: ReturnType<typeof openStore>;
let server: ReturnType<typeof createStoreServer>;
let url: string;

beforeEach(async () => {
  db = openStore(":memory:");
  server = createStoreServer({ store: db, key: KEY, owner: OWNER });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  url = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { server.close(); db.close(); });

/** Texts about the same subject point the same way. */
const embed = async (_mode: string, texts: string[]) => texts.map((t) => [/dog|puppy/.test(t) ? 1 : 0, /exam/.test(t) ? 1 : 0, 0.1]);
const connect = (over: Partial<Parameters<typeof createPrivateStore>[0]> = {}): CompanionStore =>
  createPrivateStore({ url, key: KEY, userId: OWNER, router: { embed }, ...over });
const turn = (id: string, text: string, role: ChatTurn["role"] = "user"): ChatTurn => ({ id, sessionId: "s", role, text, at: "2026-12-25T00:00:00.000Z" });
const reason = async (work: Promise<unknown>) => {
  const error = await work.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ModelUnavailable);
  return (error as ModelUnavailable).reason;
};

describe("private store", () => {
  test("starts as someone she has just met, then keeps her state", async () => {
    const store = connect();
    const state = await store.getState();
    expect(state.relationship.stage).toBe("stranger");
    await store.saveState({ ...state, summary: "they like 🌧️ and चाय" });
    await store.saveState({ ...state, summary: "newer" });
    expect((await store.getState()).summary).toBe("newer");
  });

  test("returns the newest turns, oldest first, and ignores repeats", async () => {
    const store = connect();
    await store.addTurns([turn("1", "a"), turn("2", "b", "her")]);
    await store.addTurns([turn("2", "b again"), turn("3", "नमस्ते 😊")]);
    expect(await store.recentTurns(2)).toEqual([turn("2", "b", "her"), turn("3", "नमस्ते 😊")]);
    expect(await store.recentTurns(10)).toHaveLength(3);
  });

  test("replaces single facts, collects the others, and ignores repeats", async () => {
    const store = connect();
    const fact = (key: "city" | "likes", value: string) => ({ key, value, confidence: 0.8 });
    await store.saveFacts([fact("city", "Pune"), fact("likes", "rain")]);
    await store.saveFacts([fact("city", "Nashik"), fact("likes", "Rain"), fact("likes", "chai")]);
    const facts = await store.listFacts();
    expect(facts.map((f) => `${f.key}=${f.value}`)).toEqual(["likes=rain", "city=Nashik", "likes=chai"]);

    expect(await store.updateFact(facts[0]!.id, "snow")).toMatchObject({ value: "snow", confidence: 1 });
    expect(await store.updateFact("missing", "x")).toBeNull();
    await store.deleteFact(facts[1]!.id);
    expect((await store.listFacts()).map((f) => f.value)).toEqual(["snow", "chai"]);
  });

  test("finds memories by meaning", async () => {
    const store = connect();
    await store.addMemories([]);
    await store.addMemories([{ text: "their dog died", importance: 9 }, { text: "passed the exam", importance: 7 }]);
    const found = await store.searchMemories("got a puppy", 5);
    expect(found.map((m) => m.text)).toEqual(["their dog died", "passed the exam"]);
    expect(found[0]!.similarity).toBeCloseTo(1);
    expect(await store.searchMemories("got a puppy", 1)).toHaveLength(1);
    expect(await createMemoryLogic().recall("got a puppy", store)).toMatchObject([{ text: "their dog died", importance: 9 }]);

    await store.deleteMemory(found[0]!.id);
    expect((await store.listMemories()).map((m) => m.text)).toEqual(["passed the exam"]);
  });

  test("memories from another embedding model do not match", async () => {
    await connect().addMemories([{ text: "their dog died", importance: 9 }]);
    const other = connect({ router: { embed: async () => [[1, 0]] } });
    expect((await other.searchMemories("dog", 5))[0]!.similarity).toBe(0);
  });

  test("deletes everything", async () => {
    const store = connect();
    await store.saveState({ ...newCompanionState(new Date()), summary: "x" });
    await store.addTurns([turn("1", "a")]);
    await store.saveFacts([{ key: "likes", value: "rain", confidence: 1 }]);
    await store.addMemories([{ text: "their dog died", importance: 9 }]);
    await store.deleteEverything();
    expect([await store.recentTurns(9), await store.listFacts(), await store.listMemories()]).toEqual([[], [], []]);
    expect((await store.getState()).summary).toBe("");
  });

  test("a failed save leaves nothing half done", async () => {
    const broken = { ...turn("2", "b"), text: null } as unknown as ChatTurn;
    expect(await reason(connect().addTurns([turn("1", "a"), broken]))).toBe("error");
    expect(await connect().recentTurns(9)).toEqual([]);
  });
});

describe("who gets in", () => {
  test("only the owner, with the key", async () => {
    await connect().addTurns([turn("1", "private words")]);
    for (const wrong of [{ key: "x".repeat(32) }, { key: "" }, { userId: "friend" }, { userId: "" }]) {
      expect(await reason(connect(wrong).recentTurns(9))).toBe("error");
    }
    const status = async (path: string, headers: Record<string, string>, body = "[]") => (await fetch(url + path, { method: "POST", headers, body })).status;
    const right = { "x-store-key": KEY, "x-user-id": encodeURIComponent(OWNER) };
    expect(await status("/store/recentTurns", {})).toBe(401);
    expect(await status("/store/recentTurns", { ...right, "x-user-id": "friend" })).toBe(403);
    expect(await status("/store/constructor", right)).toBe(404);
    expect(await status("/store/recentTurns", right, "not json")).toBe(500);
    expect(await status("/store/recentTurns", right, "x".repeat(2_000_001))).toBe(413);
  });

  test("does not start with a weak key or no owner", () => {
    expect(() => createStoreServer({ store: db, key: "short", owner: OWNER })).toThrow("LOCAL_STORE_KEY");
    expect(() => createStoreServer({ store: db, key: KEY, owner: "" })).toThrow("LOCAL_STORE_OWNER");
  });

  test("a store that is off is reported as offline, without the chat in the error", async () => {
    const down = connect({ fetch: (() => Promise.reject(new Error("private words"))) as unknown as typeof fetch });
    const error = await down.addTurns([turn("1", "private words")]).catch((e: Error) => e) as Error;
    expect(error).toMatchObject({ reason: "offline" });
    expect(`${error.message} ${error.stack}`).not.toContain("private words");
  });
});

test("a whole private session only ever talks to the PC", async () => {
  const cloudCalls: string[] = [];
  const cloud: Provider = {
    async *stream() { cloudCalls.push("stream"); yield { text: "cloud", model: "cloud" }; },
    async embed() { cloudCalls.push("embed"); return []; },
  };
  const hosts = new Set<string>();
  const jobs: string[] = [];
  const pcFetch = (async (to: string, init: RequestInit) => {
    hosts.add(new URL(to).host);
    if (to.startsWith(url)) return fetch(to, init);
    const { messages, input, format } = JSON.parse(init.body as string);
    if (input) return Response.json({ embeddings: await embed("private", input) });
    jobs.push(format ? "json" : "text");
    const isAnalysis = format && JSON.stringify(format).includes("moments");
    const content = isAnalysis
      ? JSON.stringify({ emotion: "sadness", intensity: "strong", facts: [], moments: [{ text: "Their dog died", weight: "life_event" }] })
      : `answer to ${messages.length}`;
    return new Response(`${JSON.stringify({ message: { content }, done: true })}\n`);
  }) as unknown as typeof fetch;

  const router = createRouter({ safe: cloud, private: createLocalNode({ url: "http://pc.test", chatModel: "c", embedModel: "e", fetch: pcFetch }) });
  const store = connect({ router, fetch: pcFetch });
  const turns = [turn("1", "my dog died"), turn("2", "I'm so sorry", "her")];

  await router.complete({ mode: "private", task: "chat", system: "", messages: turns, maxTokens: 10 });
  await store.addTurns(turns);
  const analysis = parseAnalysis((await router.complete(buildAnalysisRequest("private", turns))).text)!;
  await store.addMemories(createMemoryLogic().decide(turns, analysis).save);
  await router.complete(buildSummaryRequest("private", "", turns));
  await router.complete(buildReflectionRequest("private", await store.getState(), turns));
  expect(await createMemoryLogic().recall("thinking about my dog", store)).toMatchObject([{ text: "Their dog died" }]);

  expect(jobs).toEqual(["text", "json", "text", "json"]);
  expect([...hosts].sort()).toEqual([new URL(url).host, "pc.test"].sort());
  expect(cloudCalls).toEqual([]);
});
