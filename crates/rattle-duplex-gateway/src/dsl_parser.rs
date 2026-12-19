//! Zero-Regex O(1)-per-byte Slice-Scanning Streaming Skydive DSL Parser (`dsl_parser.rs`).
//!
//! Mirrors `find_newline_index` in `rattle-duplex/crate/src/lib.rt`:
//!   1. Strips `<think>...</think>` reasoning spans across arbitrary chunk splits without regexes.
//!   2. Emits `SpeculativeBegin` when an incomplete partial line completes its verb head.
//!   3. Emits `ActionReady` on `\n`, stripped of markdown fences or bullet prefixes.
//!   4. Emits `SpeculativeCancelled` if `preempt()` fires mid-line.

use serde::{Deserialize, Serialize};
use std::time::Instant;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum StreamParseEvent {
    SpeculativeBegin {
        epoch: u64,
        verb: String,
    },
    SpeculativeDelta {
        epoch: u64,
        raw_partial: String,
    },
    ActionReady {
        epoch: u64,
        verb: String,
        rest: String,
        raw_line: String,
    },
    SpeculativeCancelled {
        old_epoch: u64,
        discarded: String,
    },
}

#[derive(Debug, Default, Clone)]
pub struct StreamDslParser {
    line_buf: String,
    in_think_block: bool,
    emitted_begin_for_line: bool,
    pub lines_parsed: u64,
    pub bytes_processed: u64,
}

impl StreamDslParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Zero-allocation borrowed line visitor for ultra-fast streaming scans.
    pub fn scan_borrowed_lines<F>(&mut self, delta: &str, mut on_ready: F)
    where
        F: FnMut(&str, &str),
    {
        self.scan_borrowed_lines_ref(delta, &mut on_ready);
    }

    fn scan_borrowed_lines_ref<F>(&mut self, delta: &str, on_ready: &mut F)
    where
        F: FnMut(&str, &str),
    {
        self.bytes_processed += delta.len() as u64;
        let mut rem = delta;
        while !rem.is_empty() {
            if self.in_think_block {
                if let Some(close_idx) = rem.find("</think>") {
                    self.in_think_block = false;
                    self.line_buf.clear();
                    rem = &rem[close_idx + "</think>".len()..];
                    continue;
                } else {
                    // Retain up to 8 trailing bytes in case `</think>` straddles chunk boundary
                    self.line_buf.push_str(rem);
                    if let Some(close_idx) = self.line_buf.find("</think>") {
                        let tail = self.line_buf[close_idx + "</think>".len()..].to_string();
                        self.line_buf.clear();
                        self.in_think_block = false;
                        self.scan_borrowed_lines_ref(&tail, on_ready);
                    } else if self.line_buf.len() > 16 {
                        let start = self.line_buf.len() - 8;
                        let tail_bytes = self.line_buf.as_bytes()[start..].to_vec();
                        self.line_buf = String::from_utf8_lossy(&tail_bytes).into_owned();
                    }
                    return;
                }
            }

            // Fast path: when `line_buf` is empty and no `<` precedes `\n`, slice directly!
            if self.line_buf.is_empty() {
                if let Some(nl_idx) = rem.find('\n') {
                    let line_slice = &rem[..nl_idx];
                    if !line_slice.as_bytes().contains(&b'<') {
                        let trimmed = clean_line_prefix(line_slice);
                        if let Some((verb, rest)) = split_verb_and_rest(trimmed) {
                            if is_plausible_verb(verb) {
                                self.lines_parsed += 1;
                                on_ready(verb, rest);
                            }
                        }
                        rem = &rem[nl_idx + 1..];
                        continue;
                    }
                }
            }

            // Check `<think>` opening
            if let Some(open_idx) = rem.find("<think>") {
                let nl_before = rem[..open_idx].find('\n');
                if nl_before.is_none() {
                    self.line_buf.push_str(&rem[..open_idx]);
                    self.in_think_block = true;
                    rem = &rem[open_idx + "<think>".len()..];
                    continue;
                }
            }

            if let Some(nl_idx) = rem.find('\n') {
                self.line_buf.push_str(&rem[..nl_idx]);
                rem = &rem[nl_idx + 1..];
                let raw = std::mem::take(&mut self.line_buf);
                self.emitted_begin_for_line = false;
                let trimmed = clean_line_prefix(&raw);
                if let Some((verb, rest)) = split_verb_and_rest(trimmed) {
                    if is_plausible_verb(verb) {
                        self.lines_parsed += 1;
                        on_ready(verb, rest);
                    }
                }
            } else {
                self.line_buf.push_str(rem);
                // Check cross-chunk `<think>`
                if let Some(open_idx) = self.line_buf.find("<think>") {
                    let tail = self.line_buf[open_idx + "<think>".len()..].to_string();
                    self.line_buf.truncate(open_idx);
                    self.in_think_block = true;
                    if !tail.is_empty() {
                        self.scan_borrowed_lines_ref(&tail, on_ready);
                    }
                }
                return;
            }
        }
    }

    pub fn feed_chunk(&mut self, epoch: u64, delta: &str) -> Vec<StreamParseEvent> {
        let mut out = Vec::new();
        self.scan_borrowed_lines(delta, |verb, rest| {
            let verb_lc = verb.to_ascii_lowercase();
            let canonical = if rest.is_empty() {
                verb_lc.clone()
            } else {
                format!("{verb_lc} {rest}")
            };
            out.push(StreamParseEvent::ActionReady {
                epoch,
                verb: verb_lc,
                rest: rest.to_string(),
                raw_line: canonical,
            });
        });

        // If a partial line remains buffered (no `\n` yet) and its verb token just completed,
        // emit `SpeculativeBegin` so sub-turn speculative preview hooks see the verb immediately!
        if !self.in_think_block && !self.emitted_begin_for_line && !self.line_buf.is_empty() {
            let lead_trimmed = self.line_buf.trim_start();
            if lead_trimmed.contains(' ') || lead_trimmed.contains(':') {
                let trimmed = clean_line_prefix(lead_trimmed);
                if let Some((verb, _)) = split_verb_and_rest(trimmed) {
                    if is_plausible_verb(verb) {
                        self.emitted_begin_for_line = true;
                        out.push(StreamParseEvent::SpeculativeBegin {
                            epoch,
                            verb: verb.to_ascii_lowercase(),
                        });
                    }
                }
            }
        }

        out
    }

    pub fn flush_eof(&mut self, epoch: u64) -> Vec<StreamParseEvent> {
        let mut out = Vec::new();
        if !self.line_buf.trim().is_empty() && !self.in_think_block {
            let raw = std::mem::take(&mut self.line_buf);
            self.emitted_begin_for_line = false;
            if let Some(ev) = parse_single_clean_line(epoch, &raw) {
                self.lines_parsed += 1;
                out.push(ev);
            }
        } else {
            self.line_buf.clear();
            self.emitted_begin_for_line = false;
        }
        out
    }

    pub fn preempt(&mut self, old_epoch: u64) -> Option<StreamParseEvent> {
        self.in_think_block = false;
        self.emitted_begin_for_line = false;
        if self.line_buf.is_empty() {
            return None;
        }
        let discarded = std::mem::take(&mut self.line_buf);
        Some(StreamParseEvent::SpeculativeCancelled {
            old_epoch,
            discarded,
        })
    }
}

#[inline]
fn clean_line_prefix(mut s: &str) -> &str {
    s = s.trim();
    if s.starts_with("```") {
        return "";
    }
    if let Some(rest) = s.strip_prefix("- ") {
        s = rest.trim_start();
    } else if let Some(rest) = s.strip_prefix("* ") {
        s = rest.trim_start();
    }
    s
}

#[inline]
pub fn split_verb_and_rest(clean: &str) -> Option<(&str, &str)> {
    let clean = clean.trim();
    if clean.is_empty() {
        return None;
    }
    let mut split_idx = clean.len();
    for (idx, b) in clean.bytes().enumerate() {
        if b == b' ' || b == b'\t' || b == b':' {
            split_idx = idx;
            break;
        }
    }
    let verb = &clean[..split_idx];
    let rest = clean[split_idx..].trim_start();
    Some((verb, rest))
}

#[inline]
fn is_plausible_verb(v: &str) -> bool {
    if v.is_empty() || v.len() > 28 {
        return false;
    }
    v.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
}

pub fn parse_single_clean_line(epoch: u64, raw: &str) -> Option<StreamParseEvent> {
    let clean = clean_line_prefix(raw);
    if clean.is_empty() {
        return None;
    }
    let (verb, rest) = split_verb_and_rest(clean)?;
    if !is_plausible_verb(verb) {
        return None;
    }
    let verb_lc = verb.to_ascii_lowercase();
    let canonical = if rest.is_empty() {
        verb_lc.clone()
    } else {
        format!("{verb_lc} {rest}")
    };
    Some(StreamParseEvent::ActionReady {
        epoch,
        verb: verb_lc,
        rest: rest.to_string(),
        raw_line: canonical,
    })
}

/// Runs a deterministic throughput microbenchmark over `iterations` realistic DSL lines
/// using the zero-allocation slice scanner (`scan_borrowed_lines`).
pub fn benchmark_parser_throughput(iterations: usize) -> (f64, f64) {
    let sample = concat!(
        "<think>locating navbar</think>click 214,18\n",
        "drag 540,180 180,180\n",
        "box 88,242,640,302 #38bdf8\n",
        "label 640,242 #38bdf8 : 今日焦点\n",
        "confirm 5000 842,312 : 清空全部收藏\n",
    );
    let mut parser = StreamDslParser::new();
    let blocks = (iterations / 5).max(1);
    let t0 = Instant::now();
    let mut ready_count = 0usize;
    for _ in 0..blocks {
        parser.scan_borrowed_lines(sample, |verb, rest| {
            std::hint::black_box((verb, rest));
            ready_count += 1;
        });
    }
    let elapsed = t0.elapsed().as_secs_f64().max(1e-9);
    let lines_per_sec = (ready_count as f64) / elapsed;
    let ns_per_line = (elapsed * 1e9) / (ready_count.max(1) as f64);
    (lines_per_sec, ns_per_line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_think_and_emits_speculative_begin_then_ready() {
        let mut p = StreamDslParser::new();
        let ev1 = p.feed_chunk(3, "<think>analyzing");
        assert!(ev1.is_empty());
        let ev2 = p.feed_chunk(3, " board</think>click ");
        assert_eq!(
            ev2,
            vec![StreamParseEvent::SpeculativeBegin {
                epoch: 3,
                verb: "click".into()
            }]
        );
        let ev3 = p.feed_chunk(3, "214,18\n");
        assert_eq!(
            ev3,
            vec![StreamParseEvent::ActionReady {
                epoch: 3,
                verb: "click".into(),
                rest: "214,18".into(),
                raw_line: "click 214,18".into(),
            }]
        );
    }

    #[test]
    fn preempt_cancels_partial_speculative_line() {
        let mut p = StreamDslParser::new();
        let _ = p.feed_chunk(5, "confirm 5000 810,");
        let cancelled = p.preempt(5);
        assert_eq!(
            cancelled,
            Some(StreamParseEvent::SpeculativeCancelled {
                old_epoch: 5,
                discarded: "confirm 5000 810,".into(),
            })
        );
    }
}
