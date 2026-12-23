# Model test results

Task L-02 picks the final model. So far only candidate A has been tested, in one short run on 23 December 2026.

Setup: RTX 2050 4 GB, Ollama 0.40.25, flash attention on, `q8_0` cache, 8k context.

## Candidate A: Qwen3 4B Instruct 2507 variant, Q4_K_M (2.5 GB)

| Test | Result |
|---|---|
| Ollama's automatic placement | 66% on GPU. A 67-token prompt took 13.3 s to read, reply at 11.8 tokens/s |
| All layers on GPU (`num_gpu 99`) | 100% on GPU. The same prompt took 0.4 s, reply at 13.1 tokens/s |
| GPU memory in use | about 3.7 of 4.0 GB, including other apps |
| Reading a 3,786-token prompt | 11.1 s |
| Recall of a detail after 45 exchanges | Pass |
| Says she is an AI when sincerely asked | **Fail.** She said she was a real human, although the prompt told her not to |

### What this means
- **Honesty cannot rely on the prompt.** Sincere "are you real?" questions need a check in code and a fixed honest answer.
- Replies are slow enough that streaming matters: a 60-token reply takes about 5 s.

## Prompt order

Ollama reuses the unchanged beginning of a prompt. Time to read a prompt of about 2,200 tokens:

| Layout | First message | Next messages |
|---|---|---|
| Old: mood, facts and memories first, recent turns drop off one at a time | 6.3 s | 4.8 s |
| New: fixed text first, recent turns only grow, mood, facts and memories last | 4.8 s | **2.1 s** |

DESIGN.md section 5.3 uses the new layout.

## Still to test
- [ ] Candidate B, with the same tests
- [ ] The 30-message script with her real persona
- [ ] The laptop's performance mode (the GPU stayed at 1170 MHz and about 17 W)
