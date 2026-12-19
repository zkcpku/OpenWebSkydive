# Rattle & AnTT Verified Full-Duplex Agent Microkernel

This directory contains the formal specification, machine-checked proofs, and Rattle source crate for the **Spatiotemporal Full-Duplex Multimodal Stream Harness**:

1. **[antt/](antt/)**: Machine-checked cubical dependent type theory specifications and theorems verified by Anthropic's `antt` proof checker and its Aeneas-verified slow kernel `antt-core` (`0` holes, `0` axioms):
   - [Epoch.antt](antt/src/Epoch.antt): Monotonic causal epochs (`advance_epoch_strict`), stale-action non-interference (`stale_motor_non_interference`), current-epoch commit exactness, and `steer` preemption speculative rollback (`preempt_rollback_exact`).
   - [VerbLattice.antt](antt/src/VerbLattice.antt): Scoped `MaskScope` composition (`compose_scope`), associativity (`compose_allows_assoc`), commutativity (`compose_allows_comm`), zero-pollution deferred verb defaults (`deferred_hidden_by_default`), and the **Pinned-Safety Invariant** (`pinned_always_allowed`, `pinned_survives_total_lockdown`).
   - [Valve.antt](antt/src/Valve.antt): Plane A synchronous interception (`eval_valve`), fail-closed fault isolation (`fault_fails_closed`), and `click -> confirm` countdown rewrite soundness (`confirm_rewrite_blocks_raw_click`).
   - [Revertible.antt](antt/src/Revertible.antt): Continuous-stream generalization of revertible effects (`Patch Γ`), LIFO unwind induction (`unwind_mount_all`), exact hot-reload recovery (`lifo_chain_recovery`), and reload generation monotonicity (`reload_generation_monotonic`).
   - [Coords.antt](antt/src/Coords.antt): Viewport `norm1000` clamping and statically proven viewport bounds safety (`norm_to_px_in_viewport`).
   - [ContextProjection.antt](antt/src/ContextProjection.antt): Three-tier context projection (`project_outbound`) and 60fps KV-cache prefix invariance (`kv_prefix_frame_invariant`).
2. **[crate/](crate/)**: Companion `#![total]` Rattle crate ([lib.rt](crate/src/lib.rt), [specs/Lib.antt](crate/specs/Lib.antt), [proofs/Invariants.antt](crate/proofs/Invariants.antt), [proofs/Lib.antt](crate/proofs/Lib.antt)) pairing Rattle structs, `Model` invariants, and `requires`/`ensures` contracts with the verified AnTT definitions.
3. **[../crates/rattle-duplex-gateway/](../crates/rattle-duplex-gateway/)**: Isomorphic native `aarch64-apple-darwin` / `x86_64` Rust microkernel, zero-regex O(1) streaming Skydive DSL parser, Three-Plane plugin host (supporting both zero-`eval` `.json` manifests and programmable external `.mjs`/`.py` NDJSON workers), and `/v1/realtime?duplex=1` WebSocket harness gateway.
