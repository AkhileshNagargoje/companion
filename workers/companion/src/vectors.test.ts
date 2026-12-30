import { describe, expect, it } from "vitest";
import { createVectorHelpers } from "./vectors.ts";
import type { VectorizeBinding } from "./vectors.ts";

function makeFakeIndex(): {
  index: VectorizeBinding;
  upserted: Array<{ id: string; values: number[]; namespace?: string }>;
  queries: Array<{ vector: number[]; topK: number; namespace?: string }>;
  deleted: string[][];
} {
  const upserted: Array<{ id: string; values: number[]; namespace?: string }> = [];
  const queries: Array<{ vector: number[]; topK: number; namespace?: string }> = [];
  const deleted: string[][] = [];

  const index: VectorizeBinding = {
    async upsert(vectors) {
      upserted.push(...vectors);
    },
    async query(vector, options) {
      queries.push({ vector, ...options });
      const hits = upserted
        .filter((v) => v.namespace === options.namespace)
        .slice(0, options.topK)
        .map((v) => ({ id: v.id, score: 0.91 }));
      return { matches: hits };
    },
    async deleteByIds(ids) {
      deleted.push([...ids]);
    },
  };

  return { index, upserted, queries, deleted };
}

describe("createVectorHelpers", () => {
  const router = {
    async embed(_mode: "safe" | "private", texts: string[]) {
      return texts.map((_, i) => [0.5 + i * 0.1, 0.5]);
    },
  };

  it("rejects empty userId so queries can never cross users", () => {
    const { index } = makeFakeIndex();
    expect(() => createVectorHelpers({ index, router, userId: "   " })).toThrow();
  });

  it("scopes upserts and queries strictly to the user's namespace", async () => {
    const { index, upserted, queries } = makeFakeIndex();
    const u1 = createVectorHelpers({ index, router, userId: "user-1" });
    const u2 = createVectorHelpers({ index, router, userId: "user-2" });

    await u1.upsert([{ id: "m1", text: "User loves monsoon rain" }]);
    await u2.upsert([{ id: "m2", text: "User hates Mondays" }]);

    expect(upserted.map((v) => ({ id: v.id, ns: v.namespace }))).toEqual([
      { id: "m1", ns: "user-1" },
      { id: "m2", ns: "user-2" },
    ]);

    const u1Hits = await u1.search("rain", 4);
    expect(u1Hits).toEqual([{ id: "m1", similarity: 0.91 }]);
    expect(queries[0]?.namespace).toBe("user-1");
    expect(queries[0]?.topK).toBe(4);
  });

  it("deletes single and batched vector IDs", async () => {
    const { index, deleted } = makeFakeIndex();
    const helpers = createVectorHelpers({ index, router, userId: "user-1" });

    await helpers.delete("m1");
    await helpers.deleteMany(["m2", "m3"]);

    expect(deleted).toEqual([["m1"], ["m2", "m3"]]);
  });
});
