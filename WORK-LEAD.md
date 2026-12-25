# WORK-LEAD.md — Lead (LLM side)

You own everything LLM: models, local node, prompts, router, memory / personality / emotion logic, private mode. Final say on the contract (`packages/shared/`) and the safety categories.
Partner's list: `WORK-PARTNER.md`. Design: `DESIGN.md`. Agent rules: `AGENTS.md`.

Each task = one GitHub issue → one branch → one PR, reviewed by your partner.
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
| Local model runtime | Ollama on your PC (RTX 2050 4 GB, flash attention, `q8_0` KV cache, 8k context) |
| Private-mode chat model | A local 4B model at Q4 (decided in L-02) |
| Local embeddings | `nomic-embed-text` (Ollama) |
| Local memory store | SQLite on your PC (private mode only) |
| Exposing the PC | Cloudflare Tunnel (`cloudflared`) + Workers VPC. Free while in beta, needs no domain |
| Cloud model routing | `router.ts` and `cloud.ts`, called directly |
| Safe-mode chat, summary, reflection, analysis | Gemma 4 26B on Cloudflare Workers AI |
| Optional extra for analysis | Groq API (free tier), if the daily limit gets tight |
| Safety classifier | Llama Guard on Workers AI (custom categories) |
| Prompt output validation | JSON schemas + a validator (e.g. Zod) |

---

## Foundation (both — nothing else starts until these are done)

- [ ] **F-01 Repo setup** — public repo, AGPL-3.0, `.gitignore` (`.dev.vars`, `local-node/private/`, `*.gguf`, `.wrangler/`, `node_modules/`), npm workspaces, `AGENTS.md`, `DESIGN.md`, work files.
  Done when: repo is public, both have access, both commit with noreply emails.
- [ ] **F-02 Contract** — `packages/shared/types.ts` + `api.md`: `Fact`, `FactKey`, `Memory`, `Mood`, `Traits`, `Relationship`, `ChatTurn`, `ModelRequest`, `ModelResponse`, `AnalysisResult`, all endpoints. **You lead this one.**
  Done when: both approve; it compiles.
- [ ] **F-03 Character** — written by hand, not by an agent. Name, age (21+), backstory, values, likes/dislikes, how she texts, boundaries. Voice bible: 20 example messages. Real version in `local-node/private/`, `CHARACTER.sample.md` committed.
  Done when: 3 friends read her 20 lines and say it sounds like one person.

---

## Models and local node

- [x] **L-01 Ollama setup** — flash attention on, `q8_0` KV cache, 8k context. Document in `local-node/README.md`.
  Done when: `ollama ps` shows 100% GPU with 8k context.
- [x] **L-02 Model bake-off** — compare two local 4B candidates: tokens/sec, stays in character, remembers a callback, natural emotion. Same persona, same 30-message script.
  Done when: one model picked, results in `local-node/MODELS.md`.
- [x] **L-03 Modelfile** — temperature, top_p, context, stop tokens for the chosen model.
  Needs: L-02.
- [x] **L-04 PC link** — Cloudflare Tunnel from your PC plus a Workers VPC service, so only our own Workers can call it. No public address.
  Done when: Worker reaches Ollama; the PC has no public hostname; link off → "offline".
- [x] **L-05 Local embeddings** — `nomic-embed` in Ollama for private mode.

## Prompts

- [x] **L-06 Prompt builder** (`prompt.ts`) — order: core persona → state → facts (labelled as user data) → summary → memories → voice examples → last 10 turns → mood reminder. Budget ~3.7k tokens, trims lowest-priority parts first.
  Needs: F-02, F-03.
- [x] **L-07 Analysis prompt + schema** — JSON: user emotion + intensity, her mood delta, new facts, importance (1–10) per moment.
  Done when: valid JSON on 50 sample turns from both the safe-mode model and the local model.
- [x] **L-08 Summary prompt** — condenses the oldest turns into the rolling summary.
- [x] **L-09 Reflection + diary prompts** — session → trait deltas, new opinions, inside jokes, one diary line.

## Her mind

- [x] **L-10 Memory logic** (`memory.ts`) — fact allow-list, reject instruction-like facts, confidence + newer-wins, importance ≥ 6 to save, rank by similarity × importance × recency.
  Needs: F-02. Uses partner's `storage.ts` (P-05) and `vectors.ts` (P-06).
- [x] **L-11 Personality** (`personality.ts`) — traits, ±0.03 clamp per session, core bounds, stages with thresholds + minimum days.
- [x] **L-12 Emotion** (`emotion.ts`) — valence/arousal → named mood, update from analysis, decay to baseline.

## Routing and modes

- [x] **L-13 Router** (`router.ts`) — `generate(req)`: safe → Workers AI (Groq optional for analysis), private → local node; fallbacks; mode fixed per session; private never touches a cloud API.
  Needs: F-02. Both review.
- [ ] **L-14 Private mode end to end** — every job (chat, analysis, summary, reflection, embeddings, memory store) local; owner-only allow-list; PC offline → she's "busy", no cloud fallback.
  Done so far: every job and the local store (`local-node/store.ts`) work on the PC. Left: the allow-list (P-08) and a test through the deployed Worker.
  Needs: L-04, L-05, L-13, P-05, P-07, P-08.
  Done when: Workers AI usage shows zero private-mode text after a test session.
- [ ] **L-15 Guard categories** — Llama Guard custom list: minors, real named people, non-consent, self-harm. Crisis reply wording.
  Done when: block and pass cases hand-tested. Partner wires it into `safety.ts` (P-09).

## Lead duties (ongoing)

- [ ] Review every PR touching `packages/shared/`, `router.ts`, `safety.ts`.
- [ ] Keep `AGENTS.md` and `DESIGN.md` current when a decision changes.

---

## Where your work meets your partner's

| You provide | Partner uses it in |
|---|---|
| `router.generate(req: ModelRequest)` | `companion.ts` |
| `memory.decide(...)` / `memory.recall(...)` | `companion.ts`, via `storage.ts` / `vectors.ts` |
| Guard categories + crisis reply text (L-15) | `safety.ts` (P-09) |
| JSON schemas in `prompts/` (L-07–L-09) | mock model (P-03) returns the same shapes |

---

## Shared

- [ ] **S-01 30 test conversations** — **you write what she should do**; partner makes them run. Cover: memory callback, mood shift, stage progress, fact injection attempt, off-topic/homework request, minor signals, crisis, "are you human?", 20-turn character consistency.
- [ ] **S-02 Private beta** — 10 friends for a week. Track quota use, bugs, and where she felt fake.
- [ ] **S-03 Cross-review** — every PR reviewed by the other person.

## Later (not started until the beta works)

- [ ] Tavily web search
- [ ] Kokoro voice with mood
- [ ] Hinglish persona + test chats
- [ ] Live2D avatar following her mood
