import { ModelUnavailable } from "@companion/shared";
import type { ModelRequest, ModelTask } from "@companion/shared";
import { describe, expect, test, vi } from "vitest";
import { createCloud, workersAiModels } from "./cloud.ts";
import type { CloudModel } from "./cloud.ts";
import { createRouter } from "./router.ts";

const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  mode: "safe", task: "chat", system: "be kind", messages: [{ role: "user", text: "hi" }, { role: "her", text: "hey" }, { role: "user", text: "how are you" }], maxTokens: 50, ...over,
});
const chunk = (content: string, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] })}\n\n`;
const streamOf = (...chunks: (string | Uint8Array)[]) => new Response(new ReadableStream({
  start(c) { for (const part of chunks) c.enqueue(typeof part === "string" ? new TextEncoder().encode(part) : part); c.close(); },
}));
const good = (text: string) => () => streamOf(chunk(text), chunk("", "stop"), "data: [DONE]\n\n");
/** An answer that is not streamed. */
const whole = (content: string, finish = "stop") => () => Response.json({ choices: [{ message: { content }, finish_reason: finish }] });
const status = (code: number) => () => new Response("secret details", { status: code });
const model = (name: string, over: Partial<CloudModel> = {}): CloudModel => ({ baseUrl: `https://${name}.test/v1/`, model: name, apiKey: `key-${name}`, ...over });

/** Answers by model name, and remembers who was asked. */
function setup(answers: Record<string, () => Response | Promise<Response>>, over: Partial<CloudModel> = {}) {
  const calls: { url: string; init: RequestInit; body: Record<string, any> }[] = [];
  const send = async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    calls.push({ url, init, body });
    return answers[body.model]!();
  };
  const list = Object.keys(answers).map((name) => model(name, over));
  const models: Record<ModelTask, CloudModel[]> = { chat: list, analysis: list, summary: list, reflection: list };
  const ai = { run: vi.fn(async (_model: string, input: { input: string[] }): Promise<unknown> => ({ data: input.input.map(() => ({ embedding: [1, 2] })) })) };
  const router = createRouter({ safe: createCloud({ models, ai, fetch: send as unknown as typeof fetch }) });
  return { router, calls, ai, asked: () => calls.map((c) => c.body.model) };
}
const reason = async (run: () => Promise<unknown>) => {
  const error = await run().then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ModelUnavailable);
  return (error as ModelUnavailable).reason;
};

describe("request", () => {
  test("sends the chat in the right shape", async () => {
    const { router, calls } = setup({ a: good("hey!") }, { reasoningEffort: "minimal", headers: { "x-extra": "1" } });
    expect(await router.complete(request())).toEqual({ text: "hey!", model: "a" });
    expect(calls[0]!.url).toBe("https://a.test/v1/chat/completions");
    expect(calls[0]!.init.headers).toMatchObject({ authorization: "Bearer key-a", "x-extra": "1" });
    expect(calls[0]!.body).toMatchObject({ stream: true, reasoning_effort: "minimal" });
    expect(calls[0]!.body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(calls[0]!.body).not.toHaveProperty("response_format");
  });

  test("leaves room for thinking, unless the model does not think", async () => {
    const thinks = setup({ a: good("x") }, { reasoningEffort: "low" });
    const does_not = setup({ a: good("x") }, { reasoningEffort: "none" });
    await thinks.router.complete(request());
    await does_not.router.complete(request());
    expect(thinks.calls[0]!.body.max_tokens).toBeGreaterThan(500);
    expect(does_not.calls[0]!.body.max_tokens).toBe(50);
  });

  test("turns thinking off the way Workers AI needs it", async () => {
    const { router, calls } = setup({ a: good("x") }, { reasoningEffort: "off" });
    await router.complete(request());
    expect(calls[0]!.body).toMatchObject({ chat_template_kwargs: { enable_thinking: false }, max_tokens: 50 });
    expect(calls[0]!.body).not.toHaveProperty("reasoning_effort");
  });

  test("asks for strict JSON in analysis and reflection", async () => {
    const { router, calls } = setup({ a: whole("{}") });
    expect((await router.complete(request({ task: "analysis" }))).text).toBe("{}");
    await router.complete(request({ task: "reflection" }));
    await setup({ a: good("x") }).router.complete(request({ task: "summary" }));
    expect(calls[0]!.body.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "analysis", strict: true } });
    expect(JSON.stringify(calls[0]!.body.response_format)).not.toContain("maxItems");
    expect(calls[1]!.body.response_format.json_schema.schema.properties).toHaveProperty("diary");
    expect(calls.map((c) => c.body.stream)).toEqual([false, false]);
  });
});

describe("backup models", () => {
  test.each([429, 500, 503, 400, 401, 404])("uses the next one after a %i", async (code) => {
    const { router, asked } = setup({ a: status(code), b: good("hi from b") });
    expect(await router.complete(request())).toEqual({ text: "hi from b", model: "b" });
    expect(asked()).toEqual(["a", "b"]);
  });

  test("uses the next one when the first is unreachable or says nothing", async () => {
    expect((await setup({ a: () => Promise.reject(new Error("no network")), b: good("b") }).router.complete(request())).model).toBe("b");
    expect((await setup({ a: good(""), b: good("b") }).router.complete(request())).model).toBe("b");
  });

  test("does not ask the second one when the first works", async () => {
    const { router, asked } = setup({ a: good("hi"), b: good("no") });
    await router.complete(request());
    expect(asked()).toEqual(["a"]);
  });

  test("never mixes two models in one reply", async () => {
    const { router, asked } = setup({ a: () => streamOf(chunk("half a rep")), b: good("other") });
    const seen: string[] = [];
    expect(await reason(async () => { for await (const part of router.generate(request())) seen.push(part); })).toBe("offline");
    expect(seen).toEqual(["half a rep"]);
    expect(asked()).toEqual(["a"]);
  });

  test("says quota if any model ran out, whatever the order", async () => {
    expect(await reason(() => setup({ a: status(429), b: status(500) }).router.complete(request()))).toBe("quota");
    expect(await reason(() => setup({ a: status(500), b: status(429) }).router.complete(request()))).toBe("quota");
    expect(await reason(() => setup({ a: status(500) }).router.complete(request()))).toBe("offline");
    expect(await reason(() => setup({}).router.complete(request()))).toBe("offline");
  });
});

describe("reading the answer", () => {
  test("copes with letters split between chunks, comments and thinking", async () => {
    const thinking = `data: ${JSON.stringify({ choices: [{ delta: { reasoning: "hmm" } }] })}\n\n`;
    const bytes = new TextEncoder().encode(`: keep-alive\n\n${thinking}${chunk("नमस्ते 😊")}${chunk("", "stop")}`);
    const { router } = setup({ a: () => streamOf(...Array.from(bytes, (b) => new Uint8Array([b]))) });
    expect((await router.complete(request())).text).toBe("नमस्ते 😊");
  });

  test("a filtered or broken reply is an error", async () => {
    for (const bad of [chunk("", "content_filter"), 'data: {"error":{"code":500}}\n\n', "data: <html>\n\n"]) {
      expect(await reason(() => setup({ a: () => streamOf(bad) }).router.complete(request()))).toBe("error");
    }
  });

  test("JSON that was cut off goes to the next model", async () => {
    const { router } = setup({ a: whole('{"emo', "length"), b: whole("{}") });
    expect(await router.complete(request({ task: "analysis" }))).toEqual({ text: "{}", model: "b" });
  });

  test("errors contain no key, no address and no chat", async () => {
    const { router } = setup({ a: () => Promise.reject(new Error("https://a.test key-a how are you")) });
    const error = await router.complete(request()).catch((e: Error) => e) as Error;
    expect(`${error.message} ${error.stack} ${String(error.cause)}`).not.toMatch(/key-a|a\.test|how are you/);
  });
});

test("refuses private text even if it is called directly", async () => {
  const { calls } = setup({ a: good("x") });
  const send = vi.fn();
  const cloud = createCloud({ models: { chat: [model("a")], analysis: [], summary: [], reflection: [] }, ai: { run: vi.fn() }, fetch: send as unknown as typeof fetch });
  expect(await reason(async () => { for await (const _ of cloud.stream(request({ mode: "private" }))); })).toBe("error");
  expect(send).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});

test("the normal setup uses one Workers AI model for every job, without thinking", () => {
  const models = workersAiModels("acc", "k");
  for (const task of ["chat", "analysis", "summary", "reflection"] as const) {
    expect(models[task]).toEqual([{ baseUrl: "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1", model: "@cf/google/gemma-4-26b-a4b-it", apiKey: "k", reasoningEffort: "off" }]);
  }
});

test("embeds with Workers AI and rejects a wrong answer", async () => {
  const { router, ai } = setup({});
  expect(await router.embed("safe", ["a", "b"])).toEqual([[1, 2], [1, 2]]);
  expect(ai.run).toHaveBeenCalledWith("@cf/google/embeddinggemma-2", { input: ["a", "b"] });
  for (const data of [[{ embedding: [1] }], [{ embedding: [1] }, {}], [{ embedding: [1] }, { embedding: [] }], undefined]) {
    ai.run.mockResolvedValueOnce({ data });
    expect(await reason(() => router.embed("safe", ["a", "b"]))).toBe("error");
  }
  ai.run.mockRejectedValueOnce(new Error("out of neurons"));
  expect(await reason(() => router.embed("safe", ["a"]))).toBe("error");
});
