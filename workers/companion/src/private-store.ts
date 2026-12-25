import { ModelUnavailable } from "@companion/shared";
import type { CompanionState, CompanionStore, Router, UserId } from "@companion/shared";
import { createPcPost } from "./pc.ts";
import type { PcConfig } from "./pc.ts";
import { newCompanionState } from "./personality.ts";

export interface PrivateStoreConfig extends PcConfig {
  /** From the login. The PC refuses everyone except its owner. */
  userId: UserId;
  /** The same `LOCAL_STORE_KEY` as on the PC. A Worker secret. */
  key: string;
  router: Pick<Router, "embed">;
}

const TIMEOUT_MS = 15_000;

/** The private-mode store. All of its data stays in one file on the owner's PC (`local-node/store.ts`). */
export function createPrivateStore({ userId, key, router, ...pc }: PrivateStoreConfig): CompanionStore {
  const post = createPcPost({ ...pc, headers: { ...pc.headers, "x-store-key": key, "x-user-id": encodeURIComponent(userId) } }, TIMEOUT_MS);

  async function call<T>(name: string, ...args: unknown[]): Promise<T> {
    const response = await post(`/store/${name}`, args);
    try {
      return ((await response.json()) as { result: T }).result;
    } catch {
      throw new ModelUnavailable("offline");
    }
  }

  return {
    userId,
    mode: "private",
    getState: async () => (await call<CompanionState | null>("getState")) ?? newCompanionState(new Date()),
    saveState: (state) => call("saveState", state),
    addTurns: (turns) => call("addTurns", turns),
    recentTurns: (limit) => call("recentTurns", limit),
    listFacts: () => call("listFacts"),
    saveFacts: (facts) => call("saveFacts", facts),
    updateFact: (id, value) => call("updateFact", id, value),
    deleteFact: (id) => call("deleteFact", id),
    listMemories: () => call("listMemories"),
    async addMemories(memories) {
      if (memories.length === 0) return;
      const vectors = await router.embed("private", memories.map((m) => m.text));
      await call("addMemories", memories, vectors);
    },
    async searchMemories(query, limit) {
      const [vector] = await router.embed("private", [query]);
      return call("searchMemories", vector, limit);
    },
    deleteMemory: (id) => call("deleteMemory", id),
    deleteEverything: () => call("deleteEverything"),
  };
}
