import { describe, expect, it } from "vitest";
import type { ChatTurn } from "@companion/shared";
import { newCompanionState } from "./personality.ts";
import { createSafeStorage } from "./storage.ts";
import type { SqlExecutor, VectorIndex } from "./storage.ts";

interface NodeSqlite {
  DatabaseSync: new (path: string) => {
    prepare(sql: string): {
      run(...values: unknown[]): void;
      all(...values: unknown[]): unknown[];
    };
    close(): void;
  };
}

function makeMemorySql(): { sql: SqlExecutor; close: () => void } {
  const { DatabaseSync } = (
    globalThis as unknown as { process: { getBuiltinModule(id: string): NodeSqlite } }
  ).process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(":memory:");

  const sql: SqlExecutor = {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const upper = query.trimStart().toUpperCase();
      if (upper.startsWith("SELECT")) {
        const rows = stmt.all(...bindings) as T[];
        return { toArray: () => rows };
      }
      stmt.run(...bindings);
      return { toArray: () => [] as T[] };
    },
  };
  return { sql, close: () => db.close() };
}

describe("createSafeStorage", () => {
  it("persists state, mood, summary, and turns without duplicating message ids", async () => {
    const { sql, close } = makeMemorySql();
    try {
      const store = createSafeStorage({
        userId: "u1",
        sql,
        now: () => new Date("2026-12-30T10:00:00.000Z"),
      });

      const initial = await store.getState();
      expect(initial.relationship.stage).toBe("stranger");

      const updated = {
        ...newCompanionState(new Date("2026-12-30T10:05:00.000Z")),
        summary: "They talked about coffee.",
        insideJokes: ["burnt maggi"],
      };
      await store.saveState(updated);

      const loaded = await store.getState();
      expect(loaded.summary).toBe("They talked about coffee.");
      expect(loaded.insideJokes).toEqual(["burnt maggi"]);

      const turns: ChatTurn[] = [
        { id: "m1", sessionId: "s1", role: "user", text: "hey", at: "2026-12-30T10:00:00.000Z" },
        { id: "m2", sessionId: "s1", role: "her", text: "heyy", at: "2026-12-30T10:00:05.000Z" },
      ];
      await store.addTurns(turns);
      await store.addTurns([turns[0]!]);

      const recent = await store.recentTurns(10);
      expect(recent).toHaveLength(2);
      expect(recent.map((t) => t.id)).toEqual(["m1", "m2"]);
    } finally {
      close();
    }
  });

  it("replaces single-value facts, deduplicates multi-value facts, and updates/deletes facts", async () => {
    const { sql, close } = makeMemorySql();
    try {
      const store = createSafeStorage({ userId: "u1", sql });

      await store.saveFacts([
        { key: "city", value: "Pune", confidence: 0.9 },
        { key: "likes", value: "rain", confidence: 0.9 },
      ]);
      await store.saveFacts([
        { key: "city", value: "Mumbai", confidence: 0.9 },
        { key: "likes", value: "Rain", confidence: 0.9 },
        { key: "likes", value: "chai", confidence: 0.9 },
      ]);

      const facts = await store.listFacts();
      expect(facts.filter((f) => f.key === "city").map((f) => f.value)).toEqual(["Mumbai"]);
      expect(facts.filter((f) => f.key === "likes").map((f) => f.value)).toEqual(["rain", "chai"]);

      const rainFact = facts.find((f) => f.value === "rain")!;
      const edited = await store.updateFact(rainFact.id, "monsoon rain");
      expect(edited?.value).toBe("monsoon rain");
      expect(edited?.confidence).toBe(1);

      await store.deleteFact(rainFact.id);
      expect((await store.listFacts()).some((f) => f.id === rainFact.id)).toBe(false);
    } finally {
      close();
    }
  });

  it("stores memories, delegates vector search, and wipes everything on deleteEverything", async () => {
    const { sql, close } = makeMemorySql();
    const deletedAll: boolean[] = [];
    const vectors: VectorIndex = {
      async upsert() {},
      async search() {
        const list = await store.listMemories();
        return list[0] ? [{ id: list[0].id, similarity: 0.92 }] : [];
      },
      async delete() {},
      async deleteAll() {
        deletedAll.push(true);
      },
    };
    const store = createSafeStorage({ userId: "u1", sql, vectors });

    try {
      await store.addMemories([{ text: "User got an internship.", importance: 9 }]);
      const matches = await store.searchMemories("internship", 4);
      expect(matches).toHaveLength(1);
      expect(matches[0]?.similarity).toBe(0.92);

      await store.deleteEverything();
      expect(await store.listMemories()).toHaveLength(0);
      expect(await store.listFacts()).toHaveLength(0);
      expect(await store.recentTurns(10)).toHaveLength(0);
      expect(deletedAll).toEqual([true]);
    } finally {
      close();
    }
  });
});
