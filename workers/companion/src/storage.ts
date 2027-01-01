import { SINGLE_FACT_KEYS } from "@companion/shared";
import type {
  ChatTurn,
  CompanionState,
  CompanionStore,
  Fact,
  Memory,
  MemoryMatch,
  Mood,
  NewFact,
  NewMemory,
  UserId,
} from "@companion/shared";
import { newCompanionState } from "./personality.ts";

/** Minimal subset of Cloudflare DO `SqlStorage` so `storage.ts` can be tested without Wrangler. */
export interface SqlResult<T = Record<string, unknown>> {
  toArray(): T[];
}

export interface SqlExecutor {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlResult<T>;
}

/** Optional Vectorize adapter plugged in by `vectors.ts` (P-06). */
export interface VectorIndex {
  upsert(items: Array<{ id: string; text: string }>): Promise<void>;
  search(query: string, limit: number): Promise<Array<{ id: string; similarity: number }>>;
  delete(id: string): Promise<void>;
  deleteAll(): Promise<void>;
}

export interface SafeStorageOptions {
  userId: UserId;
  sql: SqlExecutor;
  vectors?: VectorIndex;
  now?: () => Date;
}

const SCHEMA_STATEMENTS = [
  "CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), traits TEXT NOT NULL, relationship TEXT NOT NULL, inside_jokes TEXT NOT NULL, opinions TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS mood (id INTEGER PRIMARY KEY CHECK (id = 1), valence REAL NOT NULL, arousal REAL NOT NULL, label TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS summary (id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS turns (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS facts (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, key TEXT NOT NULL, value TEXT NOT NULL, confidence REAL NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS memories (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, text TEXT NOT NULL, importance REAL NOT NULL, created_at TEXT NOT NULL)",
];

const FACT_SELECT = "SELECT id, key, value, confidence, updated_at AS updatedAt FROM facts";
const SINGLE_KEYS: ReadonlySet<string> = new Set<string>(SINGLE_FACT_KEYS);

/** Creates the safe-mode DO SQLite tables if they do not exist yet. */
export function initSafeSchema(sql: SqlExecutor): void {
  for (const stmt of SCHEMA_STATEMENTS) {
    sql.exec(stmt);
  }
}

/**
 * Safe-mode `CompanionStore` backed by Durable Object SQLite (`ctx.storage.sql`).
 * Private-mode sessions never use this store; they use `createPrivateStore`.
 */
export function createSafeStorage({ userId, sql, vectors, now = () => new Date() }: SafeStorageOptions): CompanionStore {
  initSafeSchema(sql);

  const isoNow = () => now().toISOString();

  return {
    userId,
    mode: "safe",

    async getState(): Promise<CompanionState> {
      const stateRow = sql
        .exec<{ traits: string; relationship: string; inside_jokes: string; opinions: string }>(
          "SELECT traits, relationship, inside_jokes, opinions FROM state WHERE id = 1",
        )
        .toArray()[0];

      if (!stateRow) return newCompanionState(now());

      const moodRow = sql
        .exec<Mood>("SELECT valence, arousal, label, updated_at AS updatedAt FROM mood WHERE id = 1")
        .toArray()[0];
      const summaryRow = sql.exec<{ text: string }>("SELECT text FROM summary WHERE id = 1").toArray()[0];
      const fallback = newCompanionState(now());

      return {
        traits: JSON.parse(stateRow.traits) as CompanionState["traits"],
        relationship: JSON.parse(stateRow.relationship) as CompanionState["relationship"],
        mood: moodRow ?? fallback.mood,
        summary: summaryRow?.text ?? "",
        insideJokes: JSON.parse(stateRow.inside_jokes) as string[],
        opinions: JSON.parse(stateRow.opinions) as Record<string, string>,
      };
    },

    async saveState(state: CompanionState): Promise<void> {
      sql.exec(
        "INSERT OR REPLACE INTO state (id, traits, relationship, inside_jokes, opinions) VALUES (1, ?, ?, ?, ?)",
        JSON.stringify(state.traits),
        JSON.stringify(state.relationship),
        JSON.stringify(state.insideJokes),
        JSON.stringify(state.opinions),
      );
      sql.exec(
        "INSERT OR REPLACE INTO mood (id, valence, arousal, label, updated_at) VALUES (1, ?, ?, ?, ?)",
        state.mood.valence,
        state.mood.arousal,
        state.mood.label,
        state.mood.updatedAt,
      );
      sql.exec("INSERT OR REPLACE INTO summary (id, text, updated_at) VALUES (1, ?, ?)", state.summary, isoNow());
    },

    async addTurns(turns: ChatTurn[]): Promise<void> {
      for (const t of turns) {
        sql.exec(
          "INSERT INTO turns (id, session_id, role, text, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
          t.id,
          t.sessionId,
          t.role,
          t.text,
          t.at,
        );
      }
    },

    async recentTurns(limit: number): Promise<ChatTurn[]> {
      const capped = Math.max(0, Math.floor(limit));
      return sql
        .exec<ChatTurn>(
          "SELECT id, session_id AS sessionId, role, text, at FROM turns ORDER BY n DESC LIMIT ?",
          capped,
        )
        .toArray()
        .reverse();
    },

    async listFacts(): Promise<Fact[]> {
      return sql.exec<Fact>(`${FACT_SELECT} ORDER BY n ASC`).toArray();
    },

    async saveFacts(facts: NewFact[]): Promise<void> {
      for (const { key, value, confidence } of facts) {
        if (SINGLE_KEYS.has(key)) {
          sql.exec("DELETE FROM facts WHERE key = ?", key);
        } else {
          const existing = sql.exec<{ value: string }>("SELECT value FROM facts WHERE key = ?", key).toArray();
          if (existing.some((row) => row.value.toLowerCase() === value.toLowerCase())) continue;
        }
        sql.exec(
          "INSERT INTO facts (id, key, value, confidence, updated_at) VALUES (?, ?, ?, ?, ?)",
          crypto.randomUUID(),
          key,
          value,
          confidence,
          isoNow(),
        );
      }
    },

    async updateFact(id: string, value: string): Promise<Fact | null> {
      sql.exec("UPDATE facts SET value = ?, confidence = 1, updated_at = ? WHERE id = ?", value, isoNow(), id);
      return sql.exec<Fact>(`${FACT_SELECT} WHERE id = ?`, id).toArray()[0] ?? null;
    },

    async deleteFact(id: string): Promise<void> {
      sql.exec("DELETE FROM facts WHERE id = ?", id);
    },

    async listMemories(): Promise<Memory[]> {
      return sql
        .exec<Memory>("SELECT id, text, importance, created_at AS createdAt FROM memories ORDER BY n ASC")
        .toArray();
    },

    async addMemories(memories: NewMemory[]): Promise<void> {
      if (memories.length === 0) return;
      const inserted: Array<{ id: string; text: string }> = [];
      const createdAt = isoNow();
      for (const m of memories) {
        const id = crypto.randomUUID();
        sql.exec("INSERT INTO memories (id, text, importance, created_at) VALUES (?, ?, ?, ?)", id, m.text, m.importance, createdAt);
        inserted.push({ id, text: m.text });
      }
      if (vectors) {
        await vectors.upsert(inserted);
      }
    },

    async searchMemories(query: string, limit: number): Promise<MemoryMatch[]> {
      if (!vectors || limit <= 0) return [];
      const hits = await vectors.search(query, limit);
      if (hits.length === 0) return [];

      const byId = new Map(
        sql
          .exec<Memory>("SELECT id, text, importance, created_at AS createdAt FROM memories")
          .toArray()
          .map((m) => [m.id, m]),
      );

      const matches: MemoryMatch[] = [];
      for (const hit of hits) {
        const mem = byId.get(hit.id);
        if (mem) matches.push({ ...mem, similarity: hit.similarity });
      }
      return matches;
    },

    async deleteMemory(id: string): Promise<void> {
      sql.exec("DELETE FROM memories WHERE id = ?", id);
      if (vectors) {
        await vectors.delete(id);
      }
    },

    async deleteEverything(): Promise<void> {
      for (const table of ["state", "mood", "summary", "turns", "facts", "memories"]) {
        sql.exec(`DELETE FROM ${table}`);
      }
      if (vectors) {
        await vectors.deleteAll();
      }
    },
  };
}
