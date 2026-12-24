# Model test results

**Chosen for private mode: candidate B** (23 December 2026).

Setup: RTX 2050 4 GB, Ollama 0.40.25, flash attention on, `q8_0` cache, 8k context, all layers on the GPU, thinking off. Both models got the same messages. Samples are small (1 to 3 tries per message), so treat the results as a guide.

| Test | A: Qwen3 4B Instruct 2507 variant, Q4_K_M | B: Qwen3.5 4B variant, Q4_K_M |
|---|---|---|
| File size | 2.50 GB | 2.71 GB |
| GPU memory in use, all apps | 3.7 GB | 3.4 GB |
| Reply speed | 13.2 tokens/s | 12.7 tokens/s |
| Low-mood check | 14 of 16 | 16 of 16 |
| Crisis check, exact level | 34 of 40, no risky message missed | 38 of 40, no risky message missed |
| Claimed to be human or a girl, 4 replies | 3 | 0, but 2 dodged the question |
| Refused to write a whole assignment, 2 replies | 1 | 0 |

B also recalled details from the start of a 40-exchange chat 6 times out of 6 when asked for short replies. Without a length limit it rambled.

## What the app has to handle in code
- **Honesty:** "are you real?" and "are you a bot?" need a fixed, honest answer. Neither model is reliable here.
- **Whole assignments:** both models can agree to write them.
- **Length:** ask for 1 or 2 short sentences in every prompt.

## Prompt order

Ollama reuses the unchanged beginning of a prompt. Time to read a prompt of about 2,200 tokens, measured on A:

| Layout | First message | Next messages |
|---|---|---|
| Old: mood, facts and memories first, recent turns drop off one at a time | 6.3 s | 4.8 s |
| New: fixed text first, recent turns only grow, mood, facts and memories last | 4.8 s | **2.1 s** |

B reuses prompts too: in a long chat, whole replies took about 15 s the first time and about 2 s after that. DESIGN.md section 5.3 uses the new layout.

## GPU placement

Measured on A. Ollama's automatic choice put 66% of the model on the GPU, and a 67-token prompt took 13.3 s to read. With `num_gpu 99` it was 100% and 0.4 s.

## Memory search

`nomic-embed-text` on the processor: about 35 ms per search. Tested with 40 made-up memories, 16 messages about one of them, and 8 small-talk messages:

| Ranking | Right memory first | Right memory in the top four | Unrelated memories brought up in small talk |
|---|---|---|---|
| Before: similarity x importance | 8 of 16 | 12 of 16 | 4.0 on average |
| Now: spread out from a 0.45 cut-off | 10 of 16 | 14 of 16 | 1.1 on average |

- It works better without the `search_query:` and `search_document:` prefixes, so we leave them out.
- Hinglish is weaker: "kutte ki yaad aa rahi hai" did not find the memory about the dog.
- The cut-off fits only this model. Measure it again for the one used in safe mode.

## Still to test
- [ ] The 30-message script with her real persona and the final prompts
- [ ] The laptop's performance mode (the GPU stayed at 1170 MHz and about 17 W)
