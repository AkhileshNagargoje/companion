import type { Router, UserId } from "@companion/shared";

/** Minimal subset of Cloudflare Vectorize binding used for safe-mode episodic memories. */
export interface VectorizeBinding {
  upsert(vectors: Array<{ id: string; values: number[]; namespace?: string }>): Promise<unknown>;
  query(vector: number[], options: { topK: number; namespace?: string }): Promise<{
    matches: Array<{ id: string; score: number }>;
  }>;
  deleteByIds(ids: string[]): Promise<unknown>;
}

export interface VectorStoreConfig {
  index: VectorizeBinding;
  router: Pick<Router, "embed">;
  userId: UserId;
}

export interface VectorMemoryItem {
  id: string;
  text: string;
}

export interface VectorMatchHit {
  id: string;
  similarity: number;
}

export interface VectorHelpers {
  readonly userId: UserId;
  upsert(items: VectorMemoryItem[]): Promise<void>;
  search(query: string, limit: number): Promise<VectorMatchHit[]>;
  delete(id: string): Promise<void>;
  deleteMany(ids: string[]): Promise<void>;
}

const DELETE_BATCH_SIZE = 100;

/**
 * Per-user Vectorize helpers for safe mode (`embeddinggemma-2`, 768-d, cosine).
 * Every insert and query is strictly scoped to `userId` as its Vectorize namespace.
 */
export function createVectorHelpers({ index, router, userId }: VectorStoreConfig): VectorHelpers {
  const namespace = userId.trim();
  if (!namespace) {
    throw new Error("Vectorize helpers require a non-empty userId namespace");
  }

  return {
    userId: namespace,

    async upsert(items) {
      if (items.length === 0) return;
      const vectors = await router.embed(
        "safe",
        items.map((item) => item.text),
      );
      if (vectors.length !== items.length) {
        throw new Error("embedding count mismatch");
      }
      await index.upsert(
        items.map((item, i) => ({
          id: item.id,
          values: vectors[i]!,
          namespace,
        })),
      );
    },

    async search(query, limit) {
      if (limit <= 0 || !query.trim()) return [];
      const [vector] = await router.embed("safe", [query]);
      if (!vector) return [];
      const res = await index.query(vector, { topK: limit, namespace });
      return res.matches.map((m) => ({ id: m.id, similarity: m.score }));
    },

    async delete(id) {
      if (!id) return;
      await index.deleteByIds([id]);
    },

    async deleteMany(ids) {
      for (let i = 0; i < ids.length; i += DELETE_BATCH_SIZE) {
        const batch = ids.slice(i, i + DELETE_BATCH_SIZE).filter(Boolean);
        if (batch.length > 0) {
          await index.deleteByIds(batch);
        }
      }
    },
  };
}
