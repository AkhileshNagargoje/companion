import { LIMITS, ModelUnavailable } from "@companion/shared";
import type {
  ChatEvent,
  ChatRequest,
  ChatTurn,
  CompanionState,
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
  /** Background jobs, one at a time. They wait for the model, so messages can arrive meanwhile. */
  private jobs: Promise<unknown> = Promise.resolve();
  /** Short storage steps that must not overlap. Never holds while a model is working. */
  private steps: Promise<unknown> = Promise.resolve();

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
    await this.inBackground(async () => {
      for (const mode of ["safe", "private"] as const) {
        // Reflection is best-effort. If the PC is off, the texts wait for the next time.
        await this.reflect(userId, mode, router).catch(() => {});
      }
    });
  }

  private async reflect(userId: UserId, mode: Mode, router: Router): Promise<void> {
    if ((await this.ctx.storage.get<number>(reflectKey(mode)) ?? 0) < MIN_REFLECT_TEXTS) return;
    const store = this.getStore(userId, mode, router);
    const turns = await this.waitingTurns(store, reflectKey(mode));
    if (turns.length > 0) {
      const res = await router.complete(buildReflectionRequest(mode, await store.getState(), turns));
      const parsed = parseReflection(res.text, turns);
      if (parsed) {
        const diary = await this.oneStep(async () => {
          const result = applyReflection(await store.getState(), parsed, this.now());
          await store.saveState(result.state);
          return result.diary;
        });
        if (diary) await store.addMemories([diary]);
      }
    }
    await this.addToCount(reflectKey(mode), -turns.length);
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

          const [rawState, facts, unsummarisedTurns, recentForDedup, memories] = await Promise.all([
            store.getState(),
            store.listFacts(),
            this.waitingTurns(store, summaryKey(lockedMode)),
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

          await this.saveTurns(store, lockedMode, userTurn, herTurn);
          this.ctx.waitUntil(this.inBackground(() => this.runJobs(store, router, lockedMode)));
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

  /** Saves one exchange and counts it for the background jobs. A resent message counts once. */
  private saveTurns(store: CompanionStore, mode: Mode, userTurn: ChatTurn, herTurn: ChatTurn): Promise<void> {
    return this.oneStep(async () => {
      const saved = await store.recentTurns(LIMITS.recentTurnsMax);
      if (saved.some((t) => t.id === herTurn.id)) return;
      await store.addTurns([userTurn, herTurn]);
      for (const key of [analyseKey(mode), summaryKey(mode), reflectKey(mode)]) {
        await this.ctx.storage.put(key, ((await this.ctx.storage.get<number>(key)) ?? 0) + 2);
      }
    });
  }

  /** The texts a job has not used yet, oldest first. */
  private waitingTurns(store: CompanionStore, key: string): Promise<ChatTurn[]> {
    return this.oneStep(async () => {
      const count = (await this.ctx.storage.get<number>(key)) ?? 0;
      return count > 0 ? store.recentTurns(count) : [];
    });
  }

  /** Jobs subtract what they used, so texts that arrived meanwhile stay counted. */
  private addToCount(key: string, change: number): Promise<void> {
    return this.oneStep(async () => {
      await this.ctx.storage.put(key, Math.max(0, ((await this.ctx.storage.get<number>(key)) ?? 0) + change));
    });
  }

  /** Reads the newest state first, so one job never overwrites what another one saved. */
  private changeState(store: CompanionStore, change: (state: CompanionState) => CompanionState): Promise<void> {
    return this.oneStep(async () => store.saveState(change(await store.getState())));
  }

  private oneStep<T>(work: () => Promise<T>): Promise<T> {
    const result = this.steps.then(work);
    this.steps = result.catch(() => {});
    return result;
  }

  private inBackground(work: () => Promise<void>): Promise<void> {
    // Background jobs must never crash waitUntil or leak private text.
    const result = this.jobs.then(work).catch(() => {});
    this.jobs = result;
    return result;
  }

  private async runJobs(store: CompanionStore, router: Router, mode: Mode): Promise<void> {
    await this.analyse(store, router, mode);
    await this.summarise(store, router, mode);
  }

  private async analyse(store: CompanionStore, router: Router, mode: Mode): Promise<void> {
    const turns = await this.waitingTurns(store, analyseKey(mode));
    if (turns.length < ANALYSE_TEXTS_NEEDED) return;

    const res = await router.complete(buildAnalysisRequest(mode, turns)).catch(() => null);
    const parsed = res ? parseAnalysis(res.text) : null;
    if (parsed) {
      await this.changeState(store, (state) => ({ ...state, mood: updateMood(state.mood, state.traits, parsed, this.now()) }));
      const { save, facts } = createMemoryLogic({ minSimilarity: MIN_SIMILARITY[mode] }).decide(turns, parsed);
      if (facts.length > 0) await store.saveFacts(facts);
      if (save.length > 0) await store.addMemories(save);
    }
    await this.addToCount(analyseKey(mode), -turns.length);
  }

  private async summarise(store: CompanionStore, router: Router, mode: Mode): Promise<void> {
    const turns = await this.waitingTurns(store, summaryKey(mode));
    if (turns.length < LIMITS.recentTurnsMax) return;

    const oldest = turns.slice(0, LIMITS.summariseEveryTurns);
    const { summary: previous } = await store.getState();
    const res = await router.complete(buildSummaryRequest(mode, previous, oldest)).catch(() => null);
    const summary = res ? parseSummary(res.text) : null;
    // If it failed, the texts stay counted and the next message tries again.
    if (!summary) return;
    await this.changeState(store, (state) => ({ ...state, summary }));
    await this.addToCount(summaryKey(mode), -oldest.length);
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
