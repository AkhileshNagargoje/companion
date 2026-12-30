import { LIMITS, ModelUnavailable } from "@companion/shared";
import type {
  ChatEvent,
  ChatRequest,
  ChatTurn,
  CompanionStore,
  Mode,
  Router,
  SessionId,
  UserId,
} from "@companion/shared";
import { buildAnalysisRequest, parseAnalysis } from "./analysis.ts";
import { parseCharacter } from "./character.ts";
import { createCloud, workersAiModels } from "./cloud.ts";
import { createLocalNode } from "./local-node.ts";
import { createMemoryLogic, MIN_SIMILARITY } from "./memory.ts";
import { applyReflection, newCompanionState } from "./personality.ts";
import { createPrivateStore } from "./private-store.ts";
import { buildPrompt, recentTurnCount } from "./prompt.ts";
import { buildReflectionRequest, parseReflection } from "./reflection.ts";
import { createRouter } from "./router.ts";
import { createSafeStorage } from "./storage.ts";
import type { SqlExecutor } from "./storage.ts";
import { buildSummaryRequest, parseSummary } from "./summary.ts";

export interface CompanionEnv {
  CLOUDFLARE_ACCOUNT_ID?: string;
  WORKERS_AI_KEY?: string;
  AI?: { run(model: string, input: { input: string[] }): Promise<unknown> };
  LOCAL_NODE?: { fetch: typeof fetch };
  LOCAL_STORE?: { fetch: typeof fetch };
  LOCAL_STORE_KEY?: string;
  LOCAL_STORE_OWNER?: string;
  LOCAL_CHAT_MODEL?: string;
  LOCAL_EMBED_MODEL?: string;
  CHARACTER_MD?: string;
}

interface CompanionChatPayload extends ChatRequest {
  userId: UserId;
  mode: Mode;
}

const DEFAULT_CHARACTER_MD = `## Who she is
A warm, witty 23-year-old companion who texts like a close friend.

## Example chats
User: hey, long day today
Her: ugh tell me about it, what happened?`;

const STORAGE_META_USER = "meta:userId";
const STORAGE_META_MODE = "meta:mode";
const STORAGE_SESSION_PREFIX = "sessionMode:";

/**
 * One Durable Object per user. Holds safe-mode SQLite state, enforces per-session mode lock,
 * streams replies, and schedules reflection 30 minutes after the last message.
 */
export class Companion {
  private readonly ctx: DurableObjectState;
  private readonly env: CompanionEnv;

  constructor(ctx: DurableObjectState, env: CompanionEnv) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const userId = url.searchParams.get("userId") ?? (await this.ctx.storage.get<UserId>(STORAGE_META_USER)) ?? "";
    const mode = ((url.searchParams.get("mode") as Mode | null) ??
      (await this.ctx.storage.get<Mode>(STORAGE_META_MODE)) ??
      "safe") as Mode;

    if (request.method === "POST" && url.pathname === "/chat") {
      const payload = (await request.json()) as CompanionChatPayload;
      return this.handleChat(payload);
    }

    if (!userId) {
      return Response.json({ error: "bad_request", message: "missing userId" }, { status: 400 });
    }

    const store = this.getStore(userId, mode);

    if (request.method === "GET" && url.pathname === "/memory") {
      const [facts, memories] = await Promise.all([store.listFacts(), store.listMemories()]);
      return Response.json({ facts, memories });
    }

    if (request.method === "GET" && url.pathname === "/messages") {
      const limit = Number(url.searchParams.get("limit") ?? LIMITS.recentTurnsMax);
      const turns = await store.recentTurns(limit);
      return Response.json({ turns, nextBefore: null });
    }

    if (request.method === "PATCH" && url.pathname.startsWith("/facts/")) {
      const id = decodeURIComponent(url.pathname.slice("/facts/".length));
      const { value } = (await request.json()) as { value: string };
      const updated = await store.updateFact(id, value);
      if (!updated) return Response.json({ error: "not_found", message: "fact not found" }, { status: 404 });
      return Response.json(updated);
    }

    if (request.method === "DELETE" && url.pathname.startsWith("/facts/")) {
      const id = decodeURIComponent(url.pathname.slice("/facts/".length));
      await store.deleteFact(id);
      return new Response(null, { status: 204 });
    }

    if (request.method === "DELETE" && url.pathname.startsWith("/memories/")) {
      const id = decodeURIComponent(url.pathname.slice("/memories/".length));
      await store.deleteMemory(id);
      return new Response(null, { status: 204 });
    }

    if (request.method === "DELETE" && url.pathname === "/") {
      await store.deleteEverything();
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      return new Response(null, { status: 204 });
    }

    return Response.json({ error: "not_found", message: "not found" }, { status: 404 });
  }

  /** Fires 30 minutes after the last message to reflect on the session and nudge traits/diary. */
  async alarm(): Promise<void> {
    const userId = await this.ctx.storage.get<UserId>(STORAGE_META_USER);
    const mode = await this.ctx.storage.get<Mode>(STORAGE_META_MODE);
    if (!userId || !mode) return;

    const router = this.buildRouter();
    const store = this.getStore(userId, mode, router);
    const [state, turns] = await Promise.all([store.getState(), store.recentTurns(LIMITS.recentTurnsMax)]);
    if (turns.length === 0) return;

    try {
      const req = buildReflectionRequest(mode, state, turns);
      const res = await router.complete(req);
      const parsed = parseReflection(res.text, turns);
      if (!parsed) return;

      const { state: nextState, diary } = applyReflection(state, parsed, new Date());
      await store.saveState(nextState);
      if (diary) {
        await store.addMemories([diary]);
      }
    } catch {
      // Reflection is best-effort; private mode offline or model errors never fall back to cloud.
    }
  }

  private async handleChat(payload: CompanionChatPayload): Promise<Response> {
    const lockedMode = await this.lockSessionMode(payload.sessionId, payload.mode);
    if (lockedMode !== payload.mode) {
      return Response.json(
        { error: "bad_request", message: "session mode cannot be changed mid-session" },
        { status: 400 },
      );
    }

    await this.ctx.storage.put(STORAGE_META_USER, payload.userId);
    await this.ctx.storage.put(STORAGE_META_MODE, lockedMode);
    await this.scheduleReflectionAlarm();

    const router = this.buildRouter();
    const store = this.getStore(payload.userId, lockedMode, router);
    const memoryLogic = createMemoryLogic({ minSimilarity: MIN_SIMILARITY[lockedMode] });

    const [state, facts, recent, memories] = await Promise.all([
      store.getState(),
      store.listFacts(),
      store.recentTurns(LIMITS.recentTurnsMax),
      memoryLogic.recall(payload.text, store),
    ]);

    const character = parseCharacter(this.env.CHARACTER_MD ?? DEFAULT_CHARACTER_MD);
    const promptTurns = recent.slice(-recentTurnCount(recent.length));
    const req = buildPrompt({
      mode: lockedMode,
      tone: "normal",
      character,
      state,
      facts,
      memories,
      turns: promptTurns,
      message: payload.text,
    });

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const send = (event: ChatEvent) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        };

        try {
          let reply = "";
          for await (const chunk of router.generate(req)) {
            reply += chunk;
            send({ type: "text", text: chunk });
          }

          const now = new Date().toISOString();
          const userTurn: ChatTurn = {
            id: payload.messageId,
            sessionId: payload.sessionId,
            role: "user",
            text: payload.text,
            at: now,
          };
          const herTurn: ChatTurn = {
            id: crypto.randomUUID(),
            sessionId: payload.sessionId,
            role: "her",
            text: reply.trim(),
            at: now,
          };

          this.ctx.waitUntil(this.afterReply(store, router, lockedMode, [...recent, userTurn, herTurn], userTurn, herTurn));
          send({ type: "done", turn: herTurn, mood: state.mood.label, messagesLeftToday: LIMITS.messagesPerDay });
        } catch (error) {
          const reason = error instanceof ModelUnavailable && error.reason === "offline" ? "busy" : "error";
          const text =
            reason === "busy"
              ? "sorry, i'm a little busy right now — text me again in a bit?"
              : "ugh my brain glitched for a second, say that again?";
          send({ type: "stopped", reason, text });
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      },
    });
  }

  private async afterReply(
    store: CompanionStore,
    router: Router,
    mode: Mode,
    allRecent: ChatTurn[],
    userTurn: ChatTurn,
    herTurn: ChatTurn,
  ): Promise<void> {
    await store.addTurns([userTurn, herTurn]);
    const memoryLogic = createMemoryLogic({ minSimilarity: MIN_SIMILARITY[mode] });

    if (allRecent.length % LIMITS.analyseEveryTurns === 0) {
      const slice = allRecent.slice(-LIMITS.analyseEveryTurns);
      const analysisRes = await router.complete(buildAnalysisRequest(mode, slice)).catch(() => null);
      const parsed = analysisRes ? parseAnalysis(analysisRes.text) : null;
      if (parsed) {
        const { save, facts } = memoryLogic.decide(slice, parsed);
        if (facts.length > 0) await store.saveFacts(facts);
        if (save.length > 0) await store.addMemories(save);
      }
    }

    if (allRecent.length >= LIMITS.recentTurnsMax) {
      const state = await store.getState();
      const oldest = allRecent.slice(0, LIMITS.summariseEveryTurns);
      const summaryRes = await router.complete(buildSummaryRequest(mode, state.summary, oldest)).catch(() => null);
      const nextSummary = summaryRes ? parseSummary(summaryRes.text) : null;
      if (nextSummary) {
        await store.saveState({ ...state, summary: nextSummary });
      }
    }
  }

  private async lockSessionMode(sessionId: SessionId, requested: Mode): Promise<Mode> {
    const key = `${STORAGE_SESSION_PREFIX}${sessionId}`;
    const existing = await this.ctx.storage.get<Mode>(key);
    if (existing) return existing;
    await this.ctx.storage.put(key, requested);
    return requested;
  }

  private async scheduleReflectionAlarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + LIMITS.reflectAfterIdleMinutes * 60_000);
  }

  private buildRouter(): Router {
    const safe =
      this.env.CLOUDFLARE_ACCOUNT_ID && this.env.WORKERS_AI_KEY && this.env.AI
        ? createCloud({
            models: workersAiModels(this.env.CLOUDFLARE_ACCOUNT_ID, this.env.WORKERS_AI_KEY),
            ai: this.env.AI,
          })
        : undefined;

    const localNode = this.env.LOCAL_NODE;
    const priv =
      localNode && this.env.LOCAL_CHAT_MODEL && this.env.LOCAL_EMBED_MODEL
        ? createLocalNode({
            url: "http://localhost:11434",
            fetch: (url, init) => localNode.fetch(url, init),
            chatModel: this.env.LOCAL_CHAT_MODEL,
            embedModel: this.env.LOCAL_EMBED_MODEL,
          })
        : undefined;

    return createRouter({
      ...(safe ? { safe } : {}),
      ...(priv ? { private: priv } : {}),
    });
  }

  private getStore(userId: UserId, mode: Mode, router: Router = this.buildRouter()): CompanionStore {
    if (mode === "private") {
      const localStore = this.env.LOCAL_STORE;
      if (!localStore || !this.env.LOCAL_STORE_KEY) {
        throw new ModelUnavailable("offline");
      }
      return createPrivateStore({
        userId,
        key: this.env.LOCAL_STORE_KEY,
        url: "http://localhost:11435",
        fetch: (url, init) => localStore.fetch(url, init),
        router,
      });
    }

    return createSafeStorage({
      userId,
      sql: this.ctx.storage.sql as unknown as SqlExecutor,
    });
  }
}

export { newCompanionState };
