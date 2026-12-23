# API

All types are in [`types.ts`](types.ts). The gateway Worker serves everything under `/api`.

## Rules
- JSON in and out, except `POST /api/chat`, which streams.
- Every endpoint needs a signed-in user. The user id comes from the login, never from the request.
- Failures return `ApiError` with the matching status: 400, 401, 403, 404, 429 or 500.
- `mode=private` returns 403 for everyone except the owner.
- Login endpoints are added once the login method is chosen.

## Endpoints

| Method and path | Request | Response | Notes |
|---|---|---|---|
| `GET /api/me` | | `Me` | |
| `POST /api/me/confirm-adult` | | `Me` | Required before the first session |
| `POST /api/sessions` | `StartSessionRequest` | `Session` | Fixes the mode for the whole session |
| `POST /api/chat` | `ChatRequest` | stream of `ChatEvent` | See below |
| `GET /api/messages?mode=&before=&limit=` | | `MessagesPage` | `limit` up to 50; `before` is a turn id |
| `GET /api/memory?mode=` | | `MemoryPage` | The "What she remembers" page |
| `PATCH /api/memory/facts/:id?mode=` | `UpdateFactRequest` | `Fact` | Same fact rules as chat; 400 if rejected |
| `DELETE /api/memory/facts/:id?mode=` | | 204 | |
| `DELETE /api/memory/moments/:id?mode=` | | 204 | Also removes its vector |
| `GET /api/settings` | | `Settings` | |
| `PATCH /api/settings` | `Partial<Settings>` | `Settings` | |
| `DELETE /api/account` | | 204 | Deletes both modes' data, vectors and D1 rows |

## `POST /api/chat`

Replies with `text/event-stream`. Each event is one line, `data: <ChatEvent as JSON>`, then a blank line.

```
data: {"type":"text","text":"Hey, "}

data: {"type":"text","text":"how did the exam go?"}

data: {"type":"done","turn":{...},"mood":"worried","messagesLeftToday":31}
```

- `text` events are joined in order to form her reply.
- `stopped` replaces everything shown so far with its own `text`. The page shows it as a normal message from her.
- Bad input, no login and no permission are plain `ApiError` responses, sent before the stream starts. The daily limit is a `stopped` event, so she can say goodnight in her own voice.
- Text over `LIMITS.messageChars` is a 400.
- The daily limit resets at midnight India time.
- A crisis reply is always sent, even when the daily limit is used up.

## Order of work for one message (`companion.ts`)

1. Check the input with `router.classify`. Self-harm: send the crisis reply and stop.
2. Check the daily limit.
3. Read the state, facts and recent turns from the session's store; get memories with `memory.recall`.
4. Build the prompt, then stream `router.generate`, checking each sentence before it is sent.
5. Save both turns, then run any background job that is due.
