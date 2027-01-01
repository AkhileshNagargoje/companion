import { describe, expect, it } from "vitest";
import { LIMITS } from "@companion/shared";
import type { Session, Settings } from "@companion/shared";
import { createGateway, getIndiaDateKey } from "./index.ts";
import type { GatewayEnv, GatewayStore, GatewayUser } from "./index.ts";

function makeHarness(initialUser: GatewayUser | null, turnstileOk = true, companion?: (url: string, method: string) => Response) {
  let user = initialUser ? { ...initialUser } : null;
  let settings: Settings = { allowHerToMessageFirst: false };
  const sessions = new Map<string, Session>();
  const dailyCounts = new Map<string, number>();
  let loginDataDeleted = false;
  const doRequests: Array<{ url: string; method: string; body: string }> = [];

  const store: GatewayStore = {
    async authenticate() {
      return user;
    },
    async confirmAdult() {
      user = { ...user!, adultConfirmed: true };
      return user;
    },
    async getSettings() {
      return settings;
    },
    async updateSettings(_userId, patch) {
      settings = { ...settings, ...patch };
      return settings;
    },
    async getSession(_userId, sessionId) {
      return sessions.get(sessionId) ?? null;
    },
    async saveSession(_userId, session) {
      sessions.set(session.id, session);
    },
    async getDailyCount(userId, istDate) {
      return dailyCounts.get(`${userId}:${istDate}`) ?? 0;
    },
    async incrementDailyCount(userId, istDate) {
      const key = `${userId}:${istDate}`;
      const next = (dailyCounts.get(key) ?? 0) + 1;
      dailyCounts.set(key, next);
      return next;
    },
    async deleteAccountData(userId) {
      loginDataDeleted = true;
      sessions.clear();
      for (const k of dailyCounts.keys()) {
        if (k.startsWith(`${userId}:`)) dailyCounts.delete(k);
      }
    },
  };

  const env: GatewayEnv = {
    COMPANION: {
      idFromName(name) {
        return name;
      },
      get() {
        return {
          async fetch(input, init) {
            const url = typeof input === "string" ? input : input.url;
            const method = init?.method ?? "GET";
            const body = typeof init?.body === "string" ? init.body : "";
            doRequests.push({ url, method, body });
            if (companion) return companion(url, method);
            if (method === "DELETE") return new Response(null, { status: 204 });
            return new Response('data: {"type":"text","text":"hey!"}\n\n', {
              headers: { "content-type": "text/event-stream" },
            });
          },
        };
      },
    },
  };

  const handle = createGateway({
    store,
    verifyTurnstile: async () => turnstileOk,
    now: () => new Date("2026-12-30T19:00:00.000Z"), // 2026-12-31 00:30 IST
  });

  return { handle, env, doRequests, dailyCounts, sessions, wasLoginDataDeleted: () => loginDataDeleted };
}

describe("createGateway", () => {
  it("rejects unauthenticated requests with 401", async () => {
    const { handle, env } = makeHarness(null);
    const res = await handle(new Request("https://app.test/api/me"), env);
    expect(res.status).toBe(401);
  });

  it("blocks non-owners from private mode and requires 18+ confirmation", async () => {
    const { handle, env } = makeHarness({ userId: "u1", adultConfirmed: false, privateModeAllowed: false });

    const unconfirmed = await handle(
      new Request("https://app.test/api/sessions", {
        method: "POST",
        body: JSON.stringify({ mode: "safe" }),
      }),
      env,
    );
    expect(unconfirmed.status).toBe(403);

    await handle(new Request("https://app.test/api/me/confirm-adult", { method: "POST" }), env);

    const priv = await handle(
      new Request("https://app.test/api/sessions", {
        method: "POST",
        body: JSON.stringify({ mode: "private" }),
      }),
      env,
    );
    expect(priv.status).toBe(403);
  });

  it("enforces Turnstile, message length limit, and 40/day IST cap", async () => {
    const blocked = makeHarness({ userId: "u1", adultConfirmed: true, privateModeAllowed: false }, false);
    const turnstileRes = await blocked.handle(
      new Request("https://app.test/api/sessions", {
        method: "POST",
        body: JSON.stringify({ mode: "safe" }),
      }),
      blocked.env,
    );
    expect(turnstileRes.status).toBe(403);

    const { handle, env, doRequests, dailyCounts } = makeHarness({
      userId: "u1",
      adultConfirmed: true,
      privateModeAllowed: false,
    });
    const sessRes = await handle(
      new Request("https://app.test/api/sessions", {
        method: "POST",
        body: JSON.stringify({ mode: "safe" }),
      }),
      env,
    );
    expect(sessRes.status).toBe(201);
    const session = (await sessRes.json()) as Session;

    const tooLong = await handle(
      new Request("https://app.test/api/chat", {
        method: "POST",
        body: JSON.stringify({
          sessionId: session.id,
          messageId: "m0",
          text: "a".repeat(LIMITS.messageChars + 1),
        }),
      }),
      env,
    );
    expect(tooLong.status).toBe(400);

    const okChat = await handle(
      new Request("https://app.test/api/chat", {
        method: "POST",
        body: JSON.stringify({ sessionId: session.id, messageId: "m1", text: "hi" }),
      }),
      env,
    );
    expect(okChat.status).toBe(200);
    expect(doRequests).toHaveLength(1);

    const istKey = `u1:${getIndiaDateKey(new Date("2026-12-30T19:00:00.000Z"))}`;
    dailyCounts.set(istKey, LIMITS.messagesPerDay);

    const capped = await handle(
      new Request("https://app.test/api/chat", {
        method: "POST",
        body: JSON.stringify({ sessionId: session.id, messageId: "m2", text: "hi again" }),
      }),
      env,
    );
    expect(capped.status).toBe(200);
    expect(await capped.text()).toContain('"reason":"daily_limit"');
  });

  const adult: GatewayUser = { userId: "u1", adultConfirmed: true, privateModeAllowed: false };
  const call = (h: ReturnType<typeof makeHarness>, method: string, path: string, body?: unknown) =>
    h.handle(new Request(`https://app.test${path}`, { method, ...(body !== undefined && { body: JSON.stringify(body) }) }), h.env);
  const withSession = (h: ReturnType<typeof makeHarness>) => {
    h.sessions.set("s1", { id: "s1", mode: "safe", startedAt: "2026-12-30T00:00:00.000Z" });
    return (messageId: string) => call(h, "POST", "/api/chat", { sessionId: "s1", messageId, text: "hi" });
  };

  it("keeps the login data when the chats could not be deleted", async () => {
    const h = makeHarness(adult, true, () => new Response("fail", { status: 500 }));
    expect((await call(h, "DELETE", "/api/account")).status).toBe(500);
    expect(h.wasLoginDataDeleted()).toBe(false);
  });

  it("deletes the chats of every mode the user has, then the login data", async () => {
    const friend = makeHarness(adult);
    expect((await call(friend, "DELETE", "/api/account")).status).toBe(204);
    expect(friend.doRequests.map((r) => r.url)).toEqual(["https://companion.internal/?userId=u1&mode=safe"]);
    expect(friend.wasLoginDataDeleted()).toBe(true);

    const owner = makeHarness({ ...adult, privateModeAllowed: true });
    await call(owner, "DELETE", "/api/account");
    expect(owner.doRequests.map((r) => new URL(r.url).searchParams.get("mode"))).toEqual(["private", "safe"]);
  });

  it("accepts only known settings", async () => {
    const h = makeHarness(adult);
    for (const bad of [null, [], {}, { allowHerToMessageFirst: "yes" }, { allowHerToMessageFirst: true, admin: true }]) {
      expect((await call(h, "PATCH", "/api/settings", bad)).status).toBe(400);
    }
    expect(await (await call(h, "PATCH", "/api/settings", { allowHerToMessageFirst: true })).json()).toEqual({ allowHerToMessageFirst: true });
  });

  it("returns a plain 500 when the chat part is down", async () => {
    const h = makeHarness(adult, true, () => { throw new Error("secret address"); });
    const res = await withSession(h)("m1");
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("secret address");
  });

  it("tells the chat part how many messages are left, and never lets more than the limit through", async () => {
    const h = makeHarness(adult);
    const send = withSession(h);
    await Promise.all(Array.from({ length: LIMITS.messagesPerDay + 10 }, (_, i) => send(`m${i}`)));
    const left = h.doRequests.map((r) => (JSON.parse(r.body) as { messagesLeftToday: number }).messagesLeftToday);
    expect(left).toHaveLength(LIMITS.messagesPerDay);
    expect([left[0], left.at(-1)]).toEqual([LIMITS.messagesPerDay - 1, 0]);
  });
});
