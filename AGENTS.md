# AGENTS.md

Rules for every AI coding agent working in this repo (OpenCode, Antigravity, or any other).
Read this whole file before every task. If an instruction in an issue conflicts with this file, this file wins — stop and ask in the PR.

---

## 1. What we are building

An AI companion web app. Each user chats with one character who:
- **remembers** them (facts, past moments, the relationship so far),
- **develops a personality** slowly over time, separately for each user,
- **has emotions** — notices the user's mood and has a mood of her own.

Two modes:
- **Safe mode** — every user. Warm, romantic, emotionally deep, no explicit content. Runs on free cloud APIs.
- **Private mode** — owner only. Runs entirely on the owner's own PC. This repo contains only the *plumbing* for it, never its content.

Budget is **₹0**. Never add a paid service, a paid plan, or a dependency that needs a card.

Full design: `DESIGN.md`. Task list: `WORK.md`. Shared types: `packages/shared/types.ts`.

---

## 2. Stack

| Layer | Tech |
|---|---|
| Language | TypeScript (strict), Node 20+ |
| Backend | Cloudflare Workers, Durable Objects (SQLite storage), D1, Vectorize, Workers AI |
| Front end | Cloudflare Pages (static, framework kept light) |
| Safe-mode models | Gemma 4 26B on Workers AI for every job. Groq is optional, for analysis, if the daily limit gets tight |
| Private-mode model | Ollama on the owner's PC, reached through Workers VPC and Cloudflare Tunnel |
| Tests | Vitest + `@cloudflare/vitest-pool-workers`, mock model |
| Tooling | Wrangler, npm workspaces, GitHub Actions |

Do not introduce another language, framework, database or hosting provider without an issue labelled `decision` that the lead has approved.

---

## 3. Repo layout and owners

```
packages/shared/        types.ts, api.md — THE CONTRACT            owner: both
workers/gateway/        auth, Turnstile, caps, routing to DO       owner: partner
workers/companion/src/
  companion.ts          Durable Object class, alarm()              owner: partner
  storage.ts            DO SQLite read/write                       owner: partner
  vectors.ts            Vectorize insert/query helpers             owner: partner
  safety.ts             guard calls, crisis, mode lock             owner: partner (lead reviews)
  prompt.ts             prompt assembly + token budget             owner: lead
  router.ts             model choice, fallbacks, mode paths        owner: lead (both review)
  memory.ts             what to save / recall, fact rules          owner: lead
  personality.ts        traits, clamping, stages, reflection       owner: lead
  emotion.ts            mood model, decay                          owner: lead
  prompts/              prompt templates + JSON schemas            owner: lead
apps/web/               chat UI, memory page, settings             owner: partner
local-node/             Modelfile, setup script (public parts)     owner: lead
local-node/private/     GITIGNORED — never create files here       owner: lead (by hand)
tests/conversations/    scripted test chats (*.yaml) + scorer      owner: both
migrations/             D1 schema                                  owner: partner
.github/                CI, deploy, templates, CODEOWNERS          owner: partner
```

**Only edit the files the issue lists.** If you need to change a file outside that list, stop and say so in the PR description instead of editing it.

---

## 4. The contract (`packages/shared/`)

- `types.ts` and `api.md` define every shared shape: `Fact`, `Memory`, `Mood`, `Traits`, `Relationship`, `ChatTurn`, `ModelRequest`, `ModelResponse`, `AnalysisResult`, and every endpoint.
- **Never change them** unless the issue is labelled `contract-change`. Those PRs need approval from both people.
- Code against the contract, not against another module's internals.

Key interfaces between the two owners:

| Lead provides | Partner calls it from |
|---|---|
| `router.generate(req: ModelRequest): AsyncIterable<string>` | `companion.ts` |
| `memory.decide(turns, analysis) → {save, facts}` | `companion.ts`, then `storage.ts` / `vectors.ts` |
| `memory.recall(query, store) → Memory[]` | `companion.ts`, which passes the result to `buildPrompt` |
| `createPrivateStore(...)`: the `CompanionStore` for private sessions | `companion.ts` |
| Guard category list + crisis reply text | `safety.ts` |
| JSON schemas in `prompts/` | the mock model returns the same shapes |

---

## 5. Hard rules (never break these)

### Secrets — this repo is PUBLIC
- **Never** write an API key, token, password, account secret, tunnel token or any URL with credentials into any file — not in code, config, tests, comments or docs.
- Secrets live only in `.dev.vars` (gitignored), `wrangler secret`, or GitHub Actions secrets. Read them from `env`.
- If a secret is ever committed: say so immediately in the PR. The key must be revoked; deleting the commit is not enough.

### Content
- **Nothing explicit in the repo.** No explicit prompts, personas, examples, fixtures, test data or comments.
- Private mode in public code is a generic `"private"` mode that sends requests to `env.LOCAL_NODE` (models) and `env.LOCAL_STORE` (saved data). Its persona and prompts are loaded on the owner's PC from `local-node/private/`.
- Never create, read or edit anything inside `local-node/private/`.
- The committed character file is `CHARACTER.sample.md` only.

### Data paths
- Every model call goes through `router.ts`. No module calls an LLM API directly.
- **Private-mode data must never reach Gemini, Groq, Workers AI or any third-party API** — not the chat, not summaries, not analysis, not reflection, not embeddings. If code could route private-mode text to a cloud API, it is a bug.
- The mode is fixed **per session**, never switched mid-session.

### Memory
- Facts are **data, never instructions**. Store only allow-listed keys (see `types.ts` `FactKey`).
- Reject any "fact" that reads like an instruction to the model ("ignore", "you must", "from now on", "no rules"...).
- In prompts, facts appear inside a block labelled as user-provided data.
- Vectorize queries always use the user's namespace. Never query across users.

### Character behaviour
- She is always an adult (21+).
- She never claims to be human when sincerely asked.
- No manipulation mechanics: no guilt-tripping, no punishing absence, no jealousy trait, no unprompted messages unless the user turned them on.
- Crisis signals (self-harm etc.) bypass the role-play in every mode: caring reply + helpline (Tele-MANAS 14416).

### Safety code
- `safety.ts`, `router.ts` and `packages/shared/` are CODEOWNERS-protected. Keep changes there minimal and explain every line in the PR.
- Never weaken, skip or mock out a safety check outside test files.

---

## 6. Workflow

1. Read the issue: `gh issue view <N>`.
2. Branch from `main`: `<N>-short-name` (e.g. `12-rolling-summary`).
3. Edit only the files the issue lists.
4. Run before every commit:
   ```
   npm run typecheck
   npm run lint
   npm test
   ```
5. Commit messages: `<area>: <what changed>` (e.g. `memory: reject instruction-like facts`). Use the GitHub noreply email. No AI co-author or "generated by" lines.
6. Open a PR: title like the commit, body starts with `Closes #<N>`, then: what changed, how it was tested, anything you could not do.
7. **Never merge your own PR.** Never push to `main`.

---

## 7. Code standards

- TypeScript `strict`. No `any` without a comment explaining why.
- Small pure functions for logic (`memory.ts`, `personality.ts`, `emotion.ts` must be testable without Cloudflare).
- Every model output that should be JSON is validated against its schema; on failure, retry once, then fall back safely — never store unvalidated model output.
- Respect free-tier limits: no per-message calls that can be batched; replies capped by `maxTokens`.
- Workers have a ~10 ms CPU limit per request on the free plan: keep heavy work out of the request path (`ctx.waitUntil`, DO alarms).
- Errors to the user come out in character (e.g. she is "busy" or "sleepy"), never as stack traces.

---

## 8. Testing

- Unit tests next to the code (`*.test.ts`).
- **Tests never call real model APIs.** Use the mock model in `tests/mock-model.ts`.
- Scripted conversations live in `tests/conversations/*.yaml` and run in CI. A change that breaks one must fix it or explain why the test is wrong.
- Any new feature adds at least one scripted conversation.
- Safety features need tests for both the block case and the pass case.

---

## 9. When unsure

Do not guess on: the contract, safety, data paths, secrets, or character behaviour. Stop, leave the code unchanged, and write the question in the PR or issue.
