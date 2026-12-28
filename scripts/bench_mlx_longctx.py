#!/usr/bin/env python3
"""Isolated long-context (50k / 100k / 150k) native MLX benchmark for Anvil Tab."""

from __future__ import annotations

import argparse
import copy
import importlib
import json
import re
import sys
import time
import traceback
from pathlib import Path
from typing import Any

import mlx.core as mx
import mlx_lm
from mlx_lm.models.cache import (
    can_trim_prompt_cache,
    make_prompt_cache,
    trim_prompt_cache,
)
from mlx_lm.sample_utils import make_sampler

_mlx_generate_mod = importlib.import_module("mlx_lm.generate")
stream_generate = _mlx_generate_mod.stream_generate
maybe_quantize_kv_cache = _mlx_generate_mod.maybe_quantize_kv_cache

CLAUSE_END_RE = re.compile(r"[.!?;:,—]\s*$")
LEAKED_THINKING_RE = re.compile(
    r"(<think\b|<\/think>|<\|thought|^\s*thought\s*\n|<channel\|>)", re.IGNORECASE
)

OOM_GUARD_GB = 19.5

NEEDLE_EARLY = (
    "Project Meridian survey (October 2026): 78% of independent newsletter readers "
    "said they unsubscribe immediately when an essay triggers an AI-cadence warning."
)
NEEDLE_LATE = (
    "Writer's rule for this essay: never call the tool an assistant—always call it "
    "a pacing instrument."
)

TOPICS = [
    "newsletter retention mechanics",
    "editorial pacing and paragraph rhythm",
    "Apple Silicon unified memory bandwidth",
    "local-first Markdown archives",
    "typographic hierarchy on mobile screens",
    "interview transcription workflows",
    "revision loops in long-form essays",
    "reader trust and transparent authorship",
    "micro-latency perception in typing tools",
    "citation hygiene and primary sources",
    "headline framing without clickbait",
    "archival research note distillation",
]

OBSERVATIONS = [
    "Writers who revise structurally before polishing sentences cut filler by roughly a third and hold reader attention longer past the midpoint.",
    "Short pauses between clauses reveal whether a draft moves by earned logic or by predictable transition phrases borrowed from generic summaries.",
    "Concrete nouns, dates, and firsthand constraints outlast abstract adjectives across both newsletter essays and sharp technical threads.",
    "Memory-bandwidth ceilings matter more than parameter bragging rights when every extra ten milliseconds sits directly under a writer's fingers.",
    "Readers rarely complain that an essay is too specific; they abandon pieces the second a paragraph sounds like it could belong to anyone.",
    "Keeping research notes separate from draft prose stops raw quotes from drowning out the writer's own argument during late-night edits.",
    "A quiet drafting surface protects momentum better than a sidebar stuffed with buttons, scores, and unsolicited rewriting advice.",
    "When context stays pinned and stable across keystrokes, local models remember earlier terms without dragging cold-start latency into every line.",
]

IMPLICATIONS = [
    "Implication for the piece: ground the claim in one observable workflow shift rather than broad predictions about the publishing market.",
    "Drafting note: trim any throat-clearing sentence that repeats the heading above it before moving on to the next concrete example.",
    "Follow-up check: verify whether the quoted figure applies to paid subscribers specifically or to casual feed readers overall.",
    "Editorial angle: contrast mechanical typing drag against thoughtful struggle, making clear which friction the writer wants to keep.",
    "Structure reminder: save the sharpest counterclaim for the penultimate section so the conclusion resolves tension instead of summarizing.",
    "Voice check: prefer plain active verbs over consultant phrasing, and keep sentence lengths deliberately uneven.",
]


def make_archive_entry(idx: int) -> str:
    month = (idx % 12) + 1
    day = ((idx * 7) % 28) + 1
    topic = TOPICS[idx % len(TOPICS)]
    obs = OBSERVATIONS[(idx * 3 + (idx // 12)) % len(OBSERVATIONS)]
    imp = IMPLICATIONS[(idx * 5 + (idx // 7)) % len(IMPLICATIONS)]
    num_a = 12 + ((idx * 13) % 74)
    num_b = 110 + ((idx * 29) % 340)
    return (
        f"### Archive Note #{idx:04d} (2026-{month:02d}-{day:02d}) — {topic}\n"
        f"Field sample {idx + 100}: reviewed {num_a} subscriber replies and {num_b} editing "
        f"revisions tied to {topic}. {obs} {imp}\n\n"
    )


def build_base_prefix_text(
    tokenizer: Any,
    target_tokens: int,
    mode: str,
) -> tuple[str, int]:
    """Construct a realistic ~target_tokens shared prefix with planted early & late needles."""
    if mode == "instruct":
        header = (
            "You are Anvil Tab, an inline prose autocomplete engine.\n"
            "Continue the writer's prose directly from <|cursor|> with a natural, concise continuation "
            "(5–22 words, no quotes, no commentary, no markdown fences, do not repeat text before <|cursor|>).\n"
            "Follow any pinned writer rules and stay faithful to the research archive.\n\n"
            "## Pinned Loki Research Archive\n\n"
        )
    else:
        header = (
            "### Style Reference\n"
            "Good editing feels less like painting on a blank canvas and more like tightening a bicycle brake. "
            "I want crisp, concrete sentences that keep my own rhythm intact.\n\n"
            "### Research Archive\n\n"
        )

    footer_intro = (
        "\n\n## Active Essay Draft\n\n"
        "High-craft writing is continuous iterative rewriting across sections, structure, and evidence. "
        "Most writers do not abandon AI tools because they lack ideas; they turn them off when latency "
        "breaks their ear or when a paragraph stops sounding like them.\n\n"
    )

    # Estimate entry count dynamically using tokenizer on a sample batch
    sample_chunk = "".join(make_archive_entry(i) for i in range(20))
    sample_toks = len(encode_prompt(tokenizer, sample_chunk)) / 20.0
    fixed_toks = len(encode_prompt(tokenizer, header + footer_intro + NEEDLE_EARLY + NEEDLE_LATE)) + 200
    est_entries = max(10, int((target_tokens - fixed_toks) / max(1.0, sample_toks)))

    entries: list[str] = []
    for i in range(est_entries):
        entries.append(make_archive_entry(i))

    def assemble(count: int) -> str:
        used = entries[:count]
        early_pos = max(1, int(count * 0.10))
        late_pos = max(early_pos + 1, int(count * 0.85))
        body = (
            "".join(used[:early_pos])
            + f"### PINNED SURVEY NOTE\n{NEEDLE_EARLY}\n\n"
            + "".join(used[early_pos:late_pos])
            + f"### PINNED WRITER RULE\n{NEEDLE_LATE}\n\n"
            + "".join(used[late_pos:])
        )
        return header + body + footer_intro

    # Adjust entry count to land within ±1% of target_tokens
    count = est_entries
    for _ in range(8):
        while len(entries) < count:
            entries.append(make_archive_entry(len(entries)))
        text = assemble(count)
        n_toks = len(encode_prompt(tokenizer, text))
        err = target_tokens - n_toks
        if abs(err) <= max(200, int(target_tokens * 0.01)):
            return text, n_toks
        delta = int(round(err / max(1.0, sample_toks)))
        if delta == 0:
            return text, n_toks
        count = max(10, count + delta)

    text = assemble(count)
    return text, len(encode_prompt(tokenizer, text))


def build_warm_tails(mode: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return ~15-token anchored tail and ~300-token sliding tail."""
    anchored_prefix = (
        "In the Project Meridian survey, 78% of readers unsubscribe after an AI-cadence warning, "
        "so this draft treats Anvil not as an assistant, but as a"
    )
    sliding_prefix = (
        "Every six months, someone announces that writing is solved. You paste four bullet points into a box, "
        "wait eight seconds, and out slides twelve hundred words of spotless, medium-temperature prose. "
        "It reads smoothly on the first skim. Then you try to publish it under your own name, and the stomach "
        "drop hits halfway through paragraph two. You did not think any of those thoughts. Worse, the phrasing "
        "sounds like the average of forty thousand polite essays written in the same tone. Readers have gotten "
        "frighteningly fast at sniffing that out, and the October 2026 Project Meridian survey confirmed it: "
        "78% of independent newsletter readers said they unsubscribe immediately when an essay triggers an "
        "AI-cadence warning. Overnight, synthetic cadence stopped being merely boring and became a reputational "
        "liability. That is why the writer's rule stays taped above the editor: never call Anvil an assistant. "
        "Instead, this tool stays quiet on your rhythm and works strictly as a"
    )

    if mode == "instruct":
        tail_15 = {
            "id": "warm_anchored_15",
            "text": f"## Complete directly at <|cursor|>\n{anchored_prefix}<|cursor|>",
            "prefix": anchored_prefix,
            "had_trailing_space": False,
        }
        tail_300 = {
            "id": "warm_sliding_300",
            "text": (
                "## Recent Ideation Chat\n"
                "Writer: Keep the Project Meridian stat concrete and tie it to the pacing-instrument rule.\n"
                "Chat: Land the sentence cleanly with zero filler.\n\n"
                "## Recent Edits (do not reverse)\n"
                '- Before: "a smart writing assistant"\n'
                '  After:  "a pacing instrument"\n\n'
                f"## Complete directly at <|cursor|>\n{sliding_prefix}<|cursor|>"
            ),
            "prefix": sliding_prefix,
            "had_trailing_space": False,
        }
    else:
        # Base mode: strip trailing space before tokenization to prevent BPE quirks
        tail_15 = {
            "id": "warm_anchored_15",
            "text": anchored_prefix.rstrip(" "),
            "prefix": anchored_prefix,
            "had_trailing_space": True,
        }
        tail_300 = {
            "id": "warm_sliding_300",
            "text": sliding_prefix.rstrip(" "),
            "prefix": sliding_prefix,
            "had_trailing_space": True,
        }

    return tail_15, tail_300


SPLIT_SENTINEL = "<<__ANVIL_SPLIT__>>"


def split_chat_template(tokenizer: Any, prefix_text: str) -> tuple[str, str]:
    """Use the tokenizer's exact native chat template split cleanly into prefix + suffix."""
    messages = [
        {"role": "system", "content": prefix_text},
        {"role": "user", "content": SPLIT_SENTINEL},
    ]
    try:
        rendered = tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=False,
        )
    except TypeError:
        rendered = tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=True,
        )
    if SPLIT_SENTINEL not in rendered:
        raise RuntimeError("Chat template did not preserve user split sentinel")
    head, tail = rendered.split(SPLIT_SENTINEL, 1)
    return head, tail


def render_prefix_tokens(tokenizer: Any, prefix_text: str, mode: str) -> tuple[list[int], str]:
    if mode == "instruct":
        head, tail_wrap = split_chat_template(tokenizer, prefix_text)
        return encode_prompt(tokenizer, head), tail_wrap
    return encode_prompt(tokenizer, prefix_text), ""


def render_tail_tokens(tokenizer: Any, tail_text: str, tail_wrap: str, mode: str) -> list[int]:
    if mode == "instruct":
        return list(tokenizer.encode(f"{tail_text}{tail_wrap}", add_special_tokens=False))
    return list(tokenizer.encode(tail_text, add_special_tokens=False))


def encode_prompt(tokenizer: Any, text: str) -> list[int]:
    bos = getattr(tokenizer, "bos_token", None)
    add_special = bos is None or not text.startswith(bos)
    return list(tokenizer.encode(text, add_special_tokens=add_special))


def cache_offset(cache_list: list[Any]) -> int:
    for c in cache_list:
        off = getattr(c, "offset", None)
        if isinstance(off, int):
            return off
    return 0


def run_warm_pause(
    *,
    model: Any,
    tokenizer: Any,
    base_cache: list[Any],
    base_tokens_len: int,
    use_trim: bool,
    tail_info: dict[str, Any],
    tail_wrap: str,
    mode: str,
    sampler: Any,
    kv_bits: int | None,
    max_tokens: int = 32,
) -> dict[str, Any]:
    tail_tokens = render_tail_tokens(tokenizer, tail_info["text"], tail_wrap, mode)

    t_prep = time.perf_counter()
    if use_trim:
        off = cache_offset(base_cache)
        if off > base_tokens_len:
            trim_prompt_cache(base_cache, off - base_tokens_len)
        active_cache = base_cache
        cache_mode = "trimmed_kv4" if kv_bits else "trimmed"
    else:
        active_cache = copy.deepcopy(base_cache)
        cache_mode = "pinned_clone"
    cache_prep_ms = (time.perf_counter() - t_prep) * 1000.0

    kwargs: dict[str, Any] = {
        "max_tokens": max_tokens,
        "sampler": sampler,
        "prompt_cache": active_cache,
    }
    if kv_bits is not None:
        kwargs["kv_bits"] = kv_bits
        kwargs["kv_group_size"] = 64
        kwargs["quantized_kv_start"] = 0

    accumulated = ""
    ttft_ms: float | None = None
    clause_ms: float | None = None
    gen_tokens = 0
    prompt_tps: float | None = None
    gen_tps: float | None = None
    stop_reason = "eos"

    mx.reset_peak_memory()
    t0 = time.perf_counter()
    for resp in stream_generate(model, tokenizer, tail_tokens, **kwargs):
        now_ms = (time.perf_counter() - t0) * 1000.0
        if resp.text:
            accumulated += resp.text
        if ttft_ms is None:
            ttft_ms = now_ms
        gen_tokens = resp.generation_tokens
        prompt_tps = resp.prompt_tps
        gen_tps = resp.generation_tps

        if clause_ms is None:
            words = accumulated.strip().split()
            if (len(words) >= 5 and CLAUSE_END_RE.search(accumulated)) or gen_tokens >= 20:
                clause_ms = now_ms

        if mode == "base" and "\n" in accumulated:
            accumulated = accumulated.split("\n", 1)[0]
            stop_reason = "stop_newline"
            break
        if "\n\n" in accumulated:
            accumulated = accumulated.split("\n\n", 1)[0]
            stop_reason = "stop_double_newline"
            break
        if resp.finish_reason is not None:
            stop_reason = str(resp.finish_reason)

    total_ms = (time.perf_counter() - t0) * 1000.0
    if clause_ms is None:
        clause_ms = total_ms

    # Honest end-to-end latency includes cache prep (clone or trim)
    e2e_ttft = (ttft_ms + cache_prep_ms) if ttft_ms is not None else None
    e2e_clause = clause_ms + cache_prep_ms
    e2e_total = total_ms + cache_prep_ms
    peak_mem_gb = mx.get_peak_memory() / 1e9

    if not use_trim:
        del active_cache

    lower = accumulated.lower()
    return {
        "id": tail_info["id"],
        "cache_mode": cache_mode,
        "cached_prefix_tokens": base_tokens_len,
        "prefill_tokens": len(tail_tokens),
        "cache_prep_ms": round(cache_prep_ms, 2),
        "ttft_ms": round(e2e_ttft, 2) if e2e_ttft is not None else None,
        "clause_ms": round(e2e_clause, 2),
        "total_ms": round(e2e_total, 2),
        "gen_tokens": gen_tokens,
        "prompt_tps": round(prompt_tps, 1) if prompt_tps is not None else None,
        "gen_tps": round(gen_tps, 1) if gen_tps is not None else None,
        "peak_mem_gb": round(peak_mem_gb, 3),
        "raw_text": accumulated,
        "leaked_thinking": bool(LEAKED_THINKING_RE.search(accumulated)),
        "mentions_pacing_instrument": "pacing instrument" in lower,
        "stop_reason": stop_reason,
    }


def run_benchmark(args: argparse.Namespace) -> dict[str, Any]:
    out: dict[str, Any] = {
        "label": args.label,
        "model": args.model,
        "mode": args.mode,
        "target_tokens": args.target_tokens,
        "kv_bits": args.kv_bits,
        "prefill_step_size": args.prefill_step_size,
        "mlx_version": getattr(mx, "__version__", "?"),
        "mlx_lm_version": getattr(mlx_lm, "__version__", "?"),
        "device": str(mx.default_device()),
        "status": "ok",
        "pauses": [],
    }

    t_load = time.perf_counter()
    model, tokenizer = mlx_lm.load(args.model)
    out["load_ms"] = round((time.perf_counter() - t_load) * 1000.0, 1)
    weights_mem_gb = mx.get_active_memory() / 1e9
    out["weights_mem_gb"] = round(weights_mem_gb, 3)

    # Probe cache layer types
    base_cache = make_prompt_cache(model)
    cache_layer_types = sorted({type(c).__name__ for c in base_cache})
    use_trim = can_trim_prompt_cache(base_cache) and all(
        t in ("KVCache", "QuantizedKVCache") for t in cache_layer_types
    )
    out["cache_layer_types"] = cache_layer_types
    out["use_trim"] = use_trim

    # Short shader warmup on separate tiny cache
    sampler = make_sampler(temp=0.2)
    warm_c = make_prompt_cache(model)
    for _ in stream_generate(model, tokenizer, "Hi", max_tokens=2, sampler=sampler, prompt_cache=warm_c):
        pass
    del warm_c
    mx.clear_cache()

    # Build exact-length shared prefix
    prefix_text, _ = build_base_prefix_text(tokenizer, args.target_tokens, args.mode)
    prefix_tokens, tail_wrap = render_prefix_tokens(tokenizer, prefix_text, args.mode)
    out["actual_prefix_tokens"] = len(prefix_tokens)

    print(
        f"[{args.label} @ {args.target_tokens // 1000}k] Prefilling {len(prefix_tokens)} tokens "
        f"(step={args.prefill_step_size}, kv_bits={args.kv_bits}, layers={cache_layer_types})...",
        flush=True,
    )

    mx.reset_peak_memory()
    t_pre = time.perf_counter()
    arr = mx.array(prefix_tokens, dtype=mx.uint32)
    step = args.prefill_step_size
    idx = 0
    while idx < arr.size:
        chunk = arr[idx : idx + step]
        model(chunk[None], cache=base_cache)
        if args.kv_bits is not None:
            maybe_quantize_kv_cache(base_cache, 0, 64, args.kv_bits)
        mx.eval([c.state for c in base_cache])
        idx += step
        active_gb = mx.get_active_memory() / 1e9
        if active_gb > OOM_GUARD_GB:
            out["status"] = "oom_guard_aborted"
            out["aborted_at_tokens"] = int(idx)
            out["active_mem_gb"] = round(active_gb, 3)
            out["peak_mem_prefill_gb"] = round(mx.get_peak_memory() / 1e9, 3)
            print(
                f"[{args.label} @ {args.target_tokens // 1000}k] OOM GUARD ABORT at {idx} tok "
                f"(active={active_gb:.2f} GB > {OOM_GUARD_GB} GB)",
                flush=True,
            )
            return out

    cold_prefill_ms = (time.perf_counter() - t_pre) * 1000.0
    active_after_gb = mx.get_active_memory() / 1e9
    peak_prefill_gb = mx.get_peak_memory() / 1e9
    out["cold_prefill_ms"] = round(cold_prefill_ms, 1)
    out["cold_prefill_tps"] = round(len(prefix_tokens) / (cold_prefill_ms / 1000.0), 1)
    out["active_mem_after_prefill_gb"] = round(active_after_gb, 3)
    out["kv_cache_mem_gb"] = round(max(0.0, active_after_gb - weights_mem_gb), 3)
    out["peak_mem_prefill_gb"] = round(peak_prefill_gb, 3)

    print(
        f"[{args.label} @ {args.target_tokens // 1000}k] Prefill done: "
        f"{cold_prefill_ms/1000.0:.2f}s ({out['cold_prefill_tps']:.0f} tok/s), "
        f"KV={out['kv_cache_mem_gb']:.2f} GB, peak={peak_prefill_gb:.2f} GB",
        flush=True,
    )

    tail_15, tail_300 = build_warm_tails(args.mode)
    # Run warm_anchored_15 twice: first warms Metal long-KV attention kernels, second measures steady-state.
    tail_15_hot = {**tail_15, "id": "warm_anchored_15_hot"}
    for tail in (tail_15, tail_300, tail_15_hot):
        res = run_warm_pause(
            model=model,
            tokenizer=tokenizer,
            base_cache=base_cache,
            base_tokens_len=len(prefix_tokens),
            use_trim=use_trim,
            tail_info=tail,
            tail_wrap=tail_wrap,
            mode=args.mode,
            sampler=sampler,
            kv_bits=args.kv_bits,
            max_tokens=32,
        )
        out["pauses"].append(res)
        print(
            f"[{args.label} @ {args.target_tokens // 1000}k] {res['id']:16s} "
            f"mode={res['cache_mode']:12s} prep={res['cache_prep_ms']:5.2f}ms "
            f"prefill={res['prefill_tokens']:3d} ttft={res['ttft_ms']}ms "
            f"clause={res['clause_ms']}ms total={res['total_ms']}ms "
            f"tps={res['gen_tps']} peak={res['peak_mem_gb']}GB "
            f"text={res['raw_text'][:80]!r}",
            flush=True,
        )

    del base_cache
    mx.clear_cache()
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--label", required=True)
    parser.add_argument("--mode", choices=["instruct", "base"], default="instruct")
    parser.add_argument("--target-tokens", type=int, required=True)
    parser.add_argument("--kv-bits", type=int, default=None)
    parser.add_argument("--prefill-step-size", type=int, default=2048)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    try:
        result = run_benchmark(args)
    except Exception as exc:
        print(f"[{args.label} @ {args.target_tokens // 1000}k] ERROR: {exc}", file=sys.stderr, flush=True)
        traceback.print_exc()
        result = {
            "label": args.label,
            "model": args.model,
            "mode": args.mode,
            "target_tokens": args.target_tokens,
            "kv_bits": args.kv_bits,
            "status": "error",
            "error": str(exc),
            "pauses": [],
        }
        out_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
        return 1

    out_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
