# WORK-PARTNER.md — Partner (app side)

You own the app: gateway, Durable Object storage, D1, Vectorize plumbing, safety plumbing, web UI, GitHub, CI and the test harness.
Lead's list: `WORK-LEAD.md`. Design: `DESIGN.md`. Agent rules: `AGENTS.md`.

Each task = one GitHub issue → one branch → one PR, reviewed by the lead.
Order = build order. A task's **Needs** must be merged first. IDs: `F-` foundation, `L-` lead, `P-` partner, `S-` shared.

---

## Tech

### Both of you
| What | Tech |
|---|---|
| AI coding agents | OpenCode, Google Antigravity (both read `AGENTS.md`) |
| Code hosting | GitHub (public repo, Issues, Projects board, `gh` CLI) |
| Language | TypeScript (strict), Node 20+, npm workspaces |
| Quality | ESLint, Prettier, Vitest |
| Cloud | Cloudflare free plan, Wrangler CLI |

### Your lane
| What | Tech |
|---|---|
| API / routing | Cloudflare Workers (gateway Worker) |
| Per-user state | Durable Objects with SQLite storage, `alarm()` |
| Global database | Cloudflare D1 |
| Memory search | Cloudflare Vectorize (one namespace per user) |
| Safe-mode embeddings | Workers AI `embeddinggemma-2` (768-d). Create the Vectorize index with 768 dimensions and the cosine metric |
| Bot protection | Cloudflare Turnstile |
| Front end hosting | Cloudflare Pages |
| Front end build | Vite + TypeScript (keep the framework light; pick it in F-01) |
| Login | Email magic link or Google sign-in (open decision) |
| Tests | Vitest + `@cloudflare/vitest-pool-workers`, mock model |
| CI / deploy | GitHub Actions, `cloudflare/wrangler-action` |
| Repo security | Branch protection, CODEOWNERS, secret scanning + push protection |

---

## Foundation (both — nothing else starts until these are done)

- [ ] **F-01 Repo setup** — public repo, AGPL-3.0, `.gitignore` (`.dev.vars`, `local-node/private/`, `*.gguf`, `.wrangler/`, `node_modules/`), npm workspaces, `AGENTS.md`, `DESIGN.md`, work files.
  Done when: repo is public, both have access, both commit with noreply emails.
- [ ] **F-02 Contract** — `packages/shared/types.ts` + `api.md`: `Fact`, `FactKey`, `Memory`, `Mood`, `Traits`, `Relationship`, `ChatTurn`, `ModelRequest`, `ModelResponse`, `AnalysisResult`, all endpoints. Lead leads; you review and add the storage/endpoint shapes.
  Done when: both approve; it compiles.
- [ ] **F-03 Character** — written by hand, not by an agent. Name, age (21+), backstory, values, likes/dislikes, how she texts, boundaries. Voice bible: 20 example messages. Real version in `local-node/private/`, `CHARACTER.sample.md` committed.
  Done when: 3 friends read her 20 lines and say it sounds like one person.

---

## Repo and CI

- [ ] **P-01 GitHub setup** — protect `main` (PR + 1 approval + CI green, no direct pushes), CODEOWNERS (`packages/shared/`, `router.ts`, `safety.ts` → both), push protection + secret scanning on, outside-contributor workflow approval, issue template, labels (`lane:lead`, `lane:partner`, `phase-*`, `safety`, `contract-change`, `decision`), project board.
- [ ] **P-02 CI** (`ci.yml`) — typecheck, lint, unit tests, scripted conversations against the mock model. No `pull_request_target`.
- [ ] **P-03 Mock model** (`tests/mock-model.ts`) — returns the same shapes as the lead's schemas (L-07, L-08, L-09); scriptable replies.
  Needs: F-02.
- [ ] **P-04 Staging deploy** (`deploy-staging.yml`) — push to `main` → `wrangler-action` → staging. Only the Cloudflare token + account ID in GitHub secrets.

## Backend plumbing

- [ ] **P-05 Durable Object + storage** (`companion.ts`, `storage.ts`) — one DO per user; SQLite tables for state, mood, turns, summary, facts; `alarm()` scheduled 30 min after the last message. This store is for safe mode only. Private sessions use `createPrivateStore` (`private-store.ts`, already built); setup is in `local-node/README.md`.
  Needs: F-02.
- [ ] **P-06 Vectorize helpers** (`vectors.ts`) — insert / query / delete, always scoped to the user's namespace.
- [ ] **P-07 Gateway** (`workers/gateway/`) — auth, Turnstile, per-user daily cap (40), session mode, forward to DO, streaming.
- [ ] **P-08 D1 migrations** — users, 18+ confirmation, owner allow-list, invites, audit log.
- [ ] **P-09 Safety plumbing** (`safety.ts`) — Llama Guard on input and output (sentence by sentence while streaming), crisis detection → reply from L-15, minor signals → lock account to safe mode + audit log.
  Needs: L-15 for categories. Lead reviews.
- [ ] **P-10 Data deletion** — wipe the DO, D1 rows and the user's vectors on request.

## Front end

- [ ] **P-11 Chat UI** — streaming replies, typing indicator, mobile-friendly.
- [ ] **P-12 Login + signup** — 18+ confirmation, privacy notice: normal chats are processed by Cloudflare, which does not train on them (`DESIGN.md` 8 and 9).
- [ ] **P-13 "What she remembers" page** — view, edit, delete facts.
- [ ] **P-14 Settings** — delete-all-my-data button, notification opt-in.

## Test harness

- [ ] **P-15 Conversation runner + scorer** — runs `tests/conversations/*.yaml` against the mock model in CI, and against real models on demand (manual, never in CI). The format is in `tests/conversations/README.md`.

---

## Where your work meets the lead's

| Lead provides | You use it in |
|---|---|
| `router.generate(req: ModelRequest)` | `companion.ts` |
| `memory.decide(...)` / `memory.recall(...)` | `companion.ts`; they call your `storage.ts` / `vectors.ts` |
| Guard categories + crisis reply text (L-15) | `safety.ts` (P-09) |
| JSON schemas in `prompts/` (L-07–L-09) | mock model (P-03) returns the same shapes |

---

## Shared

- [ ] **S-01 30 test conversations** — lead writes what she should do; **you make them run** (P-15). Cover: memory callback, mood shift, stage progress, fact injection attempt, off-topic/homework request, minor signals, crisis, "are you human?", 20-turn character consistency.
- [ ] **S-02 Private beta** — 10 friends for a week. Track quota use, bugs, and where she felt fake.
- [ ] **S-03 Cross-review** — every PR reviewed by the other person.

## Later (not started until the beta works)

- [ ] Tavily web search
- [ ] Kokoro voice with mood
- [ ] Hinglish persona + test chats
- [ ] Live2D avatar following her mood
