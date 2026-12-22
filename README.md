# Companion

An AI companion with memory, moods and a personality that evolves separately with each person who talks to her.

**Status:** planning. No app code yet.

## How it works
- **Memory:** she keeps facts, a running summary and important past moments, and recalls the relevant ones for each reply.
- **Personality:** a fixed core, plus traits that shift slowly as she gets to know someone.
- **Emotion:** she notices the user's mood and has a mood of her own.
- **Care, not hooks:** no guilt-tripping, and users can see, edit and delete what she remembers.

She is an AI and says so when asked.

## Stack
TypeScript on Cloudflare (Pages, Workers, Durable Objects, D1, Vectorize), with models reached through one router. Built to run on free tiers.

## Docs
- [DESIGN.md](DESIGN.md): what we are building and how it works
- [AGENTS.md](AGENTS.md): rules for AI coding agents
- [WORK.md](WORK.md): task lists

## License
[AGPL-3.0](LICENSE)
