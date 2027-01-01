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
import { currentMood, updateMood } from "./emotion.ts";
import { createLocalNode } from "./local-node.ts";
import { acceptFactValue, createMemoryLogic, MIN_SIMILARITY } from "./memory.ts";
import { applyReflection, newCompanionState } from "./personality.ts";
import { createPrivateStore } from "./private-store.ts";
import { buildPrompt } from "./prompt.ts";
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

export interface CompanionDeps {
  router?: Router;
  now?: () => Date;
}

interface CompanionChatPayload extends ChatRequest {
  userId: UserId;
  mode: Mode;
  /** Counted by the gateway. */
  messagesLeftToday: number;
}

const DEFAULT_CHARACTER_MD = `## Who she is
A warm, witty 23-year-old companion who texts like a close friend.

## Example chats
User: hey, long day today
Her: ugh tell me about it, what happened?`;

const STORAGE_META_USER = "meta:userId";
const STORAGE_SESSION_PREFIX = "sessionMode:";
const ANALYSE_TEXTS_NEEDED = LIMITS.analyseEveryTurns * 2;
const MIN_REFLECT_TEXTS = 4;

const analyseKey = (mode: Mode) => `count:analyse:${mode}`;
const summaryKey = (mode: Mode) => `count:summary:${mode}`;
const reflectKey = (mode: Mode) => `count:reflect:${mode}`;

/**
 * One Durable Object per user. Holds safe-mode SQLite state, enforces per-session mode lock,
 * streams replies, tracks per-mode counters, and schedules reflection 30 minutes after idle.
 */
export class Companion {
  private readonly ctx: DurableObjectState;
  private readonly env: CompanionEnv;
  private readonly customRouter: Router | undefined;
  private readonly now: () => Date;

  constructor(ctx: DurableObjectState, env: CompanionEnv, deps: CompanionDeps = {}) {
    this.ctx = ctx;
    this.env = env;
    this.customRouter = deps.router;
    this.now = deps.now ?? (() => new Date());
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const userId = url.searchParams.get("userId") ?? (await this.ctx.storage.get<UserId>(STORAGE_META_USER)) ?? "";
    const mode = (url.searchParams.get("mode") as Mode | null) ?? "safe";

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
      const body = (await request.json().catch(() => null)) as { value?: unknown } | null;
      if (!body || typeof body.value !== "string") {
        return Response.json({ error: "bad_request", message: "invalid fact value" }, { status: 400 });
      }
      const existing = (await store.listFacts()).find((f) => f.id === id);
      if (!existing) {
        return Response.json({ error: "not_found", message: "fact not found" }, { status: 404 });
      }
      const accepted = acceptFactValue(existing.key, body.value);
      if (accepted === null) {
        return Response.json({ error: "bad_request", message: "fact rejected by safety rules" }, { status: 400 });
      }
      const updated = await store.updateFact(id, accepted);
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

  /** Fires 30 minutes after the last message; reflects on each mode that has >= 4 new texts. */
  async alarm(): Promise<void> {
    const userId = await this.ctx.storage.get<UserId>(STORAGE_META_USER);
    if (!userId) return;

    const router = this.buildRouter();
    for (const mode of ["safe", "private"] as const) {
      const newCount = (await this.ctx.storage.get<number>(reflectKey(mode))) ?? 0;
      if (newCount < MIN_REFLECT_TEXTS) continue;

      try {
        const store = this.getStore(userId, mode, router);
        const [state, turns] = await Promise.all([store.getState(), store.recentTurns(newCount)]);
        if (turns.length === 0) {
          await this.ctx.storage.put(reflectKey(mode), 0);
          continue;
        }

        const req = buildReflectionRequest(mode, state, turns);
        const res = await router.complete(req);
        const parsed = parseReflection(res.text, turns);
        if (parsed) {
          const { state: nextState, diary } = applyReflection(state, parsed, this.now());
          await store.saveState(nextState);
          if (diary) {
            await store.addMemories([diary]);
          }
        }
        await this.ctx.storage.put(reflectKey(mode), 0);
      } catch {
        // Reflection is best-effort; private mode offline or model errors never fall back to cloud.
      }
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
    await this.scheduleReflectionAlarm();

    const router = this.buildRouter();
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const send = (event: ChatEvent) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        };

        try {
          const store = this.getStore(payload.userId, lockedMode, router);
          const memoryLogic = createMemoryLogic({ minSimilarity: MIN_SIMILARITY[lockedMode] });
          const unsummarisedCount = (await this.ctx.storage.get<number>(summaryKey(lockedMode))) ?? 0;

          const [rawState, facts, unsummarisedTurns, recentForDedup, memories] = await Promise.all([
            store.getState(),
            store.listFacts(),
            unsummarisedCount > 0 ? store.recentTurns(unsummarisedCount) : Promise.resolve([] as ChatTurn[]),
            store.recentTurns(LIMITS.recentTurnsMax),
            memoryLogic.recall(payload.text, store),
          ]);

          const now = this.now();
          const state = {
            ...rawState,
            mood: currentMood(rawState.mood, rawState.traits, now),
          };

          const herTurnId = `${payload.messageId}:her`;
          const existingReply = recentForDedup.find((t) => t.id === herTurnId);
          if (existingReply) {
            send({ type: "text", text: existingReply.text });
            send({
              type: "done",
              turn: existingReply,
              mood: state.mood.label,
              messagesLeftToday: payload.messagesLeftToday,
            });
            return;
          }

          const character = parseCharacter(this.env.CHARACTER_MD ?? DEFAULT_CHARACTER_MD);
          const req = buildPrompt({
            mode: lockedMode,
            tone: "normal",
            character,
            state,
            facts,
            memories,
            turns: unsummarisedTurns,
            message: payload.text,
          });

          let reply = "";
          for await (const chunk of router.generate(req)) {
            reply += chunk;
            send({ type: "text", text: chunk });
          }

          const at = this.now().toISOString();
          const userTurn: ChatTurn = {
            id: payload.messageId,
            sessionId: payload.sessionId,
            role: "user",
            text: payload.text,
            at,
          };
          const herTurn: ChatTurn = {
            id: herTurnId,
            sessionId: payload.sessionId,
            role: "her",
            text: reply.trim(),
            at,
          };

          await store.addTurns([userTurn, herTurn]);
          this.ctx.waitUntil(this.afterReply(store, router, lockedMode));
          send({ type: "done", turn: herTurn, mood: state.mood.label, messagesLeftToday: payload.messagesLeftToday });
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

  private async afterReply(store: CompanionStore, router: Router, mode: Mode): Promise<void> {
    try {
      const memoryLogic = createMemoryLogic({ minSimilarity: MIN_SIMILARITY[mode] });

      const nextAnalyse = ((await this.ctx.storage.get<number>(analyseKey(mode))) ?? 0) + 2;
      const nextSummary = ((await this.ctx.storage.get<number>(summaryKey(mode))) ?? 0) + 2;
      const nextReflect = ((await this.ctx.storage.get<number>(reflectKey(mode))) ?? 0) + 2;

      await Promise.all([
        this.ctx.storage.put(analyseKey(mode), nextAnalyse),
        this.ctx.storage.put(summaryKey(mode), nextSummary),
        this.ctx.storage.put(reflectKey(mode), nextReflect),
      ]);

      if (nextAnalyse >= ANALYSE_TEXTS_NEEDED) {
        const slice = await store.recentTurns(nextAnalyse);
        const analysisRes = await router.complete(buildAnalysisRequest(mode, slice)).catch(() => null);
        const parsed = analysisRes ? parseAnalysis(analysisRes.text) : null;
        if (parsed) {
          const state = await store.getState();
          const nextMood = updateMood(state.mood, state.traits, parsed, this.now());
          await store.saveState({ ...state, mood: nextMood });

          const { save, facts } = memoryLogic.decide(slice, parsed);
          if (facts.length > 0) await store.saveFacts(facts);
          if (save.length > 0) await store.addMemories(save);
        }
        await this.ctx.storage.put(analyseKey(mode), 0);
      }

      if (nextSummary >= LIMITS.recentTurnsMax) {
        const unsummarised = await store.recentTurns(nextSummary);
        const oldest = unsummarised.slice(0, LIMITS.summariseEveryTurns);
        const state = await store.getState();
        const summaryRes = await router.complete(buildSummaryRequest(mode, state.summary, oldest)).catch(() => null);
        const nextText = summaryRes ? parseSummary(summaryRes.text) : null;
        if (nextText) {
          await store.saveState({ ...state, summary: nextText });
          await this.ctx.storage.put(summaryKey(mode), Math.max(0, nextSummary - LIMITS.summariseEveryTurns));
        }
      }
    } catch {
      // Background jobs must never crash waitUntil or leak private text.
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
    await this.ctx.storage.setAlarm(this.now().getTime() + LIMITS.reflectAfterIdleMinutes * 60_000);
  }

  private buildRouter(): Router {
    if (this.customRouter) return this.customRouter;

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
      now: this.now,
    });
  }
}

export { newCompanionState };
