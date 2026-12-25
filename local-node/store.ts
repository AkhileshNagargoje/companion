/**
 * Keeps all private-mode data in one SQLite file on the owner's PC. See README.md to run it.
 * Listens on this PC only. The Worker reaches it through Workers VPC (`private-store.ts`).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SINGLE_FACT_KEYS } from "@companion/shared";
import type { ChatTurn, CompanionState, Fact, Memory, MemoryMatch, NewFact, NewMemory } from "@companion/shared";

export const STORE_PORT = 11435;
const MIN_KEY_CHARS = 32;
const MAX_BODY_BYTES = 2_000_000;

const SCHEMA = `
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS turns (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, sessionId TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS facts (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, key TEXT NOT NULL, value TEXT NOT NULL, confidence REAL NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS memories (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, text TEXT NOT NULL, importance REAL NOT NULL, createdAt TEXT NOT NULL, vector BLOB NOT NULL);
`;

export function openStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const rows = <T>(sql: string, ...values: (string | number)[]) => db.prepare(sql).all(...values) as T[];
  const run = (sql: string, ...values: (string | number | Uint8Array)[]) => void db.prepare(sql).run(...values);
  const now = () => new Date().toISOString();

  /** All of it is saved, or none of it. */
  function together(work: () => void) {
    db.exec("BEGIN");
    try {
      work();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const FACT = "SELECT id, key, value, confidence, updatedAt FROM facts";
  const calls = {
    getState(): CompanionState | null {
      const row = db.prepare("SELECT json FROM state").get();
      return row ? JSON.parse(row.json as string) : null;
    },
    saveState: (state: CompanionState) => run("INSERT OR REPLACE INTO state (id, json) VALUES (1, ?)", JSON.stringify(state)),

    /** Sending the same turn again changes nothing. */
    addTurns: (turns: ChatTurn[]) => together(() => {
      for (const t of turns) run("INSERT INTO turns (id, sessionId, role, text, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", t.id, t.sessionId, t.role, t.text, t.at);
    }),
    recentTurns: (limit: number) => rows<ChatTurn>("SELECT id, sessionId, role, text, at FROM turns ORDER BY n DESC LIMIT ?", Math.max(0, limit)).reverse(),

    listFacts: () => rows<Fact>(`${FACT} ORDER BY n`),
    saveFacts: (facts: NewFact[]) => together(() => {
      for (const { key, value, confidence } of facts) {
        if ((SINGLE_FACT_KEYS as readonly string[]).includes(key)) run("DELETE FROM facts WHERE key = ?", key);
        else if (rows<Fact>(`${FACT} WHERE key = ?`, key).some((f) => f.value.toLowerCase() === value.toLowerCase())) continue;
        run("INSERT INTO facts (id, key, value, confidence, updatedAt) VALUES (?, ?, ?, ?, ?)", crypto.randomUUID(), key, value, confidence, now());
      }
    }),
    updateFact(id: string, value: string): Fact | null {
      run("UPDATE facts SET value = ?, confidence = 1, updatedAt = ? WHERE id = ?", value, now(), id);
      return rows<Fact>(`${FACT} WHERE id = ?`, id)[0] ?? null;
    },
    deleteFact: (id: string) => run("DELETE FROM facts WHERE id = ?", id),

    listMemories: () => rows<Memory>("SELECT id, text, importance, createdAt FROM memories ORDER BY n"),
    addMemories(memories: NewMemory[], vectors: number[][]) {
      if (vectors.length !== memories.length) throw new Error("one vector per memory");
      together(() => memories.forEach((m, i) => {
        run("INSERT INTO memories (id, text, importance, createdAt, vector) VALUES (?, ?, ?, ?, ?)", crypto.randomUUID(), m.text, m.importance, now(), new Uint8Array(new Float32Array(vectors[i]!).buffer));
      }));
    },
    searchMemories: (wanted: number[], limit: number): MemoryMatch[] =>
      rows<Memory & { vector: Uint8Array }>("SELECT id, text, importance, createdAt, vector FROM memories")
        // `slice` copies the bytes, because SQLite may hand them over at an address floats cannot use.
        .map(({ vector, ...memory }) => ({ ...memory, similarity: closeness(wanted, new Float32Array(vector.slice().buffer)) }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, Math.max(0, limit)),
    deleteMemory: (id: string) => run("DELETE FROM memories WHERE id = ?", id),

    deleteEverything() {
      together(() => { for (const table of ["state", "turns", "facts", "memories"]) run(`DELETE FROM ${table}`); });
      db.exec("VACUUM");
    },
  };
  return { calls, close: () => db.close() };
}

/** Cosine similarity. Vectors from another embedding model never match. */
function closeness(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return 0;
  let [dot, aa, bb] = [0, 0, 0];
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! ** 2;
    bb += b[i]! ** 2;
  }
  return dot / (Math.sqrt(aa * bb) || 1);
}

export interface StoreServerConfig {
  store: ReturnType<typeof openStore>;
  /** Shared with the Worker. Without it, any web page open on this PC could try to read the chats. */
  key: string;
  /** The only user id that is let in, whatever the gateway says. */
  owner: string;
}

export function createStoreServer({ store, key, owner }: StoreServerConfig) {
  if (key.length < MIN_KEY_CHARS) throw new Error(`LOCAL_STORE_KEY needs at least ${MIN_KEY_CHARS} characters`);
  if (!owner) throw new Error("LOCAL_STORE_OWNER is missing");
  const hash = (text: string) => createHash("sha256").update(text).digest();
  const same = (given: string | undefined, right: string) => timingSafeEqual(hash(given ?? ""), hash(right));
  const calls = store.calls as Record<string, (...args: never[]) => unknown>;

  return createServer(async (req, res) => {
    const reply = (status: number, body: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      if (!same(req.headers["x-store-key"], key)) return reply(401, {});
      if (!same(req.headers["x-user-id"], encodeURIComponent(owner))) return reply(403, {});
      const name = req.url.replace(/^\/store\//, "");
      if (req.method !== "POST" || !Object.hasOwn(calls, name)) return reply(404, {});

      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > MAX_BODY_BYTES) return reply(413, {});
        chunks.push(chunk);
      }
      const args = JSON.parse(await new Blob(chunks).text()) as never[];
      reply(200, { result: calls[name]!(...args) ?? null });
    } catch {
      // Says nothing about why: the reason could hold private text.
      reply(500, {});
    }
  });
}

if (import.meta.main) {
  const path = process.env.LOCAL_STORE_FILE ?? join(homedir(), ".companion", "private.db");
  mkdirSync(dirname(path), { recursive: true });
  createStoreServer({ store: openStore(path), key: process.env.LOCAL_STORE_KEY ?? "", owner: process.env.LOCAL_STORE_OWNER ?? "" })
    .on("error", (error) => {
      console.error(error.code === "EADDRINUSE" ? `Port ${STORE_PORT} is already in use. Is the store already running?` : `The store stopped: ${error.code ?? "unknown error"}`);
      process.exit(1);
    })
    .listen(STORE_PORT, "127.0.0.1", () => console.log(`Private store is on. Data: ${path}\nPress Ctrl+C to turn it off.`));
}
