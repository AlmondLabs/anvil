#!/usr/bin/env python3
"""Isolated single-model native MLX benchmark runner for Anvil Tab autocomplete."""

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

CLAUSE_END_RE = re.compile(r"[.!?;:,—]\s*$")
LEAKED_THINKING_RE = re.compile(
    r"(<think\b|<\/think>|<\|thought|^\s*thought\s*\n|<channel\|>)", re.IGNORECASE
)


def common_prefix_length(a: list[int], b: list[int]) -> int:
    limit = min(len(a), len(b))
    idx = 0
    while idx < limit and a[idx] == b[idx]:
        idx += 1
    return idx


def render_chat_prompt(
    tokenizer: Any, system: str, user: str
) -> tuple[str, str]:
    """Render system + user messages with thinking disabled whenever supported."""
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]
    template = getattr(tokenizer, "chat_template", "") or ""

    # Try explicit enable_thinking=False first when template/tokenizer supports it
    try:
        rendered = tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=False,
        )
        if "enable_thinking" in template:
            return rendered, "enable_thinking=False"
        # Some tokenizers accept **kwargs silently; check if thinking tags disappeared
        return rendered, "kwarg_accepted_unverified"
    except TypeError:
        pass

    # Fallback: Gemma 4 / alternate templates might use thinking=False or no flag
    if "system" in template.lower() or "messages" in template.lower():
        try:
            rendered = tokenizer.apply_chat_template(
                messages,
                tokenize=False,
                add_generation_prompt=True,
            )
            return rendered, "default_template"
        except Exception:
            pass

    # Last resort: merge system into user turn (for older templates without system role)
    merged = [{"role": "user", "content": f"{system}\n\n{user}"}]
    rendered = tokenizer.apply_chat_template(
        merged,
        tokenize=False,
        add_generation_prompt=True,
    )
    return rendered, "merged_system_user"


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


def prefill_only(model: Any, tokens: list[int], cache_list: list[Any]) -> None:
    """Prefill exact prefix tokens into cache_list without sampling output tokens."""
    arr = mx.array(tokens, dtype=mx.uint32)
    step = 512
    idx = 0
    while idx < arr.size:
        chunk = arr[idx : idx + step]
        model(chunk[None], cache=cache_list)
        mx.eval([c.state for c in cache_list])
        idx += step


def run_pause_generation(
    *,
    model: Any,
    draft_model: Any | None,
    tokenizer: Any,
    tokens_to_feed: list[int],
    prompt_cache: list[Any] | None,
    max_tokens: int,
    sampler: Any,
    num_draft_tokens: int,
    stop_on_single_newline: bool = False,
) -> dict[str, Any]:
    """Stream generation and record TTFT, first-clause time, total time, and tokens."""
    kwargs: dict[str, Any] = {
        "max_tokens": max_tokens,
        "sampler": sampler,
    }
    if prompt_cache is not None:
        kwargs["prompt_cache"] = prompt_cache
    if draft_model is not None:
        kwargs["draft_model"] = draft_model
        kwargs["num_draft_tokens"] = num_draft_tokens

    accumulated = ""
    ttft_ms: float | None = None
    clause_ms: float | None = None
    gen_tokens = 0
    draft_tokens = 0
    prompt_tps: float | None = None
    gen_tps: float | None = None
    stop_reason = "eos"

    t0 = time.perf_counter()
    for resp in stream_generate(model, tokenizer, tokens_to_feed, **kwargs):
        now_ms = (time.perf_counter() - t0) * 1000.0
        if resp.text:
            accumulated += resp.text
        if ttft_ms is None:
            ttft_ms = now_ms
        gen_tokens = resp.generation_tokens
        if getattr(resp, "from_draft", False):
            draft_tokens += 1
        prompt_tps = resp.prompt_tps
        gen_tps = resp.generation_tps

        if clause_ms is None:
            words = accumulated.strip().split()
            if (len(words) >= 5 and CLAUSE_END_RE.search(accumulated)) or gen_tokens >= 24:
                clause_ms = now_ms

        if stop_on_single_newline and "\n" in accumulated:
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

    return {
        "raw_text": accumulated,
        "ttft_ms": round(ttft_ms, 2) if ttft_ms is not None else None,
        "clause_ms": round(clause_ms, 2),
        "total_ms": round(total_ms, 2),
        "gen_tokens": gen_tokens,
        "draft_accepted_tokens": draft_tokens,
        "prompt_tps": round(prompt_tps, 1) if prompt_tps is not None else None,
        "gen_tps": round(gen_tps, 1) if gen_tps is not None else None,
        "peak_mem_gb": round(mx.get_peak_memory() / 1e9, 3),
        "leaked_thinking": bool(LEAKED_THINKING_RE.search(accumulated)),
        "stop_reason": stop_reason,
    }


def make_combined_cache(model: Any, draft_model: Any | None) -> list[Any]:
    cache = make_prompt_cache(model)
    if draft_model is not None:
        cache = cache + make_prompt_cache(draft_model)
    return cache


def safe_trim_combined(
    cache: list[Any], model_layers: int, target_len: int, draft_model: Any | None
) -> tuple[bool, int]:
    """Trim model cache (and draft cache if present) back to target_len."""
    model_cache = cache[:model_layers]
    if not can_trim_prompt_cache(model_cache):
        return False, 0
    m_off = cache_offset(model_cache)
    if m_off > target_len:
        trim_prompt_cache(model_cache, m_off - target_len)

    if draft_model is not None:
        draft_cache = cache[model_layers:]
        if not can_trim_prompt_cache(draft_cache):
            return False, 0
        d_off = cache_offset(draft_cache)
        if d_off > target_len:
            trim_prompt_cache(draft_cache, d_off - target_len)

    new_off = cache_offset(model_cache)
    if draft_model is not None:
        new_off = min(new_off, cache_offset(cache[model_layers:]))
    return True, new_off


def try_pinned_prefix_clone(
    model: Any, prefix_tokens: list[int]
) -> tuple[list[Any] | None, int]:
    """Try prefilling a stable Tier 1+2 prefix and cloning it via deepcopy."""
    try:
        base_cache = make_prompt_cache(model)
        prefill_only(model, prefix_tokens, base_cache)
        # Verify clone works without error
        cloned = copy.deepcopy(base_cache)
        del cloned
        return base_cache, len(prefix_tokens)
    except Exception:
        return None, 0


def run_benchmark(args: argparse.Namespace) -> dict[str, Any]:
    suite = json.loads(Path(args.prompts).read_text(encoding="utf-8"))
    pauses = suite["pauses"]

    out: dict[str, Any] = {
        "label": args.label,
        "model": args.model,
        "mode": args.mode,
        "draft_model": args.draft_model,
        "num_draft_tokens": args.num_draft_tokens if args.draft_model else None,
        "mlx_version": getattr(mx, "__version__", "?"),
        "mlx_lm_version": getattr(mlx_lm, "__version__", "?"),
        "device": str(mx.default_device()),
        "pauses": [],
    }

    t_load = time.perf_counter()
    model, tokenizer = mlx_lm.load(args.model)
    draft_model = None
    if args.draft_model:
        draft_model, _ = mlx_lm.load(args.draft_model)
    load_ms = (time.perf_counter() - t_load) * 1000.0
    weights_mem_gb = mx.get_active_memory() / 1e9

    model_layers = len(model.layers)
    probe_cache = make_prompt_cache(model)
    cache_layer_types = sorted({type(c).__name__ for c in probe_cache})
    # RotatingKVCache reports is_trimmable()==True when empty (offset < max_size),
    # then flips to False once prompt length crosses its sliding window.
    cache_trimmable = can_trim_prompt_cache(probe_cache) and all(
        t == "KVCache" for t in cache_layer_types
    )
    del probe_cache

    out["load_ms"] = round(load_ms, 1)
    out["weights_mem_gb"] = round(weights_mem_gb, 3)
    out["cache_trimmable"] = cache_trimmable
    out["cache_layer_types"] = cache_layer_types

    # Short Metal shader compile warmup (excluded from timings)
    sampler = make_sampler(temp=0.2)
    warmup_cache = make_combined_cache(model, draft_model)
    for _ in stream_generate(
        model,
        tokenizer,
        "Hi",
        max_tokens=2,
        sampler=sampler,
        prompt_cache=warmup_cache,
        **({"draft_model": draft_model, "num_draft_tokens": args.num_draft_tokens} if draft_model else {}),
    ):
        pass
    del warmup_cache
    mx.reset_peak_memory()

    # Group pauses sequentially to mirror real drafting inside a post
    groups: dict[str, list[dict[str, Any]]] = {}
    for p in pauses:
        groups.setdefault(p["group"], []).append(p)

    pinned_clone_supported: bool | None = None
    thinking_via_seen: str = "—"

    for group_name, group_pauses in groups.items():
        # Render and tokenize all pauses in the group up front to find exact prefix
        rendered_items: list[tuple[dict[str, Any], list[int], str]] = []
        for p in group_pauses:
            if args.mode == "base":
                prompt_str = p["rawPrompt"]
                via = "n/a (base)"
            else:
                prompt_str, via = render_chat_prompt(tokenizer, p["system"], p["user"])
            thinking_via_seen = via
            tokens = encode_prompt(tokenizer, prompt_str)
            rendered_items.append((p, tokens, via))

        group_common_len = len(rendered_items[0][1])
        for _, toks, _ in rendered_items[1:]:
            group_common_len = min(
                group_common_len, common_prefix_length(rendered_items[0][1], toks)
            )
        # Keep at least 1 token for the generation step
        group_common_len = max(0, min(group_common_len, min(len(t) for _, t, _ in rendered_items) - 1))

        active_cache: list[Any] | None = None
        pinned_base_cache: list[Any] | None = None
        pinned_base_len = 0
        saved_append_cache: list[Any] | None = None
        saved_append_tokens: list[int] | None = None

        if not cache_trimmable and draft_model is None and group_common_len > 32:
            # Test whether an Anvil-owned MLX sidecar can snapshot Tier 1+2 for hybrid models
            pinned_base_cache, pinned_base_len = try_pinned_prefix_clone(
                model, rendered_items[0][1][:group_common_len]
            )
            pinned_clone_supported = pinned_base_cache is not None

        for idx, (p, tokens, _via) in enumerate(rendered_items):
            is_cold = idx == 0
            cached_prefix_tokens = 0
            cache_mode = "cold_fresh"
            prefill_extra_ms = 0.0

            mx.reset_peak_memory()

            clone_ms = 0.0
            if is_cold:
                active_cache = make_combined_cache(model, draft_model)
                cached_prefix_tokens = 0
                cache_mode = "cold_fresh"
                # In base mode, snapshot the pre-decode prefix cache so the next pure-append
                # pause can clone and feed only the newly typed tokens.
                if args.mode == "base" and draft_model is None and len(tokens) > 1:
                    next_is_append = (
                        len(rendered_items) > 1
                        and len(rendered_items[1][1]) > len(tokens) - 1
                        and rendered_items[1][1][: len(tokens) - 1] == tokens[:-1]
                    )
                    if next_is_append:
                        t_pre = time.perf_counter()
                        prefill_only(model, tokens[:-1], active_cache)
                        prefill_extra_ms = (time.perf_counter() - t_pre) * 1000.0
                        try:
                            saved_append_cache = copy.deepcopy(active_cache)
                            saved_append_tokens = tokens[:-1]
                        except Exception:
                            saved_append_cache = None
                            saved_append_tokens = None
                        feed_tokens = tokens[-1:]
                    else:
                        feed_tokens = tokens
                else:
                    feed_tokens = tokens
            elif (
                saved_append_cache is not None
                and saved_append_tokens is not None
                and len(tokens) > len(saved_append_tokens)
                and tokens[: len(saved_append_tokens)] == saved_append_tokens
            ):
                # Pure-append hit: clone exact pre-decode cache and feed only new tokens
                t_clone = time.perf_counter()
                active_cache = copy.deepcopy(saved_append_cache)
                clone_ms = (time.perf_counter() - t_clone) * 1000.0
                feed_tokens = tokens[len(saved_append_tokens) :]
                cached_prefix_tokens = len(saved_append_tokens)
                cache_mode = "append_clone"
            elif cache_trimmable and active_cache is not None:
                # Standard mlx-lm trimmable cache (Path A)
                target_prefix = max(0, min(group_common_len, len(tokens) - 1))
                t_trim = time.perf_counter()
                ok, new_off = safe_trim_combined(
                    active_cache, model_layers, target_prefix, draft_model
                )
                clone_ms = (time.perf_counter() - t_trim) * 1000.0
                if ok and new_off > 0 and new_off < len(tokens):
                    feed_tokens = tokens[new_off:]
                    cached_prefix_tokens = new_off
                    cache_mode = "trimmed"
                else:
                    active_cache = make_combined_cache(model, draft_model)
                    feed_tokens = tokens
                    cached_prefix_tokens = 0
                    cache_mode = "uncached_trim_failed"
            elif pinned_base_cache is not None and pinned_base_len > 0:
                # Hybrid / non-trimmable cache fallback via pinned Tier 1+2 snapshot clone (Path B)
                t_clone = time.perf_counter()
                active_cache = copy.deepcopy(pinned_base_cache)
                clone_ms = (time.perf_counter() - t_clone) * 1000.0
                feed_tokens = tokens[pinned_base_len:]
                cached_prefix_tokens = pinned_base_len
                cache_mode = "pinned_clone"
            else:
                active_cache = make_combined_cache(model, draft_model)
                feed_tokens = tokens
                cached_prefix_tokens = 0
                cache_mode = "uncached"

            stats = run_pause_generation(
                model=model,
                draft_model=draft_model,
                tokenizer=tokenizer,
                tokens_to_feed=feed_tokens,
                prompt_cache=active_cache,
                max_tokens=int(p["maxTokens"]),
                sampler=sampler,
                num_draft_tokens=args.num_draft_tokens,
                stop_on_single_newline=(args.mode == "base"),
            )
            if prefill_extra_ms > 0:
                if stats["ttft_ms"] is not None:
                    stats["ttft_ms"] = round(stats["ttft_ms"] + prefill_extra_ms, 2)
                stats["clause_ms"] = round(stats["clause_ms"] + prefill_extra_ms, 2)
                stats["total_ms"] = round(stats["total_ms"] + prefill_extra_ms, 2)
                # Recompute honest cold prompt_tps over the entire prompt
                if stats["ttft_ms"] and stats["ttft_ms"] > 0:
                    stats["prompt_tps"] = round(len(tokens) / (stats["ttft_ms"] / 1000.0), 1)
            if clone_ms > 0:
                stats["cache_prep_ms"] = round(clone_ms, 2)
                if stats["ttft_ms"] is not None:
                    stats["ttft_ms"] = round(stats["ttft_ms"] + clone_ms, 2)
                stats["clause_ms"] = round(stats["clause_ms"] + clone_ms, 2)
                stats["total_ms"] = round(stats["total_ms"] + clone_ms, 2)

            out["pauses"].append(
                {
                    "id": p["id"],
                    "group": group_name,
                    "postType": p["postType"],
                    "label": p.get("label", p["id"]),
                    "cold": is_cold,
                    "cache_mode": cache_mode,
                    "cached_prefix_tokens": cached_prefix_tokens,
                    "prefill_tokens": len(tokens) if is_cold else len(feed_tokens),
                    "prompt_tokens": len(tokens),
                    **stats,
                }
            )

            print(
                f"[{args.label}] {p['id']:16s} mode={cache_mode:12s} "
                f"prompt={len(tokens):4d} cached={cached_prefix_tokens:4d} prefill={len(tokens) if is_cold else len(feed_tokens):4d} "
                f"gen={stats['gen_tokens']:2d} ttft={stats['ttft_ms']}ms clause={stats['clause_ms']}ms "
                f"total={stats['total_ms']}ms tps={stats['gen_tps']} mem={stats['peak_mem_gb']}GB",
                flush=True,
            )

        del active_cache
        del pinned_base_cache
        del saved_append_cache
        mx.clear_cache()

    out["thinking_disabled_via"] = thinking_via_seen
    out["pinned_prefix_clone_supported"] = pinned_clone_supported
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--prompts", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--draft-model", default=None)
    parser.add_argument("--mode", choices=["instruct", "base"], default="instruct")
    parser.add_argument("--label", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--num-draft-tokens", type=int, default=4)
    args = parser.parse_args()

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    try:
        result = run_benchmark(args)
    except Exception as exc:
        print(f"[{args.label}] ERROR: {exc}", file=sys.stderr, flush=True)
        traceback.print_exc()
        result = {
            "label": args.label,
            "model": args.model,
            "draft_model": args.draft_model,
            "error": str(exc),
            "pauses": [],
        }
        out_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
        return 1

    out_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
