//! Native Rust realization of the Rattle/AnTT-verified Full-Duplex Microkernel (`rattle-duplex/`).
//!
//! Preserves 1-to-1 structural correspondence with:
//!   - `rattle-duplex/antt/src/{Epoch,VerbLattice,Valve,Revertible,Coords,ContextProjection}.antt`
//!   - `rattle-duplex/crate/src/lib.rt`

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Bitmask for the 4 safety-pinned verbs (`confirm`, `stop`, `idle`, `release`).
/// Theorem 6 (`pinned_always_allowed` in `VerbLattice.antt`): no plugin scope or composition
/// can ever clear these 4 bits.
pub const PINNED_SAFETY_MASK: u64 = 0x0F;
pub const MAX_NORM_COORD: u32 = 1000;

pub const PINNED_VERBS: [&str; 4] = ["confirm", "stop", "idle", "release"];

pub const STANDARD_CORE_VERBS: [&str; 24] = [
    "click",
    "double_click",
    "move",
    "drag",
    "scroll",
    "text",
    "press",
    "hotkey",
    "select",
    "back",
    "goto",
    "box",
    "platter",
    "bg",
    "circle",
    "line",
    "label",
    "clear",
    "say",
    "task",
    "vfs.write",
    "vfs.append",
    "wait",
    "hover",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum MotorDecision {
    Accepted(String),
    DroppedStale { event_epoch: u64, current_epoch: u64 },
    DroppedFuture { event_epoch: u64, current_epoch: u64 },
    DroppedStaleNav { nav_seq: u64 },
}

/// Monotonic Causal Epoch, Navigation Coordinate Fence & Frame Fence
/// (`Epoch.antt`, `Concurrency.antt` + `EpochFence` in `lib.rt`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpochFence {
    pub epoch: u64,
    pub generation: u64,
    pub nav_seq: u64,
    pub awaiting_fresh_frame: bool,
    pub frame_seq: u64,
    pub last_frame_sig: u64,
    pub frames_received: u64,
    pub frames_deduped: u64,
    pub committed_ledger: Vec<String>,
    pub speculative_buffer: Vec<String>,
    pub stale_drops: u64,
    pub stale_nav_drops: u64,
    pub steer_preemptions: u64,
}

impl Default for EpochFence {
    fn default() -> Self {
        Self::boot()
    }
}

impl EpochFence {
    pub fn boot() -> Self {
        Self {
            epoch: 1,
            generation: 0,
            nav_seq: 0,
            awaiting_fresh_frame: false,
            frame_seq: 0,
            last_frame_sig: 0,
            frames_received: 0,
            frames_deduped: 0,
            committed_ledger: Vec::new(),
            speculative_buffer: Vec::new(),
            stale_drops: 0,
            stale_nav_drops: 0,
            steer_preemptions: 0,
        }
    }

    #[inline]
    pub fn is_stale(&self, event_epoch: u64) -> bool {
        event_epoch < self.epoch
    }

    #[inline]
    pub fn accepts_motor(&self, event_epoch: u64) -> bool {
        event_epoch == self.epoch
    }

    /// Stages uncommitted speculative output (`begin` / `delta`) if `event_epoch == self.epoch`.
    pub fn stage_speculative(&mut self, event_epoch: u64, fragment: impl Into<String>) -> bool {
        if event_epoch == self.epoch {
            self.speculative_buffer.push(fragment.into());
            true
        } else {
            if event_epoch < self.epoch {
                self.stale_drops += 1;
            }
            false
        }
    }

    /// Commits a newline-delimited motor action (`Theorem 2` & `Theorem 4`).
    pub fn step_motor(&mut self, event_epoch: u64, line: impl Into<String>) -> MotorDecision {
        self.step_motor_fenced(event_epoch, line, false, false)
    }

    /// Commits a motor action with post-navigation coordinate fencing (`Concurrency.antt`):
    /// if an earlier action in the same burst triggered page navigation/scroll (`awaiting_fresh_frame`),
    /// subsequent coordinate-bearing actions from the pre-navigation viewport are dropped cleanly
    /// while non-coordinate keyboard/control follow-ups (`text`, `hotkey`, `press`, `say`) proceed.
    pub fn step_motor_fenced(
        &mut self,
        event_epoch: u64,
        line: impl Into<String>,
        requires_fresh_coords: bool,
        triggers_nav: bool,
    ) -> MotorDecision {
        if event_epoch < self.epoch {
            self.stale_drops += 1;
            return MotorDecision::DroppedStale {
                event_epoch,
                current_epoch: self.epoch,
            };
        }
        if event_epoch > self.epoch {
            return MotorDecision::DroppedFuture {
                event_epoch,
                current_epoch: self.epoch,
            };
        }
        if requires_fresh_coords && self.awaiting_fresh_frame {
            self.stale_nav_drops += 1;
            return MotorDecision::DroppedStaleNav {
                nav_seq: self.nav_seq,
            };
        }
        let committed_line = line.into();
        self.speculative_buffer.clear();
        self.committed_ledger.push(committed_line.clone());
        if triggers_nav {
            self.nav_seq = self.nav_seq.saturating_add(1);
            self.awaiting_fresh_frame = true;
        }
        MotorDecision::Accepted(committed_line)
    }

    /// Clears the post-navigation coordinate fence once a settled post-navigation viewport arrives.
    pub fn clear_nav_fence(&mut self) {
        self.awaiting_fresh_frame = false;
    }

    /// User `steer` barge-in (`Theorem 5: preempt_rollback_exact`):
    /// Advances `epoch`, truncates uncommitted speculative output, and preserves `committed_ledger`.
    pub fn preempt_steer(&mut self) -> u64 {
        self.epoch = self.epoch.saturating_add(1);
        self.speculative_buffer.clear();
        self.steer_preemptions += 1;
        self.epoch
    }

    /// Advances monotonic turn boundary without counting as an emergency `steer` abort.
    pub fn advance_turn_epoch(&mut self) -> u64 {
        self.epoch = self.epoch.saturating_add(1);
        self.speculative_buffer.clear();
        self.epoch
    }

    /// DisplayFrameFence: monotonic frame sequence + lightweight FNV-1a perceptual signature dedupe.
    pub fn observe_frame(&mut self, seq: u64, payload_bytes: &[u8]) -> bool {
        self.frames_received += 1;
        let sig = fnv1a_64(payload_bytes);
        if self.frames_received > 1 && sig == self.last_frame_sig {
            self.frames_deduped += 1;
            if seq > self.frame_seq {
                self.frame_seq = seq;
            }
            return false;
        }
        if seq > self.frame_seq {
            self.frame_seq = seq;
        } else {
            self.frame_seq += 1;
        }
        self.last_frame_sig = sig;
        self.awaiting_fresh_frame = false;
        true
    }
}

/// Statically-bounded `norm1000` coordinate (`Coords.antt` + `Norm1000` in `lib.rt`).
#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Norm1000(u32);

impl Norm1000 {
    #[inline]
    pub fn clamp(raw: i64) -> Self {
        if raw <= 0 {
            Self(0)
        } else if raw >= MAX_NORM_COORD as i64 {
            Self(MAX_NORM_COORD)
        } else {
            Self(raw as u32)
        }
    }

    #[inline]
    pub fn value(self) -> u32 {
        self.0
    }

    #[inline]
    pub fn to_viewport_px(self, span: u32) -> u32 {
        ((self.0 as u64 * span as u64) / 1000) as u32
    }
}

/// Compact 64-verb bitset lattice (`VerbLattice.antt` + `BitVerbMask` in `lib.rt`).
#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BitVerbMask {
    pub restrict_core: bool,
    pub core_allow_bits: u64,
    pub deferred_unmask_bits: u64,
}

impl BitVerbMask {
    pub fn neutral() -> Self {
        Self {
            restrict_core: false,
            core_allow_bits: u64::MAX,
            deferred_unmask_bits: 0,
        }
    }

    #[inline]
    pub fn active_verbs(&self, standard_bits: u64) -> u64 {
        let candidate = standard_bits | self.deferred_unmask_bits;
        let gated = if self.restrict_core {
            candidate & self.core_allow_bits
        } else {
            candidate
        };
        gated | PINNED_SAFETY_MASK
    }

    #[inline]
    pub fn compose(&self, other: &BitVerbMask) -> BitVerbMask {
        let gate_self = if self.restrict_core {
            self.core_allow_bits
        } else {
            u64::MAX
        };
        let gate_other = if other.restrict_core {
            other.core_allow_bits
        } else {
            u64::MAX
        };
        BitVerbMask {
            restrict_core: self.restrict_core || other.restrict_core,
            core_allow_bits: gate_self & gate_other,
            deferred_unmask_bits: self.deferred_unmask_bits | other.deferred_unmask_bits,
        }
    }
}

/// Maps human-readable Skydive & plugin verb names to bit positions `0..63`.
/// Bits `0..4` are permanently reserved for `PINNED_VERBS`.
#[derive(Debug, Clone)]
pub struct VerbRegistry {
    verb_to_bit: BTreeMap<String, u8>,
    bit_to_verb: Vec<String>,
    standard_bits: u64,
}

impl Default for VerbRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl VerbRegistry {
    pub fn new() -> Self {
        let mut reg = Self {
            verb_to_bit: BTreeMap::new(),
            bit_to_verb: Vec::new(),
            standard_bits: 0,
        };
        for v in PINNED_VERBS {
            reg.alloc_bit(v, false);
        }
        if let Some(&confirm_bit) = reg.verb_to_bit.get("confirm") {
            reg.verb_to_bit.insert("confirm.cancel".to_string(), confirm_bit);
        }
        for v in STANDARD_CORE_VERBS {
            reg.alloc_bit(v, true);
        }
        reg
    }

    fn alloc_bit(&mut self, verb: &str, is_standard: bool) -> u8 {
        let clean = verb.trim().to_ascii_lowercase();
        if let Some(&b) = self.verb_to_bit.get(&clean) {
            return b;
        }
        let bit = (self.bit_to_verb.len() as u8).min(63);
        self.verb_to_bit.insert(clean.clone(), bit);
        if (bit as usize) == self.bit_to_verb.len() {
            self.bit_to_verb.push(clean);
        }
        if is_standard {
            self.standard_bits |= 1u64 << bit;
        }
        bit
    }

    pub fn register_deferred(&mut self, verb: &str) -> u8 {
        self.alloc_bit(verb, false)
    }

    pub fn bit_of(&self, verb: &str) -> Option<u8> {
        self.verb_to_bit.get(&verb.trim().to_ascii_lowercase()).copied()
    }

    pub fn standard_bits(&self) -> u64 {
        self.standard_bits
    }

    pub fn build_scope(
        &mut self,
        restrict_core: bool,
        allow_only: &[String],
        unmask_deferred: &[String],
    ) -> BitVerbMask {
        let mut allow_bits = 0u64;
        for v in allow_only {
            let bit = self.register_deferred(v);
            allow_bits |= 1u64 << bit;
        }
        let mut unmask_bits = 0u64;
        for v in unmask_deferred {
            let bit = self.register_deferred(v);
            unmask_bits |= 1u64 << bit;
        }
        BitVerbMask {
            restrict_core,
            core_allow_bits: if restrict_core { allow_bits } else { u64::MAX },
            deferred_unmask_bits: unmask_bits,
        }
    }

    pub fn allows(&self, mask: &BitVerbMask, verb: &str) -> bool {
        let active = mask.active_verbs(self.standard_bits);
        match self.bit_of(verb) {
            Some(bit) => (active & (1u64 << bit)) != 0,
            None => false,
        }
    }

    pub fn active_verb_names(&self, mask: &BitVerbMask) -> Vec<String> {
        let active = mask.active_verbs(self.standard_bits);
        self.bit_to_verb
            .iter()
            .enumerate()
            .filter_map(|(i, name)| {
                if (active & (1u64 << i)) != 0 {
                    Some(name.clone())
                } else {
                    None
                }
            })
            .collect()
    }
}

/// Revertible Extension Lifecycle Accumulator (`Revertible.antt` Theorem 12 `lifo_chain_recovery`).
pub struct Patch<S> {
    pub id: String,
    pub apply: Box<dyn Fn(&mut S) + Send + Sync>,
    pub revert: Box<dyn Fn(&mut S) + Send + Sync>,
}

pub struct RevertibleRuntime<S> {
    pub state: S,
    undo_stack: Vec<(String, Box<dyn Fn(&mut S) + Send + Sync>)>,
    pub generation: u64,
}

impl<S> RevertibleRuntime<S> {
    pub fn boot(initial: S) -> Self {
        Self {
            state: initial,
            undo_stack: Vec::new(),
            generation: 0,
        }
    }

    pub fn mount_patch(&mut self, patch: Patch<S>) {
        (patch.apply)(&mut self.state);
        self.undo_stack.push((patch.id, patch.revert));
    }

    pub fn mounted_ids(&self) -> Vec<String> {
        self.undo_stack.iter().map(|(id, _)| id.clone()).collect()
    }

    /// Unwinds all mounted extensions in strict LIFO order and increments `generation` (`Theorem 12 & 13`).
    pub fn reload_recover(&mut self) -> u64 {
        while let Some((_id, revert_fn)) = self.undo_stack.pop() {
            revert_fn(&mut self.state);
        }
        self.generation = self.generation.saturating_add(1);
        self.generation
    }
}

/// Three-Tier Context Projector (`ContextProjection.antt` Theorem 16 & 17).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ThreeTierContext {
    /// Tier 1: Immutable KV-cacheable clean spoken/action history.
    pub clean_history: Vec<String>,
    /// Tier 2: Persistent out-of-band Virtual File System (`vfs.write` / `digest`).
    pub vfs: BTreeMap<String, String>,
    /// Tier 3: Zero-token extension audit journal (`appendEntry`).
    pub extension_journal: Vec<String>,
}

impl ThreeTierContext {
    pub fn append_clean_turn(&mut self, turn: impl Into<String>) {
        self.clean_history.push(turn.into());
    }

    /// Appends an immutable supersede tombstone without rolling back or mutating prior `clean_history`
    /// entries, preserving 100% of cached prefix KV blocks while marking prior intent superseded.
    pub fn append_supersede_marker(&mut self, new_epoch: u64, replacement_clause: &str) {
        self.clean_history.push(format!(
            "system: [epoch {new_epoch} supersedes prior turn -> {replacement_clause}]"
        ));
    }

    pub fn write_vfs(&mut self, path: impl Into<String>, content: impl Into<String>, append: bool) {
        let p = path.into();
        let c = content.into();
        if append {
            let entry = self.vfs.entry(p).or_default();
            if !entry.is_empty() && !entry.ends_with('\n') {
                entry.push('\n');
            }
            entry.push_str(&c);
        } else {
            self.vfs.insert(p, c);
        }
    }

    pub fn append_journal(&mut self, entry: impl Into<String>) {
        self.extension_journal.push(entry.into());
    }

    /// Projects outbound context as `(clean_prefix, full_projection)` where `clean_prefix`
    /// is invariant across arbitrary `ephemeral_tail` 60fps frame updates!
    pub fn project_outbound(&self, ephemeral_tail: &str) -> (String, String) {
        let prefix = self.clean_history.join("\n");
        let full = if ephemeral_tail.is_empty() {
            prefix.clone()
        } else if prefix.is_empty() {
            ephemeral_tail.to_string()
        } else {
            format!("{prefix}\n{ephemeral_tail}")
        };
        (prefix, full)
    }

    pub fn clean_prefix_hash(&self) -> u64 {
        fnv1a_64(self.clean_history.join("\n").as_bytes())
    }
}

#[inline]
pub fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_monotonicity_and_stale_fence() {
        let mut fence = EpochFence::boot();
        assert_eq!(fence.epoch, 1);
        assert!(fence.stage_speculative(1, "click 320,"));
        let new_epoch = fence.preempt_steer();
        assert_eq!(new_epoch, 2);
        assert!(fence.speculative_buffer.is_empty());

        // Stale action from epoch 1 is dropped without mutating committed_ledger
        let dec = fence.step_motor(1, "click 320,180");
        assert!(matches!(dec, MotorDecision::DroppedStale { .. }));
        assert!(fence.committed_ledger.is_empty());

        // Fresh action in epoch 2 commits cleanly
        let dec2 = fence.step_motor(2, "scroll down 520");
        assert_eq!(dec2, MotorDecision::Accepted("scroll down 520".to_string()));
        assert_eq!(fence.committed_ledger, vec!["scroll down 520"]);
    }

    #[test]
    fn pinned_safety_verbs_survive_total_lockdown() {
        let mut reg = VerbRegistry::new();
        let lockdown = reg.build_scope(true, &[], &[]);
        for pinned in PINNED_VERBS {
            assert!(
                reg.allows(&lockdown, pinned),
                "Pinned safety verb {pinned} must survive total lockdown"
            );
        }
        assert!(!reg.allows(&lockdown, "click"));

        // Deferred verb hidden by default, enabled when unmasked
        reg.register_deferred("digest");
        assert!(!reg.allows(&BitVerbMask::neutral(), "digest"));
        let unmasked = reg.build_scope(false, &[], &["digest".to_string()]);
        assert!(reg.allows(&unmasked, "digest"));
    }

    #[test]
    fn lifo_revertible_runtime_restores_exact_base_state() {
        #[derive(Clone, Debug, PartialEq, Eq)]
        struct MockState {
            mask: BitVerbMask,
            hooks: Vec<String>,
        }
        let base = MockState {
            mask: BitVerbMask::neutral(),
            hooks: Vec::new(),
        };
        let mut rt = RevertibleRuntime::boot(base.clone());

        let prev1 = rt.state.mask;
        rt.mount_patch(Patch {
            id: "ext-a".into(),
            apply: Box::new(|s| {
                s.mask.deferred_unmask_bits |= 1 << 30;
                s.hooks.push("ext-a".into());
            }),
            revert: Box::new(move |s| {
                s.mask = prev1;
                s.hooks.pop();
            }),
        });

        let prev2 = rt.state.mask;
        rt.mount_patch(Patch {
            id: "ext-b".into(),
            apply: Box::new(|s| {
                s.mask.restrict_core = true;
                s.mask.core_allow_bits = 0xFF;
                s.hooks.push("ext-b".into());
            }),
            revert: Box::new(move |s| {
                s.mask = prev2;
                s.hooks.pop();
            }),
        });

        assert_eq!(rt.state.hooks.len(), 2);
        let gen = rt.reload_recover();
        assert_eq!(gen, 1);
        assert_eq!(rt.state, base);
    }

    #[test]
    fn norm1000_bounds_and_prefix_invariance() {
        assert_eq!(Norm1000::clamp(2436).to_viewport_px(1280), 1280);
        assert_eq!(Norm1000::clamp(-40).to_viewport_px(820), 0);
        assert_eq!(Norm1000::clamp(500).to_viewport_px(1280), 640);

        let mut ctx = ThreeTierContext::default();
        ctx.append_clean_turn("user: 打开英雄联盟");
        ctx.append_clean_turn("assistant: click 214,18");
        let (p1, full1) = ctx.project_outbound("[Frame seq=1 url=https://news.qq.com]");
        let (p2, full2) = ctx.project_outbound("[Frame seq=2 url=https://news.qq.com/ch/tech]");
        assert_eq!(p1, p2);
        assert!(full1.starts_with(&p1));
        assert!(full2.starts_with(&p2));

        // Append-only supersede marker preserves all earlier prefix bytes
        ctx.append_supersede_marker(2, "打开科技频道");
        let (p3, _) = ctx.project_outbound("[Frame seq=3 url=https://news.qq.com/ch/tech]");
        assert!(p3.starts_with(&p1));
    }

    #[test]
    fn post_navigation_coordinate_fence_blocks_stale_coords_allows_typing() {
        let mut fence = EpochFence::boot();
        // Navigating click commits and raises `awaiting_fresh_frame` (`nav_seq = 1`)
        assert_eq!(
            fence.step_motor_fenced(1, "click 144,177", true, true),
            MotorDecision::Accepted("click 144,177".to_string())
        );
        assert_eq!(fence.nav_seq, 1);
        assert!(fence.awaiting_fresh_frame);

        // Trailing pre-navigation coordinate click in the same burst is dropped!
        assert_eq!(
            fence.step_motor_fenced(1, "click 539,236", true, true),
            MotorDecision::DroppedStaleNav { nav_seq: 1 }
        );
        assert_eq!(fence.stale_nav_drops, 1);

        // Non-coordinate follow-up (`say` / `text`) is still accepted
        assert_eq!(
            fence.step_motor_fenced(1, "say : 正在打开文章", false, false),
            MotorDecision::Accepted("say : 正在打开文章".to_string())
        );

        // Once fresh post-navigation frame settles, coordinate actions resume
        assert!(fence.observe_frame(1, b"fresh_article_jpeg"));
        assert!(!fence.awaiting_fresh_frame);
        assert_eq!(
            fence.step_motor_fenced(1, "click 539,236", true, false),
            MotorDecision::Accepted("click 539,236".to_string())
        );
    }
}
