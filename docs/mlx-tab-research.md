# Local MLX Model Research — Fast Tab Autocomplete

*Benchmarked on Apple M4 (24 GB unified memory, ~120 GB/s bandwidth) for Anvil's **Fast Inline** Tab autocomplete slot.*

**Date:** 2026-12-27 (consolidated 2026-12-28; updated 2026-12-29 with LFM3-1.7B & sub-1B rounds; updated 2026-12-30 with ColineApp/hence-mini-4b, Qwen2.5-Coder FIM, & FIM token audit)
**Stack:** `mlx 0.33.0` · `mlx-lm 0.32.2` (`0.32.3.dev31+gbd0c171d5` for `LFM3-1.7B`) · `Device(gpu, 0)` · `temperature: 0.2`
**Harnesses:** [`scripts/bench-mlx-prompts.ts`](../scripts/bench-mlx-prompts.ts), [`scripts/bench_mlx_tab.py`](../scripts/bench_mlx_tab.py), [`scripts/bench_mlx_longctx.py`](../scripts/bench_mlx_longctx.py)

---

## Executive Recommendation

1. **Primary Fast Inline model on 24 GB+ Macs (best speed, lossless precision, and balanced KV/prefill):**
   **`mlx-community/gemma-4-e2b-8bit`** (Base, lossless 8-bit, trailing-space stripped before tokenization)
   - **Short/medium essay (`~1.6k` tok, pure-append):** **`57–66 ms` warm TTFT**, **`249–284 ms` total**, `37.4–40.0 tok/s`, `5.0–5.6 GB` peak RAM.
   - **50k context (`49,918` tok):** `39.6s` cold prefill, **`0.38 GB` KV**, **`166 ms` hot TTFT / `361 ms` total**, `23.6 tok/s`, **3/3 exact needle recall**.
   - **100k context (`100,165` tok):** `112.1s` cold prefill, **`0.65 GB` KV**, **`264 ms` hot TTFT / `596 ms` total**, `13.8 tok/s`, **3/3 exact needle recall**.

2. **Ultra-light / 16 GB Mac / >128k / Apache 2.0 / prose-FIM LoRA base:**
   **`Qwen/Qwen3.5-0.8B-Base`** (Base, unquantized BF16, `1.51 GB` weights, trailing-space stripped)
   - **Short/medium essay (`~1.6k` tok):** **`49 ms` LF warm suffix TTFT / `142 ms` clause** (`96 ms` LF warm continue), **`48 ms` SF warm TTFT / `187 ms` total**, `55.1–63.3 tok/s`, `2.19 GB` peak RAM, clean zero-shot prose.
   - **50k / 100k / 150k context:** `51.1s / 167.3s / 365.5s` cold prefill, `0.86 / 1.78 / 2.34 GB` KV, **`154 / 288 / 425 ms` hot TTFT** (**`257 / 441 / 645 ms` total**), `45.9 / 29.7 / 20.4 tok/s`, **9/9 exact `'pacing instrument.'` needle recall**.
   - **Caveat:** Clamp `prefill_step_size` to `512–1024` for 100k–150k prefill (default `step=2048` spiked Metal scratch to `11.8 GB` @ 100k and `16.7 GB` @ 150k).

3. **Ready-to-ship Instruct alternative (zero Base-prompting nuance):**
   **`mlx-community/gemma-4-e2b-it-OptiQ-4bit`** (with `enable_thinking=False`) — or evaluate **`mlx-community/gemma-4-e2b-it-8bit`** for lossless 8-bit weights at nearly identical RAM/speed.
   - Produced the cleanest, most context-grounded Instruct prose across all 5 pauses (no verbatim copying, clean mid-sentence suffix bridging) at **`208 ms` warm TTFT / `471 ms` first clause** (`88 ms` on short-form), `45.7 tok/s`, and `5.01 GB` peak RAM.

4. **Keep Tab vs. Editorial cleanly separated:**
   - **Fast Inline (Tab):** Base `gemma-4-e2b-8bit` (24 GB+ primary) or `Qwen/Qwen3.5-0.8B-Base` (ultra-light / >128k / Apache 2.0 / future LoRA).
   - **Editorial (`⌘K`, Next-Edit, Right Chat):** Keep on an Instruct model or hosted provider — never force a raw Base model to follow structured diff/tool instructions. For a **local Next-Edit (`SEARCH/REPLACE`)** slot, **`ColineApp/hence-mini-4b`** (`mlx/hence-mini-4b-mlx-4bit`, `2.37 GB`, Apache-2.0) is the strongest local 4B option tested (`730 ms` cold TTFT, spotless edit propagation, `0.462` gate confidence), while long-context live Tab still belongs on `gemma-4-e2b-8bit` or `Qwen/Qwen3.5-0.8B-Base`.

5. **Context budget for live Tab on a base M4 (24 GB):**
   - Keep Tab's pinned **Context Pack + active draft** in the **20k–50k token sweet spot** (ceiling **100k** on Gemma 4 E2B).
   - While `Qwen/Qwen3.5-0.8B-Base` and `LFM3-1.7B` proved **150k** *does* complete on base M4 (`~6.1–6.3 min` prefill, `2.0–2.3 GB` KV, `20–23 tok/s` decode — with `Qwen3.5-0.8B-Base` keeping 3/3 exact recall), 6+ minute cold prefills still belong behind disk-persisted KV caches or searchable MCP / `search_project_research` archives rather than ad-hoc live typing.

---

## Hardware & Methodology

- **Isolated processes:** Every `(model, config)` and `(model, context_size)` benchmark ran in its own Python subprocess for accurate Metal peak RAM (`mx.get_peak_memory()`) and zero cross-run cache contamination.
- **Short/medium draft suite (Rounds 1 + 2):**
  - Exported directly from Anvil's `buildTabPrompt()` and post-processed with `cleanCompletion()`.
  - **Long-form (`lf_*`):** ~1,200-word essay across 5 headings, ~350-word Context Pack, 2 Voice Profile excerpts, 3 chat turns, 2 recent edits (`2,504–2,583` tok Instruct / `1,557–1,616` tok Base). Three sequential pauses: `lf_cold`, `lf_warm_continue`, and `lf_warm_suffix` (mid-sentence cursor with non-empty suffix).
  - **Short-form (`sf_*`):** ~120-word post, Context Pack, 1 recent edit (`549–593` tok Instruct / `158–171` tok Base). Two pauses: `sf_cold` and `sf_warm`.
  - **Temperature & stops:** `0.2`; stop on `\n\n` (Instruct) or `\n` (Base).
- **Long-context suite (Round 3 — 50k / 100k / 150k):**
  - Non-repetitive dated research archive + active draft generated to land within `±1%` of `50k`, `100k`, and `150k` tokens per model tokenizer.
  - Two planted needles: an early survey stat (~10% depth: *Project Meridian, 78% unsubscribe on AI-cadence warning*) and a late writer rule (~85% depth: *"never call the tool an assistant—always call it a pacing instrument."*).
  - Measured `cold_prefill`, KV RAM (`active_mem - weights_mem`), `peak_mem_prefill_gb`, clone/trim prep time, `warm_anchored_15` (plus `warm_anchored_15_hot` after Metal long-KV attention kernel warmup), and `warm_sliding_300`.
  - Safety guard: abort prefill cleanly if active memory exceeds `19.5 GB`.

---

## Section 1 — Short/Medium Draft Benchmark (Rounds 1–7, 24 Configs)

*Rounds 4–5 (`LFM3-1.7B`, `Qwen3.5-0.8B`, `Qwen3-0.6B`) ran Base-mode configs with trailing spaces stripped prior to tokenization to match Anvil's production `buildBaseTabPrompt()` fix.*

| Config | Mode | Cache Mode | LF Cold TTFT (ms) | LF Warm TTFT (ms) | LF Warm Clause (ms) | LF Warm Total (ms) | SF Warm TTFT (ms) | SF Warm Total (ms) | Decode tok/s* | Peak RAM (GB) | Weights (GB) | Quality / Notes |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`gemma-4-e2b-base-8bit`** | `base` | `append_clone, pinned_clone` | 775 | **62** | **261** | **284** | 96 | 369 | 37.4 | 5.60 | 4.93 | Fastest clean LF; needs trailing-space strip (verified in §2) |
| **`qwen3.5-0.8b-base-bf16`** | `base` | `append_clone, pinned_clone` | 633 | 73 (`49`†) | **183** | 755 | **48** | **187** | **55.8** | 2.19 | 1.51 | Best sub-1B prose; 1-tok `\n` on `sf_cold`; 9/9 recall in §2 |
| **`gemma-4-e2b-it-OptiQ-4bit`** | `instruct` | `pinned_clone` | 1,389 | 208 | 471 | 510 | 88 | 451 | 45.7 | 5.01 | 4.28 | Best out-of-the-box Instruct prose; zero echo/slop |
| `hence-mini-4b-mlx-4bit` *(Coline full, ~1.9k)* | `coline-docs` | `pinned_clone` (`tight_append`) | 4,769 | 218 (`178`§) | 453 (`402`§) | 503 (`451`§) | 135 | 383 | 34.1 | 4.03 | 2.37 | Clean suffix bridging + EOT `248046`; 4.5× faster warm than untuned `qwen3.5-4b`; spotless Next-Edit |
| `hence-mini-4b-mlx-4bit` *(Coline ~768, ~559 tok)* | `coline-docs` | `pinned_clone` (`tight_append`) | 1,444 | 212 (`133`§) | 381 (`281`§) | 430 (`326`§) | — | — | 36.6 | 3.33 | 2.37 | Clears <300 ms clause bar with tight append; 5-signal logprob gate hides silence/off-voice |
| `lfm3-1.7b-it-8bit-raw`‡ | `base` | `append_clone, pinned_clone` | 1,538 | 139 (`50`†) | 488 | 1,112 | 53 | 202 | 49.0 | 2.38 | 1.84 | Clean inline prose on 4/5; 1 stray `</think>` on `lf_cold` |
| `lfm2.5-1.2b-base-bf16` | `base` | `append_clone, pinned_clone` | 1,066 | 121 | 516 | 1,139 | 76 | 260 | 38.0 | 2.63 | 2.34 | Unquantized BF16; fails long-context recall in §2 |
| `qwen3-0.6b-base-8bit` | `base` | `append_clone, trimmed` | **590** | **36** | 190 | 492 | **26** | **72** | 121.5 | **1.28** | 0.63 | Fastest, but led with `.` + looped on `lf_warm_continue` |
| `qwen3.5-0.8b-it-8bit` | `instruct` | `pinned_clone` | 1,105 | 221 | 319 | 328 | 36 | 113 | 113.6 | 2.10 | 0.80 | 0 `<think>`; fixated on `"synthetic cadence"` on 3/3 LF |
| `qwen3.5-0.8b-optiq-4bit` | `instruct` | `pinned_clone` | 1,058 | 180 | 285 | 402 | 31 | 140 | 124.8 | 1.95 | 0.65 | Degraded vs. 8-bit: echoed `<\|cursor\|>` on 3/5 pauses |
| `lfm3-1.7b-it-4bit` | `instruct` | `pinned_clone` | 2,602 | 383 | 555 | 1,198 | 57 | 336 | 83.7 | 1.94 | **0.97** | 0 `<think>`, but copied next section on 3/3 LF + `<\|cursor` |
| `lfm3-1.7b-it-8bit` | `instruct` | `pinned_clone` | 2,599 | 395 | 711 | 1,874 | 70 | 999 | 45.4 | 2.65 | 1.84 | 0 `<think>`, same LF next-section copy + echoed SF prefix |
| `lfm2.5-8b-a1b-8bit` | `instruct` | `pinned_clone` | 2,709 | 446 | 795 | 1,812 | 213 | 1,108 | 46.8 | 9.78 | 9.00 | Fast 1B-active MoE, but leaked `<think>` on 5/5 pauses |
| `qwen3-0.6b-it-4bit` | `instruct` | `trimmed` | 1,000 | 190 | 266 | 519 | 28 | 132 | **162.6** | **1.25** | **0.34** | Unusable: copied unrelated draft sentences on 5/5 |
| `qwen3-0.6b-it-8bit` | `instruct` | `trimmed` | 1,019 | 193 | 285 | 709 | 34 | 204 | 104.0 | 1.53 | 0.63 | Unusable: copied unrelated draft sentences on 5/5 |
| `qwen3-1.7b` | `instruct` | `trimmed` | 2,530 | 449 | 605 | 1,258 | 63 | 219 | 76.3 | 1.85 | 0.97 | Unusable: copied unrelated draft sentences on 5/5 pauses |
| `gemma-4-e4b` | `instruct` | `pinned_clone` | 4,743 | 665 | 1,169 | 1,231 | 239 | 903 | 24.9 | 7.48 | 6.53 | 3× slower than `e2b`; echoed later sections verbatim |
| `qwen3.5-4b` | `instruct` | `pinned_clone` | 6,430 | 979 | 1,402 | 2,804 | 154 | 770 | 26.5 | 4.94 | 3.27 | Slow prefill; copied next section verbatim on LF |
| `qwen3-4b-2507` | `instruct` | `trimmed` | 6,664 | 1,027 | 1,343 | 2,236 | 134 | 457 | 35.3 | 3.18 | 2.27 | Slow prefill; echoed prefix/suffix tails on LF |
| `qwen3-4b-2507-spec-0.6b` | `instruct` | `trimmed` | 7,625 | 1,262 | 1,502 | 2,742 | 123 | 401 | 29.6 | 3.76 | 2.60 | Speculative draft **hurt** on base M4 (+209 ms TTFT) |
| `qwen2.5-coder-0.5b-8bit` *(FIM PSM)* | `fim-psm` | `trimmed` | 584 | 68 | 131 | 145 | 64 | 117 | 162.3 | 1.24 | 0.53 | Fast, weak zero-shot prose; `fim_spm` returned instant EOT 5/5 |
| `qwen2.5-coder-0.5b-8bit` *(Base LTR)* | `base` | `trimmed` | 474 | **18** | **53** | 440 | **18** | **58** | 151.7 | **1.17** | 0.53 | Fastest warm TTFT, but looped on 3/3 LF pauses |
| `qwen2.5-coder-1.5b-8bit` *(FIM PSM)* | `fim-psm` | `trimmed` | 1,650 | 301 | 560 | 815 | 53 | 184 | 53.9 | 2.30 | 1.64 | Ignored suffix + looped on `lf_warm_suffix`; `fim_spm` empty EOT 3/3 LF |
| `qwen2.5-coder-1.5b-8bit` *(Base LTR)* | `base` | `trimmed` | 1,502 | 80 | 345 | 891 | 50 | 180 | 52.9 | 2.21 | 1.64 | Copied Context Pack on `lf_cold`, looped on warm LF pauses |

*\*Excludes 1-token `\n` stops on `sf_cold` for Base models (e.g., `qwen3.5-0.8b-base-bf16` averages `55.1–63.3 tok/s` excluding `sf_cold`).*
*†`lf_warm_suffix` steady-state TTFT after a one-time Metal spike on `lf_warm_continue` (`96 ms` on `qwen3.5-0.8b-base-bf16`, `228 ms` on `lfm3-1.7b-it-8bit-raw`).*
*‡`LiquidAI/LFM3-1.7B-MLX-8bit` (Instruct weights) fed raw trailing-space-stripped prose — not true `LFM3-1.7B-Base` weights.*
*§Round 6 (`ColineApp/hence-mini-4b`, `mlx/hence-mini-4b-mlx-4bit`, 2.37 GB) ran greedy (`temp=0.0`, `enable_thinking=False`, EOT `248046`) in Coline's native `<CURSOR>` Docs format with `0.14–0.60 ms` `pinned_clone` prep; parenthesized numbers are `lf_warm_continue_tight` (caching up to `<CURSOR>`, feeding 22 tokens).*

### Key Takeaways (Rounds 1–5)

- **Base pure-append vs. Instruct:** Dropping chat templates, meta-instructions, and `<|cursor|>` cut long-form prompt size from `2,572` → `1,557` tokens and let `append_clone` feed only `7–16` new tokens (`57 ms` TTFT on `gemma-4-e2b-base-8bit`, `49 ms` on `qwen3.5-0.8b-base-bf16`). However, leaving a trailing space at the end of `prefix` (`"and "`, `"clause "`, `"small. "`) caused **both** Base models to emit BPE trailing-space artifacts (`"100 words later."`, `"<em>not</em> saying."`, immediate `\n` on `sf_cold`). **Always strip trailing whitespace before tokenizing Base prompts and restore the leading space on the returned completion.**
- **Lossless 8-bit & pure BF16 vs. 4-bit on 120 GB/s M4:** Moving Gemma 4 E2B from `OptiQ-4bit` (`4.28 GB` weights, `5.01 GB` peak) to lossless `8-bit` (`4.93 GB` weights, `5.0–5.6 GB` peak) only added `~0.6 GB` RAM and preserved `2,008 tok/s` prefill and `37–40 tok/s` decode because much of its footprint lives in sparse Per-Layer Embedding (PLE) tables rather than dense GPU weights. Pure BF16 works cleanly at ~0.8–1.2B (`Qwen/Qwen3.5-0.8B-Base`, `1.51 GB` weights, `55–63 tok/s`; `LFM2.5-1.2B-Base-bf16`, `2.34 GB` weights, `38 tok/s`), while 4B BF16 (~8 GB active) is too slow (~11 tok/s) for Tab.
- **4-bit visibly degrades sub-1B prose:** On `Qwen3.5-0.8B`, `OptiQ-4bit` (`0.65 GB`) echoed the prefix plus literal `<|cursor|>` on 3/5 pauses, whereas lossless `8-bit` (`0.80 GB`) had zero `<|cursor|>` leaks — though *every* sub-1B Instruct checkpoint still failed out-of-the-box Tab prose (`qwen3-0.6b-it-{4bit,8bit}` copied draft sentences 5/5; `qwen3.5-0.8b-it-8bit` fixated on `"synthetic cadence"` 3/3). Only `Qwen/Qwen3.5-0.8B-Base` produced clean, unlooped zero-shot prose under 1B.
- **`LFM3-1.7B` fixed `LFM2.5`'s `<think>` leak, not Instruct `<|cursor|>` copying:** `enable_thinking=False` cleanly suppressed `<think>` on 5/5 pauses for both `LFM3-1.7B-MLX-4bit` and `8bit`, and `pinned_clone` worked natively on its tri-hybrid cache (`ArraysCache, KVCache, RotatingKVCache`). However, Instruct mode copied the next section verbatim on 3/3 LF pauses. Running the cached Instruct 8-bit weights in raw mode fixed prose on 4/5 pauses (`50 ms` warm TTFT) at the cost of one stray `</think>` on `lf_cold`. (`LiquidAI/LFM3-1.7B-Base` BF16, 3.48 GB, had no official LiquidAI MLX quant and was skipped after unauthenticated HF Hub downloads throttled to ~400–700 KB/s.)
- **Why speculative decoding hurt on base M4:** Pairing `Qwen3-4B-Instruct-2507-4bit` with `Qwen3-0.6B-4bit` (`num_draft_tokens=4`) achieved ~50% prose token acceptance, which did not repay verification overhead on 120 GB/s bandwidth — long-form warm TTFT rose (`1,045` → `1,254 ms`), decode fell (`32.2` → `24.3 tok/s`), and peak RAM increased (`+0.6 GB`). Skip draft-model speculative decoding for prose Tab on base M4.
- **Always-on reasoning disqualifies `LFM2.5-8B-A1B-MLX-8bit`:** Hardware throughput was impressive (`46.8 tok/s` decode at `9.78 GB` peak RAM in lossless 8-bit), proving 1B-active MoE fits 24 GB M4 comfortably, *but* its chat template ignores `enable_thinking=False` and emitted `<think>...</think>` on all 5 pauses.

- **`ColineApp/hence-mini-4b` (`mlx/hence-mini-4b-mlx-4bit`) — strong local Next-Edit & gated short-window Tab, still 4B-bound on long context:**
  - Rank-128 LoRA merged into `Qwen3.5-4B` (distilled from `Hence 1` 27B, Apache-2.0); `749 ms` cached load, `2.37 GB` weights, `2.64–4.03 GB` peak RAM, `33.1–39.4 tok/s` decode, `['ArraysCache', 'KVCache']` cloned cleanly via `pinned_clone` (`0.14–0.60 ms`).
  - Completely fixed untuned `Qwen3.5-4B`'s prose/copying failures: zero `<think>`/`<CURSOR>` leaks, clean suffix bridging (`'you stop pausing to check it'` before `', which is why...'`), and `4.5×` faster warm TTFT (`218 ms`, or `133 ms` TTFT / `281 ms` clause at Coline's ~559-tok budget with tight append).
  - 5-signal chosen-token logprob confidence gate (`gate.json` / `Q4_K_M.gate.json`) hid both noisy post-sentence continuation (`0.016`) and off-voice `sf_warm` (`0.060`), while `silence_after_complete_para` emitted empty 1-token EOT natively; shipped docs thresholds (`0.15`) are conservative on Anvil's essays (hiding valid cold completions like `lf_cold` at `0.020`) and would need recalibration for prose Tab.
  - **Standout Next-Edit (`SEARCH/REPLACE`):** Cleanly propagated `generic AI slop` → `synthetic cadence` (`289` tok cold → `730 ms` TTFT, `2,510 ms` total, `34.6 tok/s`, `3.01 GB` peak, gate `0.462` > `0.25`), making it a strong local Next-Edit option where Base models cannot operate.
  - **Caveats:** Requires Coline's exact `<CURSOR>` / `SEARCH/REPLACE` prompt formats (not drop-in with Base prompting), `mlx-lm 0.32.2` drops its MTP head, and because it shares `Qwen3.5-4B`'s architecture/KV geometry (`33.4 MB/1k tok`), 50k–100k scaling inherits `Qwen3.5-4B`'s prefill/decode wall (still 3–5× slower than `gemma-4-e2b-8bit` and `Qwen3.5-0.8B-Base`).
- **`Qwen2.5-Coder` (`0.5B` & `1.5B`, lossless `8-bit`, Round 7) — native code FIM ≠ zero-shot prose FIM:**
  - Tested `fim_psm` (`<|fim_prefix|>…<|fim_suffix|>…<|fim_middle|>`), `fim_spm`, and trailing-space-stripped `base_ltr` (`temp=0.2`, `seed=42`, exact sentinel IDs `151659/151660/151661`, trimmable `KVCache`, `12 MB/1k` KV on `0.5B` / `28 MB/1k` on `1.5B`, `32k` max context).
  - `0.5B-8bit` achieved the fastest warm TTFT tested (`18 ms` `base_ltr`, `68 ms` `fim_psm`, `152–162 tok/s`, `1.2 GB` peak), but failed zero-shot prose (`fim_psm` emitted `"you can't."` / off-topic clauses; `base_ltr` looped 3/3 LF).
  - `1.5B-8bit` still ignored the mid-sentence suffix in `fim_psm` (emitted full sentences + loop before `", which is why..."`), copied Context Pack bullets in `base_ltr`, and trailed `Qwen/Qwen3.5-0.8B-Base` on cold prefill (`1,502–1,650 ms` vs. `633 ms`) and decode (`53–54` vs. `55.8 tok/s`).
  - `fim_spm` collapsed on both sizes (instant `<|endoftext|>` on 3/3 LF and `\n` / `\n###` on 2/2 SF) and invalidated the entire 1,730-token KV cache whenever the suffix changed (`lf_warm_suffix`).

> **Note on disk load time:** Uncached runs include Hugging Face download latency. Cached warm disk load times measured on re-runs: **`0.74–0.88s`** (`Qwen3-0.6B`), **`0.75–0.83s`** (`hence-mini-4b-mlx-4bit`), **`0.97–1.61s`** (`LFM3-1.7B`), **`1.19–1.26s`** (`Qwen3.5-0.8B`), **`1.8–3.1s`** (`gemma-4-e2b`), and **`0.6–1.1s`** (`LFM2.5-1.2B-Base-bf16`).

---

## Section 2 — Long-Context Scaling (32k / 50k / 100k / 150k)

### Native Context Limits & KV-Cache Geometry

| Model | `max_position_embeddings` | Full-Attn / Total Layers | KV Heads × Head Dim | Sliding Window / Hybrid | Approx. FP16 KV / 1k tok |
| --- | ---: | :---: | :---: | :---: | ---: |
| `gemma-4-e2b-8bit` | `131,072` (128k) | **7 / 35** | `1 × 256` | `512` sliding window | **~6.5 MB** |
| `gemma-4-e2b-it-OptiQ-4bit` | `131,072` (128k) | **7 / 35** | `1 × 256` | `512` sliding window | **~6.5 MB** |
| `LFM3-1.7B-MLX-8bit` | `262,144` (256k) | **6 / 24** | `4 × 128` | `256` sliding + 13 short-conv | **~12.6 MB** |
| `Qwen3.5-0.8B` | `262,144` (256k) | **6 / 24** | `2 × 256` | 18 Gated DeltaNet | **~12.6 MB** |
| `LFM2.5-1.2B-Base-bf16` | `128,000` (128k) | **6 / 16** | `8 × 64` | Short-conv hybrid | **~13.5 MB** |
| `Qwen3.5-4B-OptiQ-4bit` | `262,144` (256k) | **8 / 32** | `4 × 256` | Gated DeltaNet | **~33.4 MB** |
| `Qwen3-0.6B` | `40,960` (40k) | **28 / 28** | `8 × 128` | Standard dense | **~117.4 MB** |
| `Qwen3-4B-Instruct-2507-4bit` | `262,144` (256k) | **36 / 36** | `8 × 128` | Standard dense | **~148 MB** |

### Measured Scaling Table

| Config | Context (actual) | Status | Cold Prefill | Prefill tok/s | KV RAM | Peak Prefill RAM (Warm Peak) | Clone/Trim Prep | Hot `+15` TTFT* | Hot `+15` Total* | Sliding `+300` TTFT | Decode tok/s | Needle Recall |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **`gemma-4-e2b-base-8bit`** | **50k** (`49,918`) | ok | **39.6s** | **1,261** | **0.38 GB** | 7.31 GB | 0.15 ms | 166 ms | 361 ms | **343 ms** | 23.6 | **Yes** (3/3) |
| **`gemma-4-e2b-base-8bit`** | **100k** (`100,165`) | ok | **112.1s** | **893** | **0.65 GB** | 6.66 GB | 0.30 ms | **264 ms** | 596 ms | **566 ms** | 13.8 | **Yes** (3/3) |
| `gemma-4-e2b-it-OptiQ-4bit` | **50k** (`49,964`) | ok | 40.1s | 1,245 | **0.33 GB** | 6.79 GB | 0.07 ms | 1,065 ms† | 1,291 ms† | 436 ms | 24.8 | **Yes** (2/2) |
| `gemma-4-e2b-it-OptiQ-4bit` | **100k** (`100,211`) | ok | 111.5s | 899 | **0.65 GB** | 6.04 GB | 0.12 ms | 2,048 ms† | 2,639 ms† | 739 ms | 13.4 | **Yes** (2/2) |
| **`qwen3.5-0.8b-base-bf16`** | **50k** (`49,939`) | ok | 51.1s | 977 | 0.86 GB | 7.02 GB (3.35) | 0.14–0.59 ms | **154 ms** | **257 ms** | 418 ms | **45.9** | **Yes** (3/3) |
| **`qwen3.5-0.8b-base-bf16`** | **100k** (`100,199`) | ok | 167.3s | 599 | 1.78 GB | 11.81 GB (5.06) | 0.31–0.36 ms | 288 ms | **441 ms** | 764 ms | **29.7** | **Yes** (3/3) |
| **`qwen3.5-0.8b-base-bf16`** | **150k** (`150,870`) | ok | **365.5s** | **413** | 2.34 GB | 16.74 GB (6.77) | 0.10–0.47 ms | **425 ms** | **645 ms** | **1,103 ms** | 20.4 | **Yes** (3/3) |
| `qwen3.5-0.8b-it-8bit` | **50k** (`49,984`) | ok | 53.1s | 941 | 0.82 GB | 6.47 GB (2.94) | 0.15–0.54 ms | 174 ms | 665 ms | 527 ms | **50.0** | Partial (2/3)‡ |
| `qwen3.5-0.8b-it-8bit` | **100k** (`100,244`) | ok | 172.7s | 581 | 1.69 GB | 11.21 GB (4.90) | 0.15–0.62 ms | 302 ms | 919 ms | 988 ms | 28.3 | Partial (1/3)‡ |
| `qwen3.5-0.8b-it-8bit` | **150k** (`150,915`) | ok | 368.4s | 410 | 2.35 GB | 16.14 GB (6.89) | 0.19–1.02 ms | 464 ms | 1,461 ms | 1,415 ms | 17.4 | Partial (2/3)‡ |
| `lfm3-1.7b-it-8bit-raw` | **50k** (`49,950`) | ok | 71.7s | 697 | 0.73 GB | **3.24 GB** (3.27) | 0.21–0.50 ms | 203 ms | 1,130 ms | 486 ms | 35.2 | **Yes** (3/3) |
| `lfm3-1.7b-it-8bit` | **50k** (`49,999`) | ok | 70.4s | 711 | 0.70 GB | **3.24 GB** (3.32) | 0.27–0.58 ms | 208 ms | 1,134 ms | 622 ms | 35.2 | **No** (0/3) |
| `lfm3-1.7b-it-8bit` | **100k** (`100,325`) | ok | 195.2s | 514 | 1.37 GB | **3.96 GB** (4.63) | 0.25–4.77 ms | 312 ms | 1,468 ms | 904 ms | 28.1 | **No** (0/3) |
| `lfm3-1.7b-it-8bit` | **150k** (`151,109`) | ok | 376.2s | 402 | **2.00 GB** | **4.68 GB** (5.85) | 0.19–0.41 ms | 423 ms | 1,826 ms | 1,236 ms | **23.1** | **No** (0/3) |
| `qwen3-0.6b-base-8bit` | **32k** (`31,837`) | ok | 48.5s | 656 | **3.67 GB** | 4.83 GB (4.75) | 0.01 ms | 312 ms | 468 ms | 827 ms | 27.5 | Yes (3/3)§ |
| `qwen3-0.6b-it-8bit` | **32k** (`31,882`) | ok | 50.0s | 637 | **3.68 GB** | 4.83 GB (4.78) | 0.01–0.03 ms | 320 ms | 523 ms | 1,057 ms | 26.0 | Partial (1/3) |
| `lfm2.5-1.2b-base-bf16` | **50k** (`49,949`) | ok | 48.3s | 1,034 | 0.67 GB | 3.49 GB | 0.07 ms | 169 ms | 867 ms | 400 ms | 32.1 | **No** (0/3) |
| `lfm2.5-1.2b-base-bf16` | **100k** (`100,245`) | ok | 146.3s | 685 | 1.35 GB | 4.21 GB | 0.07 ms | 277 ms | 1,546 ms | 641 ms | 25.5 | **Loop** (0/3) |
| `qwen3.5-4b` | **50k** (`49,984`) | ok | 208.2s | 240 | 1.70 GB | 14.27 GB | 0.13 ms | 552 ms | 1,457 ms | 1,881 ms | 14.8 | **Yes** (3/3) |
| `qwen3.5-4b` | **100k** (`100,244`) | ok | 683.0s | 147 | 3.34 GB | **24.05 GB** | 0.11 ms | 914 ms | 2,674 ms | 3,189 ms | 8.1 | **Yes** (3/3) |
| `qwen3.5-4b` | **150k** (`150,915`) | timeout | **>900s** | — | — | — | — | — | — | — | — | — |
| `qwen3-4b-2507` (FP16 KV) | **50k** (`49,985`) | ok | 384.4s | 130 | **7.40 GB** | 10.26 GB | 0.01 ms | 1,039 ms | 2,106 ms | 4,003 ms | 10.4 | **Yes** (3/3) |
| `qwen3-4b-2507` (`kv_bits=4`) | **100k / 150k** | skipped | *est. >16–30m* | — | — | — | — | — | — | — | — | — |
| `gemma-4-e2b` / `LFM2.5-1.2B` | **150k** | N/A | — | — | — | — | — | — | — | — | — | *>128k max_pos* |

*\*`+15` token tails tokenize to `34–59` tokens after punctuation/chat wrappers. `warm_anchored_15_hot` measures steady-state latency after Metal compiles long-KV attention kernels.*
*†`gemma-4-e2b-it` ran before `warm_anchored_15_hot` was added, so its `warm_anchored_15` includes first-call Metal attention kernel compilation. Its subsequent `warm_sliding_300` (5× more prefill tokens) ran in `436 ms` @ 50k and `739 ms` @ 100k.*
*‡`qwen3.5-0.8b-it-8bit` truncated `warm_sliding_300` right after `"...as a pacing"` at `max_tokens=32` across 50k/100k/150k; at 100k, `warm_anchored_15` also emitted `<|cursor|>`.*
*§`qwen3-0.6b-base-8bit @ 32k` emitted `'pacing instrument.'` on all 3 pauses, but pause 1 kept generating hallucinated text (`"90% of readers abandon an essay..."`).*

### Key Takeaways (Rounds 3–5)

- **`Qwen/Qwen3.5-0.8B-Base` swept 50k, 100k, and 150k with 9/9 exact recall:** At 50k (`154 ms` TTFT / `257 ms` total / `45.9 tok/s`) and 100k (`288 ms` TTFT / `441 ms` total / `29.7 tok/s`), it beat `gemma-4-e2b-base-8bit` on total latency and doubled its decode speed, and it was the **only** tested model to recall `'pacing instrument.'` cleanly at **150k** (`425 ms` hot TTFT / `645 ms` total / `20.4 tok/s`).
- **`LFM3-1.7B` fixed `LFM2.5-1.2B`'s recall collapse and stayed under 6 GB at 150k:** In raw mode (`lfm3-1.7b-it-8bit-raw @ 50k`), it hit **3/3 exact `'pacing instrument.'` recall**, proving the 0/3 in Instruct mode was caused by the `<|cursor|>` template wrapper. It completed 150k prefill in `376.2s` with only **`2.00 GB` KV** and **`4.68 GB` prefill peak** (`5.85 GB` warm peak) at `23.1 tok/s`. *Packaging caveat:* Anvil's `.mlx-venv` has `mlx-lm 0.32.2`, which lacks `lfm3`; running `LFM3-1.7B` requires `mlx-lm` `main` (PR #2016) or the next PyPI release.
- **`Qwen3-0.6B` hits a KV-cache wall immediately:** Because all `28/28` layers use full attention (`8 × 128` KV heads, `~117.4 MB/1k tok`), it used **`3.67–3.68 GB` KV at just 32k** — **1.57× more KV RAM at 32k than `Qwen3.5-0.8B` uses at 150k (`2.34 GB`)**.
- **Trailing-space stripping fixed Base prose completely:** Across all long-context Base runs (`gemma-4-e2b-8bit`, `qwen3.5-0.8b-base-bf16`, `lfm3-1.7b-it-8bit-raw`), completions were spotless, properly spaced **`'pacing instrument.'`** strings with zero HTML tags or weird token jumps.
- **`LFM2.5-1.2B-Base-bf16` collapses at scale:** Fast and light (`4.21 GB` peak @ 100k), but missed the needle completely at 50k (`" consultant, so this draft treats a writer's fingers."`) and looped at 100k (`' writer, not a writer, not a writer...'`).
- **Full-attention KV caches hit a hard wall on 24 GB Macs:** `Qwen3-4B-2507` (`36/36` full-attn) consumed **`7.40 GB` KV** at just 50k (22.4× larger than Gemma 4 E2B's `0.33 GB`), implying ~14.7 GB @ 100k and ~22.1 GB @ 150k in FP16.
- **Chunked prefill scratch RAM matters on Qwen3.5:** At `prefill_step_size=2048`, `Qwen3.5-4B @ 100k` (`3.34 GB` active KV) spiked to **`24.05 GB`**, and even `Qwen3.5-0.8B-Base` (`1.78 / 2.34 GB` KV) spiked to **`11.81 GB` @ 100k** and **`16.74 GB` @ 150k** (vs. `LFM3-1.7B`'s `3.96 / 4.68 GB`).
- **First-call Metal kernel compilation spike:** Immediately after prefill, the very first short decode spiked **5×–15×** (e.g., `2,818 ms` → `264 ms` on `gemma-4-e2b-base-8bit @ 100k`; `4,839 ms` → `312 ms` on `lfm3-1.7b-it-8bit @ 100k`; `9,412 ms` → `914 ms` on `qwen3.5-4b @ 100k`).

---

## Section 3 — Implementation Takeaways for Anvil

These map directly onto Anvil's current local MLX supervisor ([`daemon/mlx-manager.ts`](../daemon/mlx-manager.ts)) and Tab prompt builder ([`daemon/tab-engine.ts`](../daemon/tab-engine.ts)):

1. **Replace/upgrade stock `mlx_lm.server` with an Anvil-owned MLX sidecar (`pinned_clone` / `append_clone`):**
   - On Gemma 4 (`KVCache, RotatingKVCache`), `RotatingKVCache.is_trimmable()` returns `True` when empty (`offset < max_size`), then silently flips to **`False`** once prompt length exceeds the 512-token sliding window.
   - On Qwen3.5 and LFM2.5 (`ArraysCache, KVCache`), caches are non-trimmable by design.
   - Prefilling the cache-stable Tier 1+2 prefix once and cloning it via `copy.deepcopy()` (`pinned_clone` / `append_clone`) worked natively on **all three families** in **`0.07–0.42 ms`** (even at 100k tokens!), turning `1,365 ms` uncached prefills into `57–264 ms` warm TTFT.
   - Bonus: enables instant mid-stream Metal cancellation on keystroke, SSE clause streaming, and future hot-swapping of per-Voice-Profile MLX LoRA adapters (`Long-form` / `Short-form`).

2. **Warm Metal long-KV attention kernels after prefill:**
   - Run a **1-token dummy decode** right after Tier 1+2 prefill completes (in the background when a draft or Project Context Pack loads) so the writer's first Tab pause never hits the 5×–10× kernel compilation spike.

3. **Bound `prefill_step_size` to `512`–`1024` for long contexts:**
   - Prevents temporary attention scratch buffers from spiking near/over 16–24 GB unified memory (seen with `Qwen3.5-4B @ 100k` hitting `24.05 GB` and `Qwen3.5-0.8B-Base` hitting `11.81 GB` @ 100k / `16.74 GB` @ 150k at `step=2048`).

4. **Persist Tier 1+2 KV caches to disk under `~/.anvil/`:**
   - Use `mlx_lm.models.cache.save_prompt_cache` / `load_prompt_cache` keyed by `(model_id, context_hash)`.
   - On Gemma 4 E2B, a 50k–100k KV cache is only **`0.33–0.65 GB`** — loading it from Apple SSD takes **< 1 second** instead of repeating a `40–112s` cold prefill when reopening a project or restarting Anvil.

5. **Fix Tier 2/3 cache boundaries and Base tokenization in `daemon/tab-engine.ts`:**
   - **Stop sliding `localPrefix` on every keystroke:** `req.prefix.slice(-1200)` shifts its start character forward while typing and invalidates ~325 tokens of Tier 3 KV cache on every pause (observed costing `~120 ms` on Gemma 4 E2B and `~900 ms` on Qwen3-4B at 2.5k). Anchor `localPrefix` to a paragraph/block boundary so typing appends cleanly.
   - **Normalize `buildDocumentSkeleton()`:** Trim/normalize whitespace around the `[ACTIVE BLOCK]` marker consistently (so ending a block with a trailing space vs. punctuation does not shift the skeleton) and slice relative to block boundaries instead of a raw `12,000`-char cap.
   - **Base-mode trailing-space fix:** Strip trailing spaces from the prompt before tokenization (`rstrip(" ")`) and restore the leading space on the returned completion if the model omits it.

---

## Section 4 — Native FIM Vocabulary & Fine-Tuning Targets

*Verified directly from cached Hugging Face `tokenizer_config.json` / `tokenizer.json` files.*

| Family (Tested Checkpoints) | Dedicated FIM Tokens (IDs) | FIM Pre-trained? | License / Context / KV | Fine-Tuning Verdict for Prose FIM |
| --- | --- | :---: | --- | --- |
| **`Qwen3.5`** (`0.8B-Base`, `4B`, `hence-mini-4b`) | `248060: <\|fim_prefix\|>`, `248061: <\|fim_middle\|>`, `248062: <\|fim_suffix\|>`, `248063: <\|fim_pad\|>` | Unverified on `0.8B` (in vocab) | Apache-2.0 · `262k` hybrid · `12.6 MB/1k` (`0.8B`) | **Primary prose-FIM target.** `0.8B-Base` is unquantized BF16 (`1.51 GB`), fits full FT or LoRA+embeddings locally on 24 GB M4, and hit 9/9 recall to 150k. |
| **`Qwen2.5-Coder`** (`0.5B`, `1.5B` Base) | `151659: <\|fim_prefix\|>`, `151660: <\|fim_middle\|>`, `151661: <\|fim_suffix\|>`, `151662: <\|fim_pad\|>` | **Yes** (code FIM) | Apache-2.0 · `32k` dense · `12 / 28 MB/1k` | Easiest **LoRA-only** FIM target (`0.5B` @ `162 tok/s`) because sentinel embeddings already know FIM, but capped at `32k` and code-skewed. |
| **`Qwen3`** (`0.6B-Base`, `1.7B`, `4B`) | `151659: <\|fim_prefix\|>`, `151660: <\|fim_middle\|>`, `151661: <\|fim_suffix\|>`, `151662: <\|fim_pad\|>` | General (in vocab) | Apache-2.0 · `40k–262k` dense · `117–148 MB/1k` | Poor long-context scaling (`3.68 GB` KV at just 32k on `0.6B`). |
| **`LFM3` / `LFM2.5`** (`LFM3-1.7B`, `LFM2.5-1.2B-Base`, `8B-A1B`) | `124896: <\|fim_pre\|>`, `124897: <\|fim_mid\|>`, `124898: <\|fim_suf\|>` *(`3/4/5` on `LFM2.5-1.2B-Base`)* | General (in vocab) | `256k` (`LFM3`) / `128k` · `12.6–13.5 MB/1k` | Tiny KV footprint, but `LFM3` requires `mlx-lm` `main` (and `LFM2.5-1.2B-Base` failed 50k+ recall). |
| **`Gemma 4`** (`E2B`, `E4B`) | **None** — only `4: <mask>` and `6+: <unused0>…<unused6000+>` | No | Gemma Terms of Use · `128k` · `6.5 MB/1k` | Must repurpose `<unused*>` tokens (and unfreeze embeddings, not LoRA-only) or use plain-text markers like `<CURSOR>`. |

*Practical takeaway:* Only **`Qwen2.5-Coder`** is known to be actively FIM-pretrained out of the box, while **`Qwen3.5`**, **`Qwen3`**, and **`LFM3`/`LFM2.5`** already reserve clean FIM sentinel IDs in their tokenizers (`Gemma 4` does not). For Anvil's deferred prose-FIM fine-tune, **`Qwen/Qwen3.5-0.8B-Base`** is the strongest overall base (Apache-2.0, unquantized BF16, 262k hybrid KV, 9/9 recall to 150k); unfreeze embeddings (or run full FT) if training its reserved FIM tokens from scratch.
