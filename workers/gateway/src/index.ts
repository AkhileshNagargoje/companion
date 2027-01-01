import { LIMITS } from "@companion/shared";
import type {
  ApiError,
  ApiErrorCode,
  ChatEvent,
  ChatRequest,
  Me,
  Mode,
  Session,
  SessionId,
  Settings,
  StartSessionRequest,
  UserId,
} from "@companion/shared";

export interface GatewayUser {
  userId: UserId;
  adultConfirmed: boolean;
  privateModeAllowed: boolean;
}

export interface CompanionNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: Request | string, init?: RequestInit): Promise<Response> };
}

export interface GatewayEnv {
  COMPANION: CompanionNamespace;
  TURNSTILE_SECRET_KEY?: string;
}

export interface GatewayStore {
  authenticate(request: Request): Promise<GatewayUser | null>;
  confirmAdult(userId: UserId): Promise<GatewayUser>;
  getSettings(userId: UserId): Promise<Settings>;
  updateSettings(userId: UserId, patch: Partial<Settings>): Promise<Settings>;
  getSession(userId: UserId, sessionId: SessionId): Promise<Session | null>;
  saveSession(userId: UserId, session: Session): Promise<void>;
  getDailyCount(userId: UserId, istDate: string): Promise<number>;
  /** Adds 1 in a single step and returns the new number. */
  incrementDailyCount(userId: UserId, istDate: string): Promise<number>;
  deleteAccountData(userId: UserId): Promise<void>;
}

export interface GatewayDeps {
  store: GatewayStore;
  /** Required, so the bot check can never be off by accident. */
  verifyTurnstile: (token: string, ip: string | null) => Promise<boolean>;
  now?: () => Date;
}

const DAILY_LIMIT_REPLY = "i'm getting a little sleepy for today... let's talk again tomorrow?";
const IST_OFFSET_MS = 330 * 60_000;

/** Returns YYYY-MM-DD in India Standard Time (UTC+5:30), used for daily cap resets. */
export function getIndiaDateKey(now: Date): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function apiError(status: number, error: ApiErrorCode, message: string): Response {
  const body: ApiError = { error, message };
  return Response.json(body, { status });
}

function sseStopped(reason: Extract<ChatEvent, { type: "stopped" }>["reason"], text: string): Response {
  const event: ChatEvent = { type: "stopped", reason, text };
  return new Response(`data: ${JSON.stringify(event)}\n\n`, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

function parseModeParam(raw: string | null): Mode | null {
  if (raw === null || raw === "safe") return "safe";
  if (raw === "private") return "private";
  return null;
}

/** Returns null unless it holds only known settings with the right type. */
function readSettings(raw: unknown): Partial<Settings> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { allowHerToMessageFirst, ...unknown } = raw as Record<string, unknown>;
  if (typeof allowHerToMessageFirst !== "boolean" || Object.keys(unknown).length > 0) return null;
  return { allowHerToMessageFirst };
}

/** Verifies a Cloudflare Turnstile token against Cloudflare's siteverify endpoint. */
export async function verifyTurnstileToken(
  token: string,
  secret: string,
  ip: string | null,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  if (!token.trim()) return false;
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set("remoteip", ip);
  const res = await fetchFn("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: form,
  });
  if (!res.ok) return false;
  const data = (await res.json()) as { success?: boolean };
  return data.success === true;
}

/**
 * Creates the Gateway Worker request handler implementing `packages/shared/api.md`.
 * Enforces auth, 18+ confirmation, owner-only private mode, Turnstile, and the 40/day IST cap.
 */
export function createGateway({ store, verifyTurnstile, now = () => new Date() }: GatewayDeps) {
  return async function handleRequest(request: Request, env: GatewayEnv): Promise<Response> {
    try {
      return await route(request, env);
    } catch {
      // The reason is left out on purpose: it could hold private text or an address.
      return apiError(500, "server_error", "something went wrong, please try again");
    }
  };

  async function route(request: Request, env: GatewayEnv): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api")) {
      return apiError(404, "not_found", "not found");
    }

    const user = await store.authenticate(request);
    if (!user) {
      return apiError(401, "not_signed_in", "sign in required");
    }

    const stub = env.COMPANION.get(env.COMPANION.idFromName(user.userId));
    const istDate = getIndiaDateKey(now());

    if (request.method === "GET" && url.pathname === "/api/me") {
      const used = await store.getDailyCount(user.userId, istDate);
      const me: Me = {
        userId: user.userId,
        adultConfirmed: user.adultConfirmed,
        privateModeAllowed: user.privateModeAllowed,
        messagesLeftToday: Math.max(0, LIMITS.messagesPerDay - used),
      };
      return Response.json(me);
    }

    if (request.method === "POST" && url.pathname === "/api/me/confirm-adult") {
      const updated = await store.confirmAdult(user.userId);
      const used = await store.getDailyCount(user.userId, istDate);
      const me: Me = {
        userId: updated.userId,
        adultConfirmed: updated.adultConfirmed,
        privateModeAllowed: updated.privateModeAllowed,
        messagesLeftToday: Math.max(0, LIMITS.messagesPerDay - used),
      };
      return Response.json(me);
    }

    if (request.method === "GET" && url.pathname === "/api/settings") {
      return Response.json(await store.getSettings(user.userId));
    }

    if (request.method === "PATCH" && url.pathname === "/api/settings") {
      const patch = readSettings(await request.json().catch(() => null));
      if (!patch) return apiError(400, "bad_request", "invalid settings payload");
      return Response.json(await store.updateSettings(user.userId, patch));
    }

    if (request.method === "DELETE" && url.pathname === "/api/account") {
      // Private data first: it is on the owner's PC, which may be off. Login data goes last, so
      // the user can still sign in and try again if anything fails.
      for (const mode of user.privateModeAllowed ? ["private", "safe"] : ["safe"]) {
        const query = new URLSearchParams({ userId: user.userId, mode });
        const deleted = await stub.fetch(`https://companion.internal/?${query}`, { method: "DELETE" });
        if (!deleted.ok) return apiError(500, "server_error", "could not delete everything, please try again");
      }
      await store.deleteAccountData(user.userId);
      return new Response(null, { status: 204 });
    }

    if (request.method === "POST" && url.pathname === "/api/sessions") {
      if (!user.adultConfirmed) {
        return apiError(403, "not_allowed", "18+ confirmation required");
      }
      const body = (await request.json().catch(() => null)) as StartSessionRequest | null;
      if (!body || (body.mode !== "safe" && body.mode !== "private")) {
        return apiError(400, "bad_request", "invalid mode");
      }
      if (body.mode === "private" && !user.privateModeAllowed) {
        return apiError(403, "not_allowed", "private mode is owner-only");
      }
      const token = request.headers.get("cf-turnstile-response") ?? "";
      if (!(await verifyTurnstile(token, request.headers.get("cf-connecting-ip")))) {
        return apiError(403, "not_allowed", "bot check failed");
      }
      const session: Session = {
        id: crypto.randomUUID(),
        mode: body.mode,
        startedAt: now().toISOString(),
      };
      await store.saveSession(user.userId, session);
      return Response.json(session, { status: 201 });
    }

    if (request.method === "POST" && url.pathname === "/api/chat") {
      const body = (await request.json().catch(() => null)) as ChatRequest | null;
      if (!body || typeof body.sessionId !== "string" || typeof body.messageId !== "string" || typeof body.text !== "string") {
        return apiError(400, "bad_request", "invalid chat request");
      }
      if (!body.text.trim() || body.text.length > LIMITS.messageChars) {
        return apiError(400, "bad_request", `message must be 1..${LIMITS.messageChars} characters`);
      }

      const session = await store.getSession(user.userId, body.sessionId);
      if (!session) {
        return apiError(404, "not_found", "session not found");
      }
      if (session.mode === "private" && !user.privateModeAllowed) {
        return apiError(403, "not_allowed", "private mode is owner-only");
      }

      // Counts first and checks after, so messages sent at the same moment cannot pass the limit.
      const used = await store.incrementDailyCount(user.userId, istDate);
      if (used > LIMITS.messagesPerDay) {
        return sseStopped("daily_limit", DAILY_LIMIT_REPLY);
      }

      return stub.fetch("https://companion.internal/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId: user.userId,
          mode: session.mode,
          sessionId: body.sessionId,
          messageId: body.messageId,
          text: body.text,
          messagesLeftToday: LIMITS.messagesPerDay - used,
        }),
      });
    }

    const mode = parseModeParam(url.searchParams.get("mode"));
    if (!mode) {
      return apiError(400, "bad_request", "invalid mode");
    }
    if (mode === "private" && !user.privateModeAllowed) {
      return apiError(403, "not_allowed", "private mode is owner-only");
    }

    const forwardQuery = new URLSearchParams(url.searchParams);
    forwardQuery.set("userId", user.userId);
    forwardQuery.set("mode", mode);

    if (request.method === "GET" && url.pathname === "/api/messages") {
      return stub.fetch(`https://companion.internal/messages?${forwardQuery.toString()}`);
    }
    if (request.method === "GET" && url.pathname === "/api/memory") {
      return stub.fetch(`https://companion.internal/memory?${forwardQuery.toString()}`);
    }
    if (request.method === "PATCH" && url.pathname.startsWith("/api/memory/facts/")) {
      const id = url.pathname.slice("/api/memory/facts/".length);
      return stub.fetch(`https://companion.internal/facts/${id}?${forwardQuery.toString()}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: await request.text(),
      });
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/api/memory/facts/")) {
      const id = url.pathname.slice("/api/memory/facts/".length);
      return stub.fetch(`https://companion.internal/facts/${id}?${forwardQuery.toString()}`, { method: "DELETE" });
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/api/memory/moments/")) {
      const id = url.pathname.slice("/api/memory/moments/".length);
      return stub.fetch(`https://companion.internal/memories/${id}?${forwardQuery.toString()}`, { method: "DELETE" });
    }

    return apiError(404, "not_found", "not found");
  }
}
