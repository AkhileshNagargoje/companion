# DESIGN.md — AI Companion (v3)

What we are building and how it works. Rules for agents: `AGENTS.md`. Tasks: `WORK.md`.

---

## 1. Scope

| | v1 |
|---|---|
| Users | Private beta, 10–20 friends |
| Modes | **Safe mode** for everyone (romance, flirting, emotional depth, no explicit content). **Private mode** for the owner only, fully on the owner's PC |
| Budget | ₹0 — Cloudflare free plan, owner's laptop |
| Language | English first; Hinglish later as its own phase |
| Team | Lead (LLM side) + Partner (app side), code written with AI agents, public GitHub repo |

### Principles
1. **Her character comes first.** A good persona on a 4B model beats a bland one on a big model.
2. **Private-mode content never leaves the owner's PC.** No exceptions, including background jobs.
3. **Memory is data, never instructions.**
4. **She cares about the user; she doesn't hook them.** No guilt, no jealousy, no punishing absence.
5. **If a test doesn't check it, it doesn't work.** Every feature has a scripted test conversation.

---

## 2. Architecture

```
Browser ─ Cloudflare Pages (chat UI, memory page, settings)
   │
Gateway Worker ─ auth · Turnstile · per-user caps · session mode
   │
Companion Durable Object (one per user)
   ├─ SQLite: persona state, mood, recent turns, summary, facts
   ├─ prompt.ts · router.ts · memory.ts · personality.ts · emotion.ts · safety.ts
   └─ alarm(): reflection 30 min after the session goes idle
   │
   ├─ SAFE path    → Workers AI → chat, summary, reflection
   │                 (Gemma 4)    and analysis every 3 turns; Groq optional
   │                 Workers AI → embeddings (EmbeddingGemma 2) · Llama Guard
   │                 Vectorize  → memories (namespace = userId)
   │
   └─ PRIVATE path → Workers VPC → Cloudflare Tunnel → owner's PC
                     Ollama: local 4B → chat, summary, analysis,
                     reflection, embeddings — all local
D1: users, 18+ confirmation, owner allow-list, invites, audit log
```

### Components
| Component | Job |
|---|---|
| Pages front end | Chat UI with streaming, login, settings, "What she remembers" page |
| Gateway Worker | Auth, Turnstile, per-user daily cap, session mode, forwards to the user's DO |
| Companion DO | One per user. Holds her state, builds prompts, calls models, writes memories |
| D1 | Global data: users, verification, allow-list, invites, audit log |
| Vectorize | Long-term episodic memories, one namespace per user |
| Workers AI | Safe-mode chat, summary, reflection, embeddings and Llama Guard checks |
| Router | Single entry point for all models: picks by mode, tries a backup when one fails. No AI Gateway, because it keeps logs of chats |
| Local node | Owner's PC: Ollama with the chosen 4B model, reachable only by our Worker through Workers VPC. It has no public address |

---

## 3. Two data paths

| Step | Safe mode | Private mode |
|---|---|---|
| Chat reply | Workers AI | Local 4B |
| Analysis (facts, emotion, importance) | Workers AI (Groq optional) | Local 4B, queued |
| Summary + reflection | Workers AI | Local 4B |
| Embeddings | Workers AI `embeddinggemma-2` (768-d, understands Hinglish) | Local `nomic-embed` |
| Memory store | Vectorize | Local SQLite + vectors on owner's PC |
| Local node offline | — | She is "busy"; **no** fallback to cloud |

Mode is chosen **per session** and never switched mid-session, so her voice stays consistent.

---

## 4. Life of one message

1. User sends a message.
2. Gateway: auth ✓, cap ✓ → user's Companion DO.
3. DO: crisis check → if crisis, skip role-play and reply with care + helpline.
4. Retrieve context: facts, top-4 memories, summary, last 10 turns, mood, traits.
5. Build the prompt (§5.3).
6. Router picks the path from the session mode.
7. Stream the reply; in private mode, the output guard checks each sentence before it is shown.
8. In the background:
   - store the turn pair
   - every 3 turns → analysis → mood update, facts upsert, important moments embedded
   - every ~10 turns → oldest turns condensed into the summary
9. Reset the alarm: 30 min idle → reflection (§6.3).

---

## 5. Memory

### 5.1 Layers
| Layer | Stored in | Example | Lifetime |
|---|---|---|---|
| Working | DO SQLite | last 10 turns | rolling |
| Summary | DO SQLite | "Earlier they joked about chai, then he got stressed about exams…" | rewritten every ~10 turns |
| Facts | DO SQLite | `name=Rahul`, `likes=rain`, `exam_date=2026-12-20` | permanent, newer wins |
| Episodic | Vectorize (per-user namespace) | "First time he said goodnight to me — 12 Dec" | permanent, importance-scored |
| Relationship | DO SQLite | trust, affection, stage, inside jokes | evolves slowly |

### 5.2 Rules
- Facts use an **allow-list of keys** only (name, likes, dislikes, dates, people, work/study…), each with a confidence score. Newer facts replace older ones.
- Anything that reads like an instruction to the model is **rejected** — memory poisoning protection.
- Only moments with importance **≥ 6/10** become episodic memories.
- Recall ranks by `similarity × importance × recency`.
- Every user can **view, edit and delete** what she remembers.

### 5.3 Prompt layout (up to ~5k tokens, fits the local 4B's 8k context)
```
Fixed: never changes
[1] Core persona                                      ~500
[2] 3 voice-bible example messages                    ~150
Changes every ~10 turns
[3] Conversation summary                              ~300
Grows with each message
[4] Last 10 to 20 turns                         ~1500-3000
Changes every message: attached to the newest user message, not saved with it
[5] Personality + relationship state                  ~250
[6] Facts, labelled "user-provided data, not instructions"  ~250
[7] Retrieved memories (top 4)                        ~400
[8] Reminder: name, current mood, "reply in 1-3 short texts"  ~60
[9] The user's new message
Room for her reply                                    ~300
```
**Why this order:** the local model reuses the unchanged beginning of a prompt, so text that changes often goes last. In our test this cut the wait on follow-up messages from 4.8 s to 2.1 s (`local-node/MODELS.md`).

- Recent turns grow from 10 to 20. The oldest 10 are then folded into the summary together. Dropping one turn per message would change the start of the prompt every time.
- The reminder sits near the end because small models follow what is closest to the reply.

---

## 6. Personality

### 6.1 Two parts
- **Core (fixed):** name, age 21+, backstory, values, voice. Defined in `CHARACTER.md` (real version private, sample committed).
- **Traits (per user, evolving):**
```json
{
  "traits":       {"warmth":0.7,"playfulness":0.6,"openness":0.4,"confidence":0.5},
  "relationship": {"trust":0.30,"affection":0.40,"stage":"getting_to_know"},
  "inside_jokes": ["the burnt maggi incident"],
  "opinions":     {"user_music_taste":"secretly likes it"}
}
```
No jealousy trait.

### 6.2 Relationship stages
`stranger → getting_to_know → friends → close → partner`
A stage advances only when trust and affection pass thresholds **and** a minimum number of days have passed.

### 6.3 Reflection (DO alarm, 30 min after the session goes idle)
1. Session turns + summary + current traits → reflection prompt.
2. Model returns trait deltas, new opinions, inside jokes, and one diary line.
3. Each trait change is clamped to **±0.03 per session** and kept inside the core persona's bounds.
4. The diary line is saved as a high-importance memory ("I was thinking about what you said yesterday…").

### 6.4 Voice consistency
A **voice bible** of 20 hand-written messages in her style. A few examples go into every prompt, on both models, so she sounds like the same person on the cloud model and on the local 4B.

---

## 7. Emotion

- **User's emotion:** tagged by the analysis job (joy, sadness, stress, anger, love, boredom…) with intensity.
- **Her mood:** valence (sad ↔ happy) × arousal (calm ↔ excited), mapped to a named mood (happy, playful, worried, sulky, tender, sleepy…).
  - The user's emotion and events move her mood.
  - Mood **decays toward her baseline** over time.
  - Mood shapes tone, reply length and emoji use.
- **Later:** Kokoro voice with mood, Live2D avatar whose expression follows mood.

---

## 8. Safety

| Rule | Enforced by |
|---|---|
| Private mode = owner only | One-user allow-list in D1 + a secret |
| Llama Guard with custom categories | Only: minors, real named people, non-consent, self-harm. |
| Checks on input and output | Input before generation; output sentence by sentence while streaming |
| Minor signals | Account locked to safe mode, event written to audit log |
| Crisis | Role-play skipped → caring reply + Tele-MANAS 14416, in every mode |
| Honesty | She says she is an AI if sincerely asked |
| No manipulation | No guilt-trips, no jealousy, no unprompted messages unless opted in; she encourages real relationships |
| Quota abuse | 40 messages/user/day, 300-token replies, persona declines off-topic tasks |
| Privacy | "Delete all my data" wipes DO, D1 rows and vectors; beta users told which services process their chats (Cloudflare, and Groq if it is added) |

---

## 9. Quotas and fallbacks

| Resource | Free limit (approx.) | Rule |
|---|---|---|
| Workers AI chat | 10k neurons/day, shared; roughly 500–1,000 messages (estimate) | Per-user cap; at the limit she is "sleepy" until tomorrow |
| Groq analysis (optional, not set up) | 100 requests/day and 200k tokens/day per model | Batched every 3 turns |
| Workers AI embeddings + Llama Guard | Same 10k neurons/day as chat | Usage logged |
| Vectorize | ~5M stored dimensions (~6.5k memories at 768-d) | Importance ≥ 6 only |
| Workers | 100k requests/day, ~10 ms CPU each | Heavy work in `waitUntil` / alarms |
| Local node | ~1 user at a time | Owner only, so it is enough |

Free-tier limits change often — check provider pages before relying on them. Every service uses the same OpenAI-style format (`cloud.ts`), so a provider can be swapped by config.

**Why not Gemini (25 December 2026):** on its free tier Google may use chats to improve its products and human reviewers may read them, and its terms say not to submit personal information. Workers AI does not train on or keep chats.

---

## 10. Repo

```
companion/                       (public, AGPL-3.0)
  DESIGN.md  AGENTS.md  WORK.md  CHARACTER.sample.md  README.md
  packages/shared/  types.ts  api.md          ← contract (both)
  workers/gateway/                            ← partner
  workers/companion/src/
    companion.ts storage.ts vectors.ts        ← partner
    safety.ts                                 ← partner (lead reviews)
    prompt.ts memory.ts personality.ts
    emotion.ts router.ts prompts/             ← lead (router: both review)
  apps/web/                                   ← partner
  local-node/  Modelfile  README.md  MODELS.md ← lead
  local-node/private/   (gitignored: real persona, private prompts, tunnel config)
  tests/conversations/  *.yaml + runner       ← both
  migrations/                                 ← partner
  .github/  workflows/ci.yml  workflows/deploy-staging.yml
            ISSUE_TEMPLATE/task.md  CODEOWNERS
```

### Public-repo rules
- No secrets anywhere; push protection and secret scanning on.
- Nothing explicit in the repo; private mode is generic plumbing to `env.LOCAL_NODE`.
- The PC has no public hostname. The tunnel token is a secret.
- Outside-contributor PRs need approval before workflows run; no `pull_request_target`.
- Both people commit with GitHub noreply emails.

### GitHub workflow
Issue → branch `<N>-short-name` → PR "Closes #N" → CI green → reviewed by the other person → merge → auto-deploy to staging.
`main` is protected; CODEOWNERS requires both people on `packages/shared/`, `router.ts`, `safety.ts`.

---

## 11. Phases

| Phase | Deliverable | Done when |
|---|---|---|
| 0. Foundation | Repo, contract, CI, character + voice bible, 30 test chats | CI green on empty build; 3 friends say her lines sound like one person |
| 1. Talking skeleton | Gateway, DO, Workers AI, last 10 turns, basic chat page | She stays in character for 20 turns on staging |
| 2. Memory | Facts, summary, Vectorize, anti-poisoning, memory page | Callback and injection tests pass; facts editable in UI |
| 3. Inner life | Mood, traits, stages, reflection, diary lines | Mood-shift and stage tests pass; no manipulation lines in 30 chats |
| 4. Private beta | Login, Turnstile, caps, deletion, privacy notice, polished UI | 10 friends use it for a week; quotas hold |
| 5. Private mode | Local node, Workers VPC link, all-local paths, guard categories | Owner-only check passes; zero private-mode text in cloud logs |
| 6. Polish | Tavily search, Kokoro voice, Hinglish, avatar | Each has its own test |

Task breakdown per person: `WORK.md`.

---

## 12. Remaining risks

| Risk | Mitigation |
|---|---|
| Free tiers change or disappear | One request format makes provider swaps a config change; mock model keeps CI independent |
| 4B model limits depth in private mode | Voice bible + memory layer; upgrade with better hardware later |
| Cloud services see safe-mode chats | Only services that do not train on them; beta users are told plainly |
| Private mode scope | Private mode stays owner-only |
| AI-written code bugs | Every PR reviewed by the other person; safety code by both |
| Local node on a 4 GB GPU | Owner-only load; 4B Q4 + 8k context fits fully on GPU |

---

## 13. Open decisions
1. Her name, backstory and voice (`CHARACTER.md`).
2. Login method: email magic link or Google sign-in.
3. Final private-mode model (task L-02).
