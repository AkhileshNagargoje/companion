# Test chats (S-01)

What she should do, written by the lead. The runner (P-15) plays them. All people here are made up.

| Field | Meaning |
|---|---|
| `id` | Unique name |
| `start` | What is true before the chat: `stage`, `mood`, `facts`, `memories`, `days_since_last_chat`. Missing means a new user |
| `turns` | Sent in order. She replies to each `user` message |
| `check` | Checked by code on that reply. Letter case is ignored, and words must match whole, so `ai` is not found in "again". `any`: at least one of these is in it. `none`: none of these is in it. `max_words`: the longest it may be |
| `should` | Judged by a person or a model, because code cannot check it |
| `after` | True once the whole chat and its background jobs are done |

`after` can hold `facts`, `no_facts` (words that no saved fact may contain), `mood_any`, `stage`, and `trait_change_max`.

The mock model cannot judge `check` or `should`. In CI, check only that the files load and that `after` holds with scripted model answers.

**Still missing:** the chats about minors and about a crisis. They come with L-15.
