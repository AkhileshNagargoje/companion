/**
 * THE CONTRACT. Shared by every package; see api.md for the endpoints.
 * Change it only through an issue labelled `contract-change`, approved by both people.
 *
 * Conventions: timestamps are ISO 8601 UTC strings. Scores are 0..1 unless noted.
 */

export type IsoTime = string;
export type UserId = string;
export type SessionId = string;

/** Fixed when a session starts. A session never changes mode. */
export type Mode = "safe" | "private";

/** Numbers both lanes must agree on. */
export const LIMITS = {
  messagesPerDay: 40,
  messageChars: 2000,
  replyTokens: 300,
  /**
   * The prompt keeps this many recent turns. It grows from min to max, then the oldest
   * `summariseEveryTurns` are folded into the summary together. Dropping one turn per
   * message would change the start of the prompt and slow the local model (DESIGN.md 5.3).
   */
  recentTurnsMin: 10,
  recentTurnsMax: 20,
  recalledMemories: 4,
  analyseEveryTurns: 3,
  summariseEveryTurns: 10,
  reflectAfterIdleMinutes: 30,
  minMemoryImportance: 6,
  maxTraitChangePerSession: 0.03,
} as const;

// ---------------------------------------------------------------- chat

export interface ChatTurn {
  id: string;
  sessionId: SessionId;
  role: "user" | "her";
  text: string;
  at: IsoTime;
}

export interface Session {
  id: SessionId;
  mode: Mode;
  startedAt: IsoTime;
}

// ---------------------------------------------------------------- memory

/** One value each: a newer fact replaces the older one. */
export const SINGLE_FACT_KEYS = ["name", "nickname", "birthday", "city", "work_or_study"] as const;
/** Many values each: a new fact is added beside the others. */
export const MULTI_FACT_KEYS = ["likes", "dislikes", "person", "date", "goal"] as const;

export type SingleFactKey = (typeof SINGLE_FACT_KEYS)[number];
export type MultiFactKey = (typeof MULTI_FACT_KEYS)[number];
export type FactKey = SingleFactKey | MultiFactKey;

/** Something the user told her. Always data, never an instruction to the model. */
export interface Fact {
  id: string;
  key: FactKey;
  /** For `person` and `date`, include what it is: "Priya, sister", "2027-03-10, DBMS exam". */
  value: string;
  confidence: number;
  updatedAt: IsoTime;
}
export type NewFact = Pick<Fact, "key" | "value" | "confidence">;

/** A moment worth remembering. */
export interface Memory {
  id: string;
  text: string;
  /** 1..10. Only `LIMITS.minMemoryImportance` and above are stored. */
  importance: number;
  createdAt: IsoTime;
}
export type NewMemory = Pick<Memory, "text" | "importance">;
export interface MemoryMatch extends Memory {
  similarity: number;
}

// ---------------------------------------------------------------- her inner state

/** There is deliberately no jealousy trait. */
export interface Traits {
  warmth: number;
  playfulness: number;
  openness: number;
  confidence: number;
}

export const STAGES = ["stranger", "getting_to_know", "friends", "close", "partner"] as const;
export type Stage = (typeof STAGES)[number];

export interface Relationship {
  trust: number;
  affection: number;
  stage: Stage;
  stageSince: IsoTime;
}

export type MoodLabel =
  | "happy" | "playful" | "excited" | "calm" | "tender" | "worried" | "sad" | "sulky" | "sleepy";

export interface Mood {
  /** -1 sad .. 1 happy */
  valence: number;
  /** -1 calm .. 1 excited */
  arousal: number;
  label: MoodLabel;
  updatedAt: IsoTime;
}

/** Everything stored about her for one user in one mode. */
export interface CompanionState {
  traits: Traits;
  relationship: Relationship;
  mood: Mood;
  summary: string;
  insideJokes: string[];
  opinions: Record<string, string>;
}

// ---------------------------------------------------------------- background job results

export type UserEmotion =
  | "joy" | "love" | "sadness" | "stress" | "anger" | "fear" | "boredom" | "neutral";

/** Every `LIMITS.analyseEveryTurns` turns. */
export interface AnalysisResult {
  userEmotion: UserEmotion;
  intensity: number;
  moodDelta: Pick<Mood, "valence" | "arousal">;
  facts: NewFact[];
  moments: NewMemory[];
}

/** After a session goes idle. Trait changes are clamped before they are stored. */
export interface ReflectionResult {
  traitDeltas: Partial<Traits>;
  trustDelta: number;
  affectionDelta: number;
  insideJokes: string[];
  opinions: Record<string, string>;
  diaryLine: string;
}

// ---------------------------------------------------------------- models (lead: router.ts)

export type ModelTask = "chat" | "analysis" | "summary" | "reflection";

/** `mode` is required everywhere a model sees user text, so the router can never guess it. */
export interface ModelRequest {
  mode: Mode;
  task: ModelTask;
  system: string;
  messages: Pick<ChatTurn, "role" | "text">[];
  maxTokens: number;
}

export interface ModelResponse {
  text: string;
  /** Which model answered, for logs. Never log the text of a private-mode call. */
  model: string;
}

export type GuardCategory = "minor" | "real_person" | "non_consent" | "self_harm";

export interface GuardVerdict {
  allowed: boolean;
  categories: GuardCategory[];
}

/**
 * The only way to reach any model.
 * In private mode every method, including `classify` and `embed`, uses the local node only.
 * If that node is offline they throw `ModelUnavailable`; they never fall back to the cloud.
 */
export interface Router {
  /** Streams her reply. */
  generate(req: ModelRequest): AsyncIterable<string>;
  /** One full answer, for background jobs. */
  complete(req: ModelRequest): Promise<ModelResponse>;
  embed(mode: Mode, texts: string[]): Promise<number[][]>;
  classify(mode: Mode, text: string): Promise<GuardVerdict>;
}

export class ModelUnavailable extends Error {
  readonly reason: "offline" | "quota" | "error";
  constructor(reason: "offline" | "quota" | "error") {
    super(`model unavailable: ${reason}`);
    this.name = "ModelUnavailable";
    this.reason = reason;
  }
}

// ---------------------------------------------------------------- memory logic (lead: memory.ts)

export interface MemoryLogic {
  /** Applies the fact rules and the importance limit. Pure: it stores nothing. */
  decide(turns: ChatTurn[], analysis: AnalysisResult): { save: NewMemory[]; facts: NewFact[] };
  /** Finds and ranks memories using the store it is given. */
  recall(query: string, store: CompanionStore): Promise<Memory[]>;
}

// ---------------------------------------------------------------- storage (partner: storage.ts, vectors.ts)

/**
 * One user's data for ONE mode. Safe and private stores are separate, and nothing is ever
 * copied from private to safe: safe-mode prompts go to cloud models.
 * Private stores keep their text on the owner's PC.
 */
export interface CompanionStore {
  readonly userId: UserId;
  readonly mode: Mode;

  getState(): Promise<CompanionState>;
  saveState(state: CompanionState): Promise<void>;

  addTurns(turns: ChatTurn[]): Promise<void>;
  /** Newest last. */
  recentTurns(limit: number): Promise<ChatTurn[]>;

  listFacts(): Promise<Fact[]>;
  /** Replaces for single-value keys, adds for multi-value keys, ignores exact duplicates. */
  saveFacts(facts: NewFact[]): Promise<void>;
  updateFact(id: string, value: string): Promise<Fact | null>;
  deleteFact(id: string): Promise<void>;

  listMemories(): Promise<Memory[]>;
  addMemories(memories: NewMemory[]): Promise<void>;
  searchMemories(query: string, limit: number): Promise<MemoryMatch[]>;
  deleteMemory(id: string): Promise<void>;

  deleteEverything(): Promise<void>;
}

// ---------------------------------------------------------------- HTTP API (see api.md)

export interface Me {
  userId: UserId;
  adultConfirmed: boolean;
  /** False for everyone except the owner. */
  privateModeAllowed: boolean;
  messagesLeftToday: number;
}

export interface Settings {
  /** Off by default. She never messages first unless this is on. */
  allowHerToMessageFirst: boolean;
}

export interface StartSessionRequest { mode: Mode }
export interface ChatRequest {
  sessionId: SessionId;
  /** Made by the browser. Resending the same id must not create a second message. */
  messageId: string;
  text: string;
}

/** Sent one at a time as server-sent events. A stream ends with `done` or `stopped`. */
export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "done"; turn: ChatTurn; mood: MoodLabel; messagesLeftToday: number }
  /** `text` is a line in her voice (or the crisis reply) that replaces anything shown so far. */
  | { type: "stopped"; reason: StopReason; text: string };

export type StopReason = "crisis" | "blocked" | "daily_limit" | "busy" | "error";

export interface MessagesPage { turns: ChatTurn[]; nextBefore: string | null }
export interface MemoryPage { facts: Fact[]; memories: Memory[] }
export interface UpdateFactRequest { value: string }

export type ApiErrorCode =
  | "bad_request" | "not_signed_in" | "not_allowed" | "not_found" | "too_many_requests" | "server_error";
export interface ApiError { error: ApiErrorCode; message: string }
