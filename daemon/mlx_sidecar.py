#!/usr/bin/env python3
"""Anvil-owned MLX inference sidecar with hybrid-cache cloning, cancel retention,
bounded prefill scratch, 1-token Metal warmup, and disk KV persistence."""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import sys
import threading
import time
import traceback
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urlparse

SPLIT_SENTINEL = "<<__ANVIL_PIN_SPLIT__>>"


def common_prefix_len(a: tuple[int, ...] | list[int], b: tuple[int, ...] | list[int]) -> int:
    limit = min(len(a), len(b))
    idx = 0
    while idx < limit and a[idx] == b[idx]:
        idx += 1
    return idx


def is_exact_prefix(prefix: tuple[int, ...], full: tuple[int, ...] | list[int]) -> bool:
    if len(prefix) > len(full):
        return False
    for i, tok in enumerate(prefix):
        if full[i] != tok:
            return False
    return True


def cache_offset(cache_list: Any) -> int:
    if not isinstance(cache_list, (list, tuple)):
        return 0
    for layer in cache_list:
        off = getattr(layer, "offset", None)
        if isinstance(off, int):
            return off
    return 0


class StopSequenceFilter:
    """Streaming stop-sequence filter that holds back partial-match suffixes."""

    def __init__(self, stop_sequences: Optional[list[str]] = None) -> None:
        self.stops = [s for s in (stop_sequences or []) if isinstance(s, str) and s]
        self._max_stop_len = max((len(s) for s in self.stops), default=0)
        self._buf = ""
        self.stopped = False
        self.matched_stop: Optional[str] = None

    def feed(self, chunk: str) -> str:
        if self.stopped or not chunk:
            return ""
        if not self.stops:
            return chunk

        self._buf += chunk
        earliest_idx: Optional[int] = None
        earliest_stop: Optional[str] = None
        for stop in self.stops:
            idx = self._buf.find(stop)
            if idx != -1 and (earliest_idx is None or idx < earliest_idx):
                earliest_idx = idx
                earliest_stop = stop

        if earliest_idx is not None:
            out = self._buf[:earliest_idx]
            self._buf = ""
            self.stopped = True
            self.matched_stop = earliest_stop
            return out

        # Hold back the longest suffix that is a prefix of any stop sequence.
        hold = 0
        max_check = min(len(self._buf), self._max_stop_len - 1)
        for length in range(max_check, 0, -1):
            tail = self._buf[-length:]
            if any(stop.startswith(tail) for stop in self.stops):
                hold = length
                break

        if hold == 0:
            out = self._buf
            self._buf = ""
            return out

        emit_len = len(self._buf) - hold
        if emit_len <= 0:
            return ""
        out = self._buf[:emit_len]
        self._buf = self._buf[emit_len:]
        return out

    def flush(self) -> str:
        if self.stopped or not self._buf:
            self._buf = ""
            return ""
        out = self._buf
        self._buf = ""
        return out


@dataclass
class CacheEntry:
    tokens: tuple[int, ...]
    cache: Any
    pinned: bool
    last_used: float


class DiskPromptCache:
    """Atomic .safetensors LRU disk persistence for Tier 1+2 KV caches."""

    def __init__(
        self,
        cache_dir: Optional[str | Path],
        *,
        model_id: str,
        max_bytes: int,
        min_tokens: int,
        save_fn: Callable[[str, Any, dict[str, str]], None],
        load_fn: Callable[[str], Any],
    ) -> None:
        self.dir = Path(cache_dir) if cache_dir else None
        self.model_id = model_id
        self.max_bytes = max(0, max_bytes)
        self.min_tokens = max(0, min_tokens)
        self._save_fn = save_fn
        self._load_fn = load_fn
        if self.dir is not None:
            try:
                self.dir.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                print(f"[anvil-mlx] WARN: could not create cache dir {self.dir}: {exc}", file=sys.stderr, flush=True)
                self.dir = None

    def key_for(self, tokens: tuple[int, ...]) -> str:
        h = hashlib.sha256()
        h.update(b"v1|")
        h.update(self.model_id.encode("utf-8"))
        h.update(b"|")
        h.update(",".join(map(str, tokens)).encode("ascii"))
        return h.hexdigest()[:24]

    def path_for(self, tokens: tuple[int, ...]) -> Optional[Path]:
        if self.dir is None:
            return None
        return self.dir / f"{self.key_for(tokens)}.safetensors"

    def exists(self, tokens: tuple[int, ...]) -> bool:
        p = self.path_for(tokens)
        return p is not None and p.is_file()

    def load(self, tokens: tuple[int, ...]) -> Optional[Any]:
        p = self.path_for(tokens)
        if p is None or not p.is_file():
            return None
        try:
            cache = self._load_fn(str(p))
            try:
                os.utime(p, None)
            except OSError:
                pass
            return cache
        except Exception as exc:
            print(f"[anvil-mlx] WARN: failed loading disk KV cache {p.name}: {exc}", file=sys.stderr, flush=True)
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
            return None

    def save(self, tokens: tuple[int, ...], cache: Any) -> bool:
        if self.dir is None or self.max_bytes <= 0 or len(tokens) < self.min_tokens:
            return False
        dest = self.path_for(tokens)
        if dest is None or dest.is_file():
            return False
        tmp = self.dir / f".{dest.stem}.{os.getpid()}.{threading.get_ident()}.tmp.safetensors"
        try:
            self._save_fn(
                str(tmp),
                cache,
                {
                    "model_id": self.model_id,
                    "token_count": str(len(tokens)),
                    "key": dest.stem,
                },
            )
            os.replace(tmp, dest)
            self.evict_if_needed()
            return True
        except Exception as exc:
            print(f"[anvil-mlx] WARN: failed saving disk KV cache {dest.name}: {exc}", file=sys.stderr, flush=True)
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            return False

    def evict_if_needed(self) -> int:
        if self.dir is None or not self.dir.is_dir():
            return 0
        files: list[tuple[float, int, Path]] = []
        total = 0
        try:
            for p in self.dir.glob("*.safetensors"):
                try:
                    st = p.stat()
                except OSError:
                    continue
                files.append((st.st_mtime, st.st_size, p))
                total += st.st_size
        except OSError:
            return 0
        if total <= self.max_bytes:
            return 0
        files.sort(key=lambda item: item[0])  # oldest first
        removed = 0
        for _mtime, size, path in files:
            if total <= self.max_bytes:
                break
            try:
                path.unlink(missing_ok=True)
                total -= size
                removed += 1
            except OSError:
                continue
        return removed


class PrefixCacheManager:
    """Manages pinned Tier 1+2 and unpinned cursor-tail KV snapshots.

    Stored caches are NEVER mutated by decode: callers always receive a clone.
    """

    def __init__(
        self,
        *,
        is_trimmable: bool,
        make_cache: Callable[[], Any],
        clone_cache: Callable[[Any], Any] = copy.deepcopy,
        trim_cache: Optional[Callable[[Any, int], Any]] = None,
        eval_cache: Optional[Callable[[Any], None]] = None,
        prefill_fn: Optional[Callable[[list[int], Any], None]] = None,
        warm_decode_fn: Optional[Callable[[list[int], Any], None]] = None,
        disk_cache: Optional[DiskPromptCache] = None,
        max_ram_caches: int = 4,
        prefill_step_size: int = 512,
        warm_min_tokens: int = 8192,
        warm_bucket_size: int = 16384,
    ) -> None:
        self.is_trimmable = is_trimmable
        self._make_cache = make_cache
        self._clone_cache = clone_cache
        self._trim_cache = trim_cache
        self._eval_cache = eval_cache
        self._prefill_fn = prefill_fn
        self._warm_decode_fn = warm_decode_fn
        self.disk_cache = disk_cache
        self.max_ram_caches = max(1, max_ram_caches)
        self.prefill_step_size = max(1, prefill_step_size)
        self.warm_min_tokens = max(1, warm_min_tokens)
        self.warm_bucket_size = max(1, warm_bucket_size)
        self._entries: list[CacheEntry] = []
        self._warmed_buckets: set[int] = set()

    def count(self) -> int:
        return len(self._entries)

    def _now(self) -> float:
        return time.monotonic()

    def _find_exact(self, tokens: tuple[int, ...]) -> Optional[CacheEntry]:
        for entry in self._entries:
            if entry.tokens == tokens:
                entry.last_used = self._now()
                return entry
        return None

    def put(self, tokens: tuple[int, ...] | list[int], cache: Any, *, pinned: bool = False) -> None:
        key = tuple(tokens)
        if not key:
            return
        now = self._now()
        for entry in self._entries:
            if entry.tokens == key:
                entry.cache = cache
                entry.pinned = entry.pinned or pinned
                entry.last_used = now
                return
        self._entries.append(CacheEntry(tokens=key, cache=cache, pinned=pinned, last_used=now))
        self._evict()

    def _evict(self) -> None:
        while len(self._entries) > self.max_ram_caches:
            unpinned = [e for e in self._entries if not e.pinned]
            pool = unpinned if unpinned else self._entries
            victim = min(pool, key=lambda e: e.last_used)
            self._entries.remove(victim)

    def find_best(self, prompt_tokens: list[int]) -> tuple[Any, int, str]:
        """Return (cloned_cache, matched_len, mode) leaving >= 1 token to feed."""
        if len(prompt_tokens) <= 1 or not self._entries:
            return self._make_cache(), 0, "fresh"

        max_len = len(prompt_tokens) - 1
        target = prompt_tokens[:max_len]

        if self.is_trimmable and self._trim_cache is not None:
            best_entry: Optional[CacheEntry] = None
            best_lcp = 0
            for entry in self._entries:
                lcp = common_prefix_len(entry.tokens, target)
                if lcp > best_lcp or (
                    lcp == best_lcp
                    and best_entry is not None
                    and len(entry.tokens) < len(best_entry.tokens)
                ):
                    best_lcp = lcp
                    best_entry = entry
            if best_entry is not None and best_lcp > 0:
                best_entry.last_used = self._now()
                cloned = self._clone_cache(best_entry.cache)
                if len(best_entry.tokens) > best_lcp:
                    self._trim_cache(cloned, len(best_entry.tokens) - best_lcp)
                    return cloned, best_lcp, "trimmed"
                return cloned, best_lcp, "exact_clone"
            return self._make_cache(), 0, "fresh"

        # Non-trimmable hybrid caches require an exact prefix match.
        best_exact: Optional[CacheEntry] = None
        for entry in self._entries:
            if len(entry.tokens) <= max_len and is_exact_prefix(entry.tokens, target):
                if best_exact is None or len(entry.tokens) > len(best_exact.tokens):
                    best_exact = entry
        if best_exact is not None:
            best_exact.last_used = self._now()
            mode = "pinned_clone" if best_exact.pinned else "append_clone"
            return self._clone_cache(best_exact.cache), len(best_exact.tokens), mode
        return self._make_cache(), 0, "fresh"

    def prefill_chunks(
        self,
        tokens: list[int],
        cache: Any,
        *,
        cancel_event: Optional[threading.Event] = None,
        step_size: Optional[int] = None,
    ) -> tuple[int, bool]:
        """Prefill tokens in bounded chunks. Returns (tokens_done, cancelled)."""
        if not tokens:
            return 0, False
        assert self._prefill_fn is not None
        step = max(1, step_size or self.prefill_step_size)
        done = 0
        total = len(tokens)
        while done < total:
            if cancel_event is not None and cancel_event.is_set():
                return done, True
            chunk = tokens[done : done + step]
            self._prefill_fn(chunk, cache)
            if self._eval_cache is not None:
                self._eval_cache(cache)
            done += len(chunk)
        return done, False

    def _maybe_warm_kernels(self, tokens: tuple[int, ...], cache: Any) -> None:
        if (
            self._warm_decode_fn is None
            or len(tokens) < self.warm_min_tokens
            or not tokens
        ):
            return
        bucket = len(tokens) // self.warm_bucket_size
        if bucket in self._warmed_buckets:
            return
        try:
            scratch = self._clone_cache(cache)
            self._warm_decode_fn([tokens[-1]], scratch)
            del scratch
            self._warmed_buckets.add(bucket)
        except Exception as exc:
            print(f"[anvil-mlx] WARN: kernel warmup skipped: {exc}", file=sys.stderr, flush=True)

    def ensure_pinned(
        self,
        pinned_tokens: list[int],
        *,
        cancel_event: Optional[threading.Event] = None,
    ) -> tuple[str, int, bool]:
        """Ensure pinned_tokens exists in RAM (and disk if eligible).

        Returns (source, completed_tokens, cancelled).
        source is one of: 'ram', 'disk', 'prefilled', 'cancelled'.
        """
        key = tuple(pinned_tokens)
        if not key:
            return "ram", 0, False

        existing = self._find_exact(key)
        if existing is not None:
            existing.pinned = True
            return "ram", len(key), False

        if self.disk_cache is not None:
            loaded = self.disk_cache.load(key)
            if loaded is not None:
                self.put(key, loaded, pinned=True)
                self._maybe_warm_kernels(key, loaded)
                return "disk", len(key), False

        # Start from the best existing prefix if possible.
        cache, matched, _mode = self.find_best(list(key) + [0])
        rest = list(key[matched:])
        done, cancelled = self.prefill_chunks(rest, cache, cancel_event=cancel_event)
        completed = matched + done
        if cancelled:
            if completed >= self.prefill_step_size:
                self.put(key[:completed], cache, pinned=False)
            return "cancelled", completed, True

        self.put(key, cache, pinned=True)
        self._maybe_warm_kernels(key, cache)
        if self.disk_cache is not None:
            self.disk_cache.save(key, cache)
        return "prefilled", len(key), False

    def prepare_for_generation(
        self,
        prompt_tokens: list[int],
        *,
        pinned_tokens: Optional[list[int]] = None,
        cancel_event: Optional[threading.Event] = None,
    ) -> tuple[Optional[Any], list[int], int, str, bool]:
        """Prepare a clean decode clone leaving prompt_tokens[-1:] to feed.

        Returns (decode_cache, tail_tokens, cached_prefix_len, mode, cancelled).
        The cached pre-decode snapshot is NEVER mutated during generation.
        """
        if not prompt_tokens:
            return None, [], 0, "fresh", False

        max_pre = len(prompt_tokens) - 1
        pinned_mode: Optional[str] = None
        if (
            pinned_tokens
            and 0 < len(pinned_tokens) <= max_pre
            and is_exact_prefix(tuple(pinned_tokens), prompt_tokens)
        ):
            src, _done, cancelled = self.ensure_pinned(
                pinned_tokens, cancel_event=cancel_event
            )
            if cancelled:
                return None, [], 0, "cancelled", True
            if src in ("disk", "prefilled"):
                pinned_mode = src

        base_cache, matched, mode = self.find_best(prompt_tokens)
        if pinned_mode and matched == len(pinned_tokens or ()):
            mode = f"pinned_{pinned_mode}"

        if max_pre > matched:
            rest = prompt_tokens[matched:max_pre]
            done, cancelled = self.prefill_chunks(
                rest, base_cache, cancel_event=cancel_event
            )
            if cancelled:
                completed = matched + done
                if completed >= self.prefill_step_size and completed > matched:
                    self.put(prompt_tokens[:completed], base_cache, pinned=False)
                return None, [], completed, "cancelled", True
            # Snapshot pre-decode state so subsequent keystrokes/rejections keep it.
            self.put(prompt_tokens[:max_pre], base_cache, pinned=False)
            decode_cache = self._clone_cache(base_cache)
        else:
            # base_cache is already a fresh clone from find_best().
            decode_cache = base_cache

        tail_tokens = [prompt_tokens[-1]]
        return decode_cache, tail_tokens, max_pre if max_pre > matched else matched, mode, False


def _encode_text(tokenizer: Any, text: str) -> list[int]:
    bos = getattr(tokenizer, "bos_token", None)
    add_special = bos is None or not text.startswith(bos)
    return list(tokenizer.encode(text, add_special_tokens=add_special))


def _render_chat(
    tokenizer: Any,
    messages: list[dict[str, Any]],
    *,
    chat_template_kwargs: Optional[dict[str, Any]] = None,
    tools: Optional[list[dict[str, Any]]] = None,
) -> tuple[str, Optional[str]]:
    """Render chat messages and return (full_prompt, system_head_for_pinning)."""
    kwargs: dict[str, Any] = {
        "tokenize": False,
        "add_generation_prompt": True,
    }
    if tools:
        kwargs["tools"] = tools
    if chat_template_kwargs:
        kwargs.update(chat_template_kwargs)

    def apply(msgs: list[dict[str, Any]]) -> str:
        try:
            return tokenizer.apply_chat_template(msgs, **kwargs)
        except TypeError:
            # Drop optional kwargs if the tokenizer template doesn't accept them.
            minimal = {
                k: v for k, v in kwargs.items() if k in ("tokenize", "add_generation_prompt")
            }
            return tokenizer.apply_chat_template(msgs, **minimal)

    try:
        rendered = apply(messages)
    except Exception:
        # Merge system prompt into the first user turn for templates without system role.
        if messages and messages[0].get("role") == "system":
            sys_text = str(messages[0].get("content", ""))
            rest = [dict(m) for m in messages[1:]]
            if rest and rest[0].get("role") == "user":
                rest[0]["content"] = f"{sys_text}\n\n{rest[0].get('content', '')}"
            else:
                rest.insert(0, {"role": "user", "content": sys_text})
            return apply(rest), None
        raise

    system_head: Optional[str] = None
    if len(messages) >= 2 and messages[0].get("role") == "system":
        try:
            probe_msgs = [messages[0], {"role": "user", "content": SPLIT_SENTINEL}]
            probe = apply(probe_msgs)
            if SPLIT_SENTINEL in probe:
                candidate = probe.split(SPLIT_SENTINEL, 1)[0]
                if candidate and rendered.startswith(candidate):
                    system_head = candidate
        except Exception:
            system_head = None

    return rendered, system_head


class SidecarEngine:
    """Thread-safe MLX model runtime with preemptive cancellation and SSE support."""

    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.model_id: str = args.model
        self.ready_event = threading.Event()
        self.load_error: Optional[str] = None
        self.cache_layer_types: list[str] = []
        self.is_trimmable = False

        self.mx: Any = None
        self.model: Any = None
        self.tokenizer: Any = None
        self.stream_generate: Any = None
        self.make_sampler: Any = None
        self.cache_mgr: Optional[PrefixCacheManager] = None

        self._gpu_lock = threading.Lock()
        self._cancel_lock = threading.Lock()
        self._active_cancel: Optional[threading.Event] = None

    def start_loading(self) -> None:
        thread = threading.Thread(target=self._load_worker, daemon=True)
        thread.start()

    def _load_worker(self) -> None:
        try:
            import importlib

            import mlx.core as mx
            import mlx_lm
            from mlx_lm.models.cache import (
                can_trim_prompt_cache,
                load_prompt_cache,
                make_prompt_cache,
                save_prompt_cache,
                trim_prompt_cache,
            )
            from mlx_lm.sample_utils import make_sampler

            stream_generate = importlib.import_module("mlx_lm.generate").stream_generate

            print(f"[anvil-mlx] Loading model {self.model_id}…", file=sys.stderr, flush=True)
            t0 = time.perf_counter()
            model, tokenizer = mlx_lm.load(self.model_id)
            load_ms = (time.perf_counter() - t0) * 1000.0

            probe_cache = make_prompt_cache(model)
            layer_types = sorted({type(c).__name__ for c in probe_cache})
            trimmable = bool(
                can_trim_prompt_cache(probe_cache)
                and all(t == "KVCache" for t in layer_types)
            )
            del probe_cache

            self.mx = mx
            self.model = model
            self.tokenizer = tokenizer
            self.stream_generate = stream_generate
            self.make_sampler = make_sampler
            self.cache_layer_types = layer_types
            self.is_trimmable = trimmable

            def prefill_fn(chunk: list[int], cache: Any) -> None:
                arr = mx.array(chunk, dtype=mx.uint32)
                model(arr[None], cache=cache)

            def eval_cache(cache: Any) -> None:
                mx.eval([c.state for c in cache])

            def warm_decode(last_token: list[int], scratch: Any) -> None:
                sampler = make_sampler(temp=0.0)
                for _ in stream_generate(
                    model, tokenizer, last_token, max_tokens=1, sampler=sampler, prompt_cache=scratch
                ):
                    pass

            disk_cache = (
                DiskPromptCache(
                    self.args.cache_dir,
                    model_id=self.model_id,
                    max_bytes=int(self.args.max_disk_cache_gb * 1e9),
                    min_tokens=self.args.disk_cache_min_tokens,
                    save_fn=save_prompt_cache,
                    load_fn=load_prompt_cache,
                )
                if self.args.cache_dir
                else None
            )

            self.cache_mgr = PrefixCacheManager(
                is_trimmable=trimmable,
                make_cache=lambda: make_prompt_cache(model),
                clone_cache=copy.deepcopy,
                trim_cache=trim_prompt_cache if trimmable else None,
                eval_cache=eval_cache,
                prefill_fn=prefill_fn,
                warm_decode_fn=warm_decode,
                disk_cache=disk_cache,
                max_ram_caches=self.args.max_ram_caches,
                prefill_step_size=self.args.prefill_step_size,
            )

            self.ready_event.set()
            print(
                f"[anvil-mlx] Ready {self.model_id} in {load_ms:.0f}ms "
                f"(layers={layer_types}, trimmable={trimmable}, "
                f"prefill_step_size={self.args.prefill_step_size})",
                file=sys.stderr,
                flush=True,
            )
        except Exception as exc:
            self.load_error = f"{type(exc).__name__}: {exc}"
            print(f"[anvil-mlx] Fatal load error: {self.load_error}", file=sys.stderr, flush=True)
            traceback.print_exc(file=sys.stderr)
            os._exit(1)

    def _begin_cancel_token(self) -> threading.Event:
        ev = threading.Event()
        with self._cancel_lock:
            if self._active_cancel is not None:
                self._active_cancel.set()
            self._active_cancel = ev
        return ev

    def _clear_cancel_token(self, ev: threading.Event) -> None:
        with self._cancel_lock:
            if self._active_cancel is ev:
                self._active_cancel = None

    def health_payload(self) -> dict[str, Any]:
        return {
            "ok": True,
            "ready": self.ready_event.is_set(),
            "model": self.model_id,
            "sidecar": "anvil",
            "cache_layers": self.cache_layer_types,
            "trimmable": self.is_trimmable,
            "ram_caches": self.cache_mgr.count() if self.cache_mgr else 0,
            "prefill_step_size": self.args.prefill_step_size,
            "cache_dir": str(self.args.cache_dir) if self.args.cache_dir else None,
        }

    def warm_prefix(
        self,
        *,
        prompt: Optional[str] = None,
        messages: Optional[list[dict[str, Any]]] = None,
        chat_template_kwargs: Optional[dict[str, Any]] = None,
        tools: Optional[list[dict[str, Any]]] = None,
    ) -> dict[str, Any]:
        if not self.ready_event.is_set() or self.cache_mgr is None:
            return {"ok": False, "error": "model_not_ready"}

        if messages:
            text, sys_head = _render_chat(
                self.tokenizer,
                messages,
                chat_template_kwargs=chat_template_kwargs,
                tools=tools,
            )
            tokens = _encode_text(self.tokenizer, sys_head or text)
        elif prompt:
            tokens = _encode_text(self.tokenizer, prompt)
        else:
            return {"ok": False, "error": "empty_prefix"}

        if not tokens:
            return {"ok": False, "error": "empty_tokens"}

        cancel = self._begin_cancel_token()
        t0 = time.perf_counter()
        try:
            with self._gpu_lock:
                if cancel.is_set():
                    return {"ok": False, "cancelled": True}
                source, done, cancelled = self.cache_mgr.ensure_pinned(
                    tokens, cancel_event=cancel
                )
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            if cancelled:
                return {"ok": False, "cancelled": True, "tokens": done}
            return {
                "ok": True,
                "tokens": len(tokens),
                "source": source,
                "prefill_ms": round(elapsed_ms, 1),
            }
        finally:
            self._clear_cancel_token(cancel)

    def run_generation(
        self,
        *,
        prompt_tokens: list[int],
        pinned_tokens: Optional[list[int]],
        max_tokens: int,
        temperature: float,
        top_p: float,
        stop_sequences: list[str],
        cancel_event: threading.Event,
        on_delta: Callable[[str], None],
    ) -> dict[str, Any]:
        assert self.cache_mgr is not None
        t0 = time.perf_counter()
        stop_filter = StopSequenceFilter(stop_sequences)
        gen_tokens = 0
        finish_reason = "stop"
        cached_prefix_len = 0
        cache_mode = "fresh"

        with self._gpu_lock:
            if cancel_event.is_set():
                return {
                    "prompt_tokens": len(prompt_tokens),
                    "cached_tokens": 0,
                    "completion_tokens": 0,
                    "finish_reason": "cancelled",
                    "cache_mode": "cancelled",
                    "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
                }

            decode_cache, tail_tokens, cached_prefix_len, cache_mode, cancelled = (
                self.cache_mgr.prepare_for_generation(
                    prompt_tokens,
                    pinned_tokens=pinned_tokens,
                    cancel_event=cancel_event,
                )
            )
            if cancelled or decode_cache is None:
                return {
                    "prompt_tokens": len(prompt_tokens),
                    "cached_tokens": cached_prefix_len,
                    "completion_tokens": 0,
                    "finish_reason": "cancelled",
                    "cache_mode": "cancelled",
                    "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
                }

            sampler = self.make_sampler(
                temp=max(0.0, float(temperature)),
                top_p=float(top_p) if 0.0 < float(top_p) <= 1.0 else 1.0,
            )

            try:
                for resp in self.stream_generate(
                    self.model,
                    self.tokenizer,
                    tail_tokens,
                    max_tokens=max_tokens,
                    sampler=sampler,
                    prompt_cache=decode_cache,
                ):
                    if cancel_event.is_set():
                        finish_reason = "cancelled"
                        break
                    gen_tokens = resp.generation_tokens
                    if resp.text:
                        safe = stop_filter.feed(resp.text)
                        if safe:
                            on_delta(safe)
                        if stop_filter.stopped:
                            finish_reason = "stop"
                            break
                    if resp.finish_reason is not None:
                        finish_reason = str(resp.finish_reason)
                if not stop_filter.stopped and finish_reason != "cancelled":
                    tail = stop_filter.flush()
                    if tail:
                        on_delta(tail)
            finally:
                del decode_cache

        return {
            "prompt_tokens": len(prompt_tokens),
            "cached_tokens": cached_prefix_len,
            "completion_tokens": gen_tokens,
            "finish_reason": finish_reason,
            "cache_mode": cache_mode,
            "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
        }


def make_handler(engine: SidecarEngine) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            # Keep stderr clean so MlxManager only sees meaningful status/error lines.
            return

        def _send_json(
            self,
            status: int,
            payload: dict[str, Any],
            extra_headers: Optional[dict[str, str]] = None,
        ) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def _start_sse(self, extra_headers: Optional[dict[str, str]] = None) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()

        def _write_sse(self, data: str | dict[str, Any], cancel_event: threading.Event) -> bool:
            chunk = data if isinstance(data, str) else json.dumps(data)
            try:
                self.wfile.write(f"data: {chunk}\n\n".encode("utf-8"))
                self.wfile.flush()
                return True
            except (BrokenPipeError, ConnectionResetError, OSError):
                cancel_event.set()
                return False

        def do_GET(self) -> None:
            path = urlparse(self.path).path
            if path == "/health":
                self._send_json(200, engine.health_payload())
                return
            if path == "/v1/models":
                self._send_json(
                    200,
                    {
                        "object": "list",
                        "data": [
                            {
                                "id": engine.model_id,
                                "object": "model",
                                "created": int(time.time()),
                                "owned_by": "anvil-mlx",
                            }
                        ],
                    },
                )
                return
            self._send_json(404, {"error": {"message": f"Not found: {path}"}})

        def do_POST(self) -> None:
            path = urlparse(self.path).path
            if path == "/anvil/warm-prefix":
                try:
                    body = self._read_json()
                    res = engine.warm_prefix(
                        prompt=body.get("prompt"),
                        messages=body.get("messages"),
                        chat_template_kwargs=body.get("chat_template_kwargs"),
                        tools=body.get("tools"),
                    )
                    self._send_json(200 if res.get("ok") else 503 if res.get("error") == "model_not_ready" else 200, res)
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})
                return

            if path not in ("/v1/completions", "/v1/chat/completions"):
                self._send_json(404, {"error": {"message": f"Not found: {path}"}})
                return

            if not engine.ready_event.is_set():
                self._send_json(503, {"error": {"message": "Model is still loading."}})
                return

            try:
                body = self._read_json()
            except Exception as exc:
                self._send_json(400, {"error": {"message": f"Invalid JSON: {exc}"}})
                return

            is_chat = path == "/v1/chat/completions"
            max_tokens = int(body.get("max_tokens") or body.get("max_completion_tokens") or 256)
            temperature = float(body.get("temperature", 0.2))
            top_p = float(body.get("top_p", 1.0))
            stream = bool(body.get("stream", False))
            raw_stop = body.get("stop")
            if isinstance(raw_stop, str):
                stop_sequences = [raw_stop]
            elif isinstance(raw_stop, list):
                stop_sequences = [s for s in raw_stop if isinstance(s, str)]
            else:
                stop_sequences = []

            try:
                if is_chat:
                    messages = body.get("messages") or []
                    prompt_text, sys_head = _render_chat(
                        engine.tokenizer,
                        messages,
                        chat_template_kwargs=body.get("chat_template_kwargs"),
                        tools=body.get("tools"),
                    )
                    prompt_tokens = _encode_text(engine.tokenizer, prompt_text)
                    pinned_tokens: Optional[list[int]] = None
                    if sys_head:
                        cand = _encode_text(engine.tokenizer, sys_head)
                        if 128 <= len(cand) < len(prompt_tokens) and is_exact_prefix(tuple(cand), prompt_tokens):
                            pinned_tokens = cand
                else:
                    prompt_text = str(body.get("prompt") or "")
                    prompt_tokens = _encode_text(engine.tokenizer, prompt_text)
                    pinned_tokens = None
                    pinned_header = self.headers.get("X-Anvil-Pinned-Prefix-Chars")
                    if pinned_header:
                        try:
                            pinned_chars = int(pinned_header.strip())
                            if 0 < pinned_chars < len(prompt_text):
                                cand = _encode_text(engine.tokenizer, prompt_text[:pinned_chars])
                                if 0 < len(cand) < len(prompt_tokens) and is_exact_prefix(tuple(cand), prompt_tokens):
                                    pinned_tokens = cand
                        except ValueError:
                            pass
            except Exception as exc:
                self._send_json(400, {"error": {"message": f"Prompt error: {exc}"}})
                return

            if not prompt_tokens:
                prompt_tokens = _encode_text(engine.tokenizer, " ")

            cancel_event = engine._begin_cancel_token()
            req_id = f"anvil-{int(time.time() * 1000)}"
            created = int(time.time())
            model_name = str(body.get("model") or engine.model_id)

            try:
                if stream:
                    self._start_sse()
                    chunks_written = 0

                    def emit_delta(text: str) -> None:
                        nonlocal chunks_written
                        if is_chat:
                            payload = {
                                "id": req_id,
                                "object": "chat.completion.chunk",
                                "created": created,
                                "model": model_name,
                                "choices": [
                                    {"index": 0, "delta": {"content": text}, "finish_reason": None}
                                ],
                            }
                        else:
                            payload = {
                                "id": req_id,
                                "object": "text_completion",
                                "created": created,
                                "model": model_name,
                                "choices": [
                                    {"index": 0, "text": text, "finish_reason": None}
                                ],
                            }
                        if self._write_sse(payload, cancel_event):
                            chunks_written += 1

                    stats = engine.run_generation(
                        prompt_tokens=prompt_tokens,
                        pinned_tokens=pinned_tokens,
                        max_tokens=max_tokens,
                        temperature=temperature,
                        top_p=top_p,
                        stop_sequences=stop_sequences,
                        cancel_event=cancel_event,
                        on_delta=emit_delta,
                    )

                    if stats["finish_reason"] != "cancelled":
                        usage = {
                            "prompt_tokens": stats["prompt_tokens"],
                            "completion_tokens": stats["completion_tokens"],
                            "total_tokens": stats["prompt_tokens"] + stats["completion_tokens"],
                            "prompt_tokens_details": {
                                "cached_tokens": stats["cached_tokens"],
                            },
                        }
                        if is_chat:
                            final_payload = {
                                "id": req_id,
                                "object": "chat.completion.chunk",
                                "created": created,
                                "model": model_name,
                                "choices": [
                                    {
                                        "index": 0,
                                        "delta": {},
                                        "finish_reason": stats["finish_reason"],
                                    }
                                ],
                                "usage": usage,
                            }
                        else:
                            final_payload = {
                                "id": req_id,
                                "object": "text_completion",
                                "created": created,
                                "model": model_name,
                                "choices": [
                                    {
                                        "index": 0,
                                        "text": "",
                                        "finish_reason": stats["finish_reason"],
                                    }
                                ],
                                "usage": usage,
                            }
                        self._write_sse(final_payload, cancel_event)
                        self._write_sse("[DONE]", cancel_event)
                    return

                parts: list[str] = []
                stats = engine.run_generation(
                    prompt_tokens=prompt_tokens,
                    pinned_tokens=pinned_tokens,
                    max_tokens=max_tokens,
                    temperature=temperature,
                    top_p=top_p,
                    stop_sequences=stop_sequences,
                    cancel_event=cancel_event,
                    on_delta=parts.append,
                )
                full_text = "".join(parts)
                usage = {
                    "prompt_tokens": stats["prompt_tokens"],
                    "completion_tokens": stats["completion_tokens"],
                    "total_tokens": stats["prompt_tokens"] + stats["completion_tokens"],
                    "prompt_tokens_details": {
                        "cached_tokens": stats["cached_tokens"],
                    },
                }
                headers = {
                    "X-Anvil-Cache-Mode": str(stats["cache_mode"]),
                    "X-Anvil-Cached-Tokens": str(stats["cached_tokens"]),
                }
                if is_chat:
                    self._send_json(
                        200,
                        {
                            "id": req_id,
                            "object": "chat.completion",
                            "created": created,
                            "model": model_name,
                            "choices": [
                                {
                                    "index": 0,
                                    "message": {"role": "assistant", "content": full_text},
                                    "finish_reason": stats["finish_reason"],
                                }
                            ],
                            "usage": usage,
                        },
                        extra_headers=headers,
                    )
                else:
                    self._send_json(
                        200,
                        {
                            "id": req_id,
                            "object": "text_completion",
                            "created": created,
                            "model": model_name,
                            "choices": [
                                {
                                    "index": 0,
                                    "text": full_text,
                                    "finish_reason": stats["finish_reason"],
                                }
                            ],
                            "usage": usage,
                        },
                        extra_headers=headers,
                    )
            except Exception as exc:
                traceback.print_exc(file=sys.stderr)
                if not stream:
                    self._send_json(500, {"error": {"message": str(exc)}})
            finally:
                engine._clear_cancel_token(cancel_event)

    return Handler


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Anvil MLX inference sidecar")
    parser.add_argument("--model", required=True)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=42425)
    parser.add_argument("--prefill-step-size", type=int, default=512)
    parser.add_argument("--cache-dir", default=None)
    parser.add_argument("--max-ram-caches", type=int, default=4)
    parser.add_argument("--max-disk-cache-gb", type=float, default=4.0)
    parser.add_argument("--disk-cache-min-tokens", type=int, default=2048)
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = parse_args(argv)
    engine = SidecarEngine(args)
    httpd = ThreadingHTTPServer((args.host, args.port), make_handler(engine))
    httpd.daemon_threads = True
    print(
        f"[anvil-mlx] Listening on http://{args.host}:{args.port} for {args.model}",
        file=sys.stderr,
        flush=True,
    )
    engine.start_loading()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
