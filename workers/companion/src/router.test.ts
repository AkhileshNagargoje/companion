import { ModelUnavailable } from "@companion/shared";
import type { Mode, ModelRequest } from "@companion/shared";
import { describe, expect, test, vi } from "vitest";
import { ANALYSIS_SCHEMA } from "./analysis.ts";
import { createLocalNode } from "./local-node.ts";
import { createRouter } from "./router.ts";
import type { Provider } from "./router.ts";

const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  mode: "private", task: "chat", system: "be kind", messages: [{ role: "user", text: "hi" }, { role: "her", text: "hey" }, { role: "user", text: "secret plan" }], maxTokens: 50, ...over,
});
const collect = async (parts: AsyncIterable<string | { text: string }>) => {
  const all: string[] = [];
  for await (const part of parts) all.push(typeof part === "string" ? part : part.text);
  return all;
};
const reason = async (run: () => Promise<unknown>) => {
  const error = await run().then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ModelUnavailable);
  return (error as ModelUnavailable).reason;
};

describe("router", () => {
  const fake = (name: string, fails = false) => {
    const calls: string[] = [];
    const check = (what: string) => { calls.push(what); if (fails) throw new ModelUnavailable("offline"); };
    const provider: Provider = {
      async *stream() { check("stream"); yield { text: `${name} `, model: name }; yield { text: "says hi ", model: name }; },
      async embed(texts) { check("embed"); return texts.map(() => [1]); },
      async classify() { check("classify"); return { allowed: true, categories: [] }; },
    };
    return { provider, calls };
  };
  const everything = (router: ReturnType<typeof createRouter>, mode: Mode) => [
    () => collect(router.generate(request({ mode }))), () => router.complete(request({ mode })), () => router.embed(mode, ["x"]), () => router.classify(mode, "x"),
  ];

  test("private mode never touches the cloud, even when the PC is offline", async () => {
    const [pc, cloud] = [fake("pc", true), fake("cloud")];
    const router = createRouter({ private: pc.provider, safe: cloud.provider });
    for (const call of everything(router, "private")) expect(await reason(call)).toBe("offline");
    expect(pc.calls).toEqual(["stream", "stream", "embed", "classify"]);
    expect(cloud.calls).toEqual([]);
  });

  test("private mode without a PC set up fails instead of using the cloud", async () => {
    const cloud = fake("cloud");
    for (const call of everything(createRouter({ safe: cloud.provider }), "private")) expect(await reason(call)).toBe("offline");
    expect(cloud.calls).toEqual([]);
  });

  test("safe mode never uses the PC", async () => {
    const [pc, cloud] = [fake("pc"), fake("cloud")];
    const router = createRouter({ private: pc.provider, safe: cloud.provider });
    for (const call of everything(router, "safe")) await call();
    expect(pc.calls).toEqual([]);
  });

  test("a broken mode reaches no model", async () => {
    const [pc, cloud] = [fake("pc"), fake("cloud")];
    const router = createRouter({ private: pc.provider, safe: cloud.provider });
    for (const mode of ["Private", "", undefined] as unknown as Mode[]) for (const call of everything(router, mode)) await reason(call);
    expect([...pc.calls, ...cloud.calls]).toEqual([]);
  });

  test("complete joins the parts and names the model", async () => {
    expect(await createRouter({ private: fake("pc").provider }).complete(request())).toEqual({ text: "pc says hi", model: "pc" });
  });

  test("classify fails when there is no guard, instead of allowing the text", async () => {
    const { classify: _, ...noGuard } = fake("pc").provider;
    expect(await reason(() => createRouter({ private: noGuard }).classify("private", "x"))).toBe("error");
  });
});

describe("local node", () => {
  const line = (content: string, done = false) => `${JSON.stringify({ message: { content }, done })}\n`;
  const streamOf = (...chunks: (string | Uint8Array)[]) => new Response(new ReadableStream({
    start(c) { for (const chunk of chunks) c.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk); c.close(); },
  }));
  const node = (answer: () => Response | Promise<Response>) => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => answer());
    const provider = createLocalNode({ url: "http://pc.test", chatModel: "chat", embedModel: "embed", headers: { "x-token": "t" }, fetch: send as unknown as typeof fetch });
    return { provider, body: () => JSON.parse(send.mock.calls[0]![1].body as string), send };
  };

  test("streams the reply and sends the right request", async () => {
    const { provider, body, send } = node(() => streamOf(line("he"), line("y"), line("", true)));
    expect(await collect(provider.stream(request()))).toEqual(["he", "y"]);
    expect(send.mock.calls[0]![0]).toBe("http://pc.test/api/chat");
    expect(send.mock.calls[0]![1].headers).toMatchObject({ "x-token": "t" });
    expect(body()).toMatchObject({ model: "chat", think: false, stream: true, options: { num_predict: 50 } });
    expect(body().messages.map((m: { role: string }) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(body()).not.toHaveProperty("format");
    expect(body().options).not.toHaveProperty("temperature");
  });

  test("asks for the right format in background jobs", async () => {
    const { provider, body } = node(() => streamOf(line("{}", true)));
    await collect(provider.stream(request({ task: "analysis" })));
    expect(body().format).toEqual(JSON.parse(JSON.stringify(ANALYSIS_SCHEMA)));
  });

  test("copes with lines and letters split between chunks", async () => {
    const bytes = new TextEncoder().encode(line("नमस्ते 😊") + line("!", true));
    const { provider } = node(() => streamOf(...Array.from(bytes, (b) => new Uint8Array([b]))));
    expect((await collect(provider.stream(request()))).join("")).toBe("नमस्ते 😊!");
  });

  test.each([
    ["the PC is off", () => Promise.reject(new Error("connect http://pc.test")), "offline"],
    ["the tunnel is down", () => new Response("", { status: 530 }), "offline"],
    ["Workers VPC cannot reach the PC", () => new Response("ProxyError: destination_not_found", { status: 500 }), "offline"],
    ["Ollama itself fails", () => new Response('{"error":"out of memory"}', { status: 500 }), "error"],
    ["the model is missing", () => new Response("{}", { status: 404 }), "error"],
    ["something redirects", () => new Response("", { status: 302 }), "error"],
    ["the model fails midway", () => streamOf(line("he"), '{"error":"out of memory"}\n'), "error"],
    ["the connection drops midway", () => streamOf(line("he")), "offline"],
    ["the answer is not JSON", () => streamOf("<html>\n"), "offline"],
  ] as [string, () => Response | Promise<Response>, string][])("reports when %s", async (_, answer, expected) => {
    expect(await reason(() => collect(node(answer).provider.stream(request())))).toBe(expected);
  });

  test("errors never contain the chat or the address", async () => {
    const { provider } = node(() => Promise.reject(new Error("http://pc.test secret plan")));
    const error = await collect(provider.stream(request())).catch((e: Error) => e) as Error;
    expect(`${error.message} ${error.stack} ${String(error.cause)}`).not.toMatch(/secret plan|pc\.test/);
  });

  test("stopping early closes the connection, so the PC stops working", async () => {
    const cancel = vi.fn();
    const endless = new Response(new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode(line("a"))); }, cancel }));
    for await (const _ of node(() => endless).provider.stream(request())) break;
    expect(cancel).toHaveBeenCalled();
  });

  test("embeds, and rejects a wrong number of results", async () => {
    const { provider, body } = node(() => Response.json({ embeddings: [[1, 2]] }));
    expect(await provider.embed(["a"])).toEqual([[1, 2]]);
    expect(body()).toMatchObject({ model: "embed", input: ["a"], options: { num_gpu: 0 } });
    expect(await reason(() => node(() => Response.json({ embeddings: [[1]] })).provider.embed(["a", "b"]))).toBe("error");
    expect(await reason(() => node(() => new Response("oops")).provider.embed(["a"]))).toBe("error");
  });
});
