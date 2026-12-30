"""Zero-GPU unit tests for daemon/mlx_sidecar.py."""

from __future__ import annotations

import copy
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "daemon"))

import mlx_sidecar  # noqa: E402
from mlx_sidecar import (  # noqa: E402
    DiskPromptCache,
    PrefixCacheManager,
    StopSequenceFilter,
)


class FakeCache:
    """Minimal pure-Python cache mimicking hybrid/trimmable KV state."""

    def __init__(self, tokens: list[int] | None = None, mutated: int = 0) -> None:
        self.tokens = list(tokens or [])
        self.mutated = mutated

    @property
    def offset(self) -> int:
        return len(self.tokens)


class TestStopSequenceFilter(unittest.TestCase):
    def test_single_newline_across_chunks(self) -> None:
        f = StopSequenceFilter(["\n"])
        self.assertEqual(f.feed("hello "), "hello ")
        self.assertEqual(f.feed("world\nignored"), "world")
        self.assertTrue(f.stopped)
        self.assertEqual(f.matched_stop, "\n")
        self.assertEqual(f.feed("more"), "")
        self.assertEqual(f.flush(), "")

    def test_double_newline_partial_holdback(self) -> None:
        f = StopSequenceFilter(["\n\n"])
        self.assertEqual(f.feed("line one\n"), "line one")
        self.assertFalse(f.stopped)
        self.assertEqual(f.feed("line two"), "line one\nline two"[len("line one") :])
        self.assertEqual(f.feed("\n"), "")
        self.assertEqual(f.feed("\nextra"), "")
        self.assertTrue(f.stopped)
        self.assertEqual(f.matched_stop, "\n\n")

    def test_flush_emits_held_tail_on_natural_stop(self) -> None:
        f = StopSequenceFilter(["\n\n", "<|end|>"])
        self.assertEqual(f.feed("abc<|"), "abc")
        self.assertEqual(f.flush(), "<|")


class TestPrefixCacheManager(unittest.TestCase):
    def test_hybrid_pinned_and_append_clone_never_mutate_cached_state(self) -> None:
        prefilled: list[list[int]] = []
        warmed: list[list[int]] = []

        def prefill_fn(chunk: list[int], cache: FakeCache) -> None:
            prefilled.append(list(chunk))
            cache.tokens.extend(chunk)

        def warm_fn(last_tok: list[int], cache: FakeCache) -> None:
            warmed.append(list(last_tok))
            cache.tokens.extend(last_tok)

        mgr = PrefixCacheManager(
            is_trimmable=False,
            make_cache=FakeCache,
            clone_cache=copy.deepcopy,
            prefill_fn=prefill_fn,
            warm_decode_fn=warm_fn,
            max_ram_caches=3,
            prefill_step_size=4,
            warm_min_tokens=6,
            warm_bucket_size=16,
        )

        # 1. Cold prompt with pinned prefix [1..6]
        prompt1 = [1, 2, 3, 4, 5, 6, 7, 8, 9]
        pinned = [1, 2, 3, 4, 5, 6]
        decode1, tail1, cached1, mode1, cancelled1 = mgr.prepare_for_generation(
            prompt1, pinned_tokens=pinned
        )
        self.assertFalse(cancelled1)
        self.assertEqual(tail1, [9])
        self.assertEqual(cached1, 8)
        self.assertEqual(mode1, "pinned_prefilled")
        self.assertEqual(warmed, [[6]])  # 1-token warmup ran once on throwaway clone
        # Simulate decode mutating decode1
        decode1.tokens.extend([99, 100])
        decode1.mutated += 1

        # 2. Pure-append follow-up: should hit append_clone on [1..8] and feed only [9, 10]
        prefilled.clear()
        prompt2 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
        decode2, tail2, cached2, mode2, cancelled2 = mgr.prepare_for_generation(
            prompt2, pinned_tokens=pinned
        )
        self.assertFalse(cancelled2)
        self.assertEqual(mode2, "append_clone")
        self.assertEqual(tail2, [11])
        self.assertEqual(cached2, 10)
        self.assertEqual(prefilled, [[9, 10]])
        # Verify mutation from decode1 never leaked into stored cache
        self.assertEqual(decode2.mutated, 0)
        self.assertEqual(decode2.tokens, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

        # 3. Divergent prompt after rejected ghost text / edit: falls back to pinned_clone [1..6]
        prefilled.clear()
        prompt3 = [1, 2, 3, 4, 5, 6, 42, 43, 44]
        decode3, tail3, cached3, mode3, cancelled3 = mgr.prepare_for_generation(
            prompt3, pinned_tokens=pinned
        )
        self.assertFalse(cancelled3)
        self.assertEqual(mode3, "pinned_clone")
        self.assertEqual(cached3, 8)
        self.assertEqual(tail3, [44])
        self.assertEqual(prefilled, [[42, 43]])
        self.assertEqual(decode3.tokens, [1, 2, 3, 4, 5, 6, 42, 43])
        # Warmup bucket should not re-fire
        self.assertEqual(len(warmed), 1)

    def test_trimmable_dense_cache_uses_trim_path(self) -> None:
        def prefill_fn(chunk: list[int], cache: FakeCache) -> None:
            cache.tokens.extend(chunk)

        def trim_fn(cache: FakeCache, num_tokens: int) -> None:
            cache.tokens = cache.tokens[:-num_tokens]

        mgr = PrefixCacheManager(
            is_trimmable=True,
            make_cache=FakeCache,
            clone_cache=copy.deepcopy,
            trim_cache=trim_fn,
            prefill_fn=prefill_fn,
            max_ram_caches=2,
            prefill_step_size=8,
        )
        mgr.prepare_for_generation([1, 2, 3, 4, 5, 6])
        decode, tail, cached, mode, cancelled = mgr.prepare_for_generation(
            [1, 2, 3, 9, 10]
        )
        self.assertFalse(cancelled)
        self.assertEqual(mode, "trimmed")
        self.assertEqual(cached, 4)
        self.assertEqual(tail, [10])
        self.assertEqual(decode.tokens, [1, 2, 3, 9])

    def test_eviction_protects_pinned_entries(self) -> None:
        mgr = PrefixCacheManager(
            is_trimmable=False,
            make_cache=FakeCache,
            clone_cache=copy.deepcopy,
            max_ram_caches=2,
        )
        mgr.put([1, 2, 3], FakeCache([1, 2, 3]), pinned=True)
        mgr.put([1, 2, 3, 4], FakeCache([1, 2, 3, 4]), pinned=False)
        mgr.put([1, 2, 3, 5], FakeCache([1, 2, 3, 5]), pinned=False)
        self.assertEqual(mgr.count(), 2)
        keys = [e.tokens for e in mgr._entries]
        self.assertIn((1, 2, 3), keys)
        self.assertIn((1, 2, 3, 5), keys)

    def test_cancel_mid_prefill_checkpoints_partial_prefix(self) -> None:
        cancel = threading.Event()
        chunks_seen = 0

        def prefill_fn(chunk: list[int], cache: FakeCache) -> None:
            nonlocal chunks_seen
            cache.tokens.extend(chunk)
            chunks_seen += 1
            if chunks_seen == 2:
                cancel.set()

        mgr = PrefixCacheManager(
            is_trimmable=False,
            make_cache=FakeCache,
            clone_cache=copy.deepcopy,
            prefill_fn=prefill_fn,
            max_ram_caches=3,
            prefill_step_size=4,
        )
        prompt = list(range(1, 21))
        decode, _tail, completed, mode, cancelled = mgr.prepare_for_generation(
            prompt, cancel_event=cancel
        )
        self.assertTrue(cancelled)
        self.assertIsNone(decode)
        self.assertEqual(mode, "cancelled")
        self.assertEqual(completed, 8)
        # Checkpoint [1..8] should be stored for the next request
        resumed, _matched, rmode = mgr.find_best(prompt)
        self.assertEqual(rmode, "append_clone")
        self.assertEqual(resumed.tokens, list(range(1, 9)))


class TestDiskPromptCache(unittest.TestCase):
    def test_atomic_save_load_and_lru_eviction(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            def save_fn(file_path: str, cache: FakeCache, meta: dict[str, str]) -> None:
                Path(file_path).write_text(
                    json.dumps({"tokens": cache.tokens, "meta": meta}),
                    encoding="utf-8",
                )

            def load_fn(file_path: str) -> FakeCache:
                data = json.loads(Path(file_path).read_text(encoding="utf-8"))
                return FakeCache(data["tokens"])

            dc = DiskPromptCache(
                tmp,
                model_id="test/model",
                max_bytes=180,
                min_tokens=2,
                save_fn=save_fn,
                load_fn=load_fn,
            )
            t1 = (1, 2, 3, 4)
            t2 = (5, 6, 7, 8)
            self.assertTrue(dc.save(t1, FakeCache(list(t1))))
            p1 = dc.path_for(t1)
            assert p1 is not None
            # Backdate p1 so t2 is newer
            old_ts = time.time() - 100
            os.utime(p1, (old_ts, old_ts))

            loaded = dc.load(t1)
            assert loaded is not None
            self.assertEqual(loaded.tokens, list(t1))

            # Save a second entry that triggers eviction of older entry if over max_bytes
            big_tokens = tuple(range(10, 40))
            dc.save(big_tokens, FakeCache(list(big_tokens)))
            remaining = list(Path(tmp).glob("*.safetensors"))
            total_size = sum(p.stat().st_size for p in remaining)
            self.assertLessEqual(total_size, 180)
            self.assertEqual(dc.load((99,)), None)
            self.assertFalse(dc.save((1,), FakeCache([1])))  # below min_tokens
            _ = t2


if __name__ == "__main__":
    unittest.main()
