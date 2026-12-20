//! Three-Plane Revertible Plugin Engine (`plugins.rs`).
//!
//! Combines:
//!   1. Zero-`eval` Declarative JSON Plugins (`.json`)
//!   2. Programmable External NDJSON Worker Plugins (`.mjs` / `.js` / `.py`)
//!   3. LIFO Revertible Hot-Reload (`RevertibleRuntime<PluginBusState>`, Theorem 12)
//!   4. Plane A Fail-Closed Valve (`ValveVerdict`, Theorem 10 & 11)
//!   5. Scoped `BitVerbMask` Lattice (`Theorem 6..9`)

use crate::kernel::{BitVerbMask, Patch, RevertibleRuntime, VerbRegistry, Norm1000};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path as FsPath, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Instant;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomVerbSpec {
    pub verb: String,
    pub syntax: String,
    pub description: String,
    /// Optional declarative macro template lines using `{args}`, `{note}`, `{coords}`,
    /// `{bbox}`, `{x1}`, `{y1}`, `{x2}`, `{y2}`, `{cx}`, `{cy}`.
    #[serde(default)]
    pub expand_lines: Vec<String>,
    /// Optional VFS path to record `{note}` or `{args}` in Gateway Tier-2 VFS.
    #[serde(default)]
    pub vfs_record_path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DeclarativeVerbMask {
    #[serde(default)]
    pub restrict_core: bool,
    #[serde(default)]
    pub allow_only: Vec<String>,
    #[serde(default)]
    pub unmask_deferred: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeclarativeActionGuard {
    pub id: String,
    /// Match verb name (`"click"`, `"*"`, etc.).
    pub match_verb: String,
    /// Optional substring in `ui_grounding` or `raw_line` that triggers this guard.
    #[serde(default)]
    pub when_grounding_contains: Option<String>,
    /// `"suppress"` or `"rewrite_confirm"`.
    pub effect: String,
    #[serde(default = "default_confirm_ms")]
    pub confirm_timeout_ms: u32,
    #[serde(default)]
    pub reason: String,
}

fn default_confirm_ms() -> u32 {
    5000
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeclarativePluginManifest {
    pub id: String,
    #[serde(default)]
    pub description: String,
    /// Optional URL glob (`"*hupu*"`, `"*"`, etc.). Empty/`"*"` matches all pages.
    #[serde(default)]
    pub url_glob: String,
    #[serde(default)]
    pub verb_mask: DeclarativeVerbMask,
    #[serde(default)]
    pub custom_verbs: Vec<CustomVerbSpec>,
    #[serde(default)]
    pub prompt_rules: Vec<String>,
    #[serde(default)]
    pub action_guards: Vec<DeclarativeActionGuard>,
    #[serde(default)]
    pub commands: BTreeMap<String, String>,
}

/// Persistent stdio NDJSON worker plugin (`.mjs` / `.js` / `.py`).
#[derive(Debug)]
pub struct ExternalWorkerPlugin {
    pub id: String,
    pub script_path: PathBuf,
    pub manifest: DeclarativePluginManifest,
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl ExternalWorkerPlugin {
    pub fn spawn(script_path: &FsPath, node_bin: &str) -> Result<Self, String> {
        let ext = script_path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let runner = if ext == "py" { "python3" } else { node_bin };
        let mut child = Command::new(runner)
            .arg(script_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to spawn worker plugin {}: {e}", script_path.display()))?;

        let mut stdin = child.stdin.take().ok_or("Missing worker stdin")?;
        let stdout_raw = child.stdout.take().ok_or("Missing worker stdout")?;
        let mut stdout = BufReader::new(stdout_raw);

        writeln!(stdin, r#"{{"op":"describe"}}"#)
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("Failed to write describe RPC: {e}"))?;

        let mut line = String::new();
        stdout
            .read_line(&mut line)
            .map_err(|e| format!("Failed reading describe reply: {e}"))?;
        let manifest: DeclarativePluginManifest = serde_json::from_str(line.trim())
            .map_err(|e| format!("Invalid worker plugin manifest JSON ({}): {e}", line.trim()))?;

        Ok(Self {
            id: manifest.id.clone(),
            script_path: script_path.to_path_buf(),
            manifest,
            child,
            stdin,
            stdout,
        })
    }

    pub fn call_before_action(
        &mut self,
        verb: &str,
        rest: &str,
        raw_line: &str,
        page_url: &str,
        ui_grounding: &str,
        epoch: u64,
    ) -> Result<WorkerValveResponse, String> {
        let req = serde_json::json!({
            "op": "before_action",
            "verb": verb,
            "rest": rest,
            "raw_line": raw_line,
            "page_url": page_url,
            "ui_grounding": ui_grounding,
            "epoch": epoch,
        });
        writeln!(self.stdin, "{req}")
            .and_then(|_| self.stdin.flush())
            .map_err(|e| format!("Worker write fault: {e}"))?;
        let mut reply = String::new();
        let n = self
            .stdout
            .read_line(&mut reply)
            .map_err(|e| format!("Worker read fault: {e}"))?;
        if n == 0 {
            return Err("Worker EOF during before_action".into());
        }
        serde_json::from_str(reply.trim())
            .map_err(|e| format!("Malformed worker reply JSON: {e}"))
    }

    pub fn notify_event(&mut self, event_kind: &str, payload: &serde_json::Value) {
        let req = serde_json::json!({
            "op": "on_event",
            "event": event_kind,
            "payload": payload,
        });
        let _ = writeln!(self.stdin, "{req}").and_then(|_| self.stdin.flush());
        let mut ack = String::new();
        let _ = self.stdout.read_line(&mut ack);
    }

    pub fn shutdown(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for ExternalWorkerPlugin {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerValveResponse {
    /// `"pass"` | `"suppress"` | `"rewrite"` | `"expand"` | `"fault"`
    pub decision: String,
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub vfs_write: Option<(String, String)>,
}

#[derive(Debug, Clone, Default)]
pub struct PluginBusState {
    pub registry: VerbRegistry,
    pub declarative_plugins: Vec<DeclarativePluginManifest>,
    pub worker_plugins: Vec<Arc<Mutex<ExternalWorkerPlugin>>>,
    pub commands: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum PlaneAVerdict {
    DispatchLines {
        lines: Vec<String>,
        rewritten: bool,
        vfs_records: Vec<(String, String)>,
    },
    Blocked {
        reason: String,
        fail_closed_fault: bool,
    },
}

pub struct PluginHost {
    pub runtime: RevertibleRuntime<PluginBusState>,
    pub plugin_dir: Option<PathBuf>,
    pub node_bin: String,
    pub valve_invocations: u64,
    pub valve_rewrites: u64,
    pub valve_blocks: u64,
    pub total_valve_ns: u64,
}

impl PluginHost {
    pub fn new(plugin_dir: Option<PathBuf>, node_bin: impl Into<String>) -> Self {
        let mut host = Self {
            runtime: RevertibleRuntime::boot(PluginBusState::default()),
            plugin_dir,
            node_bin: node_bin.into(),
            valve_invocations: 0,
            valve_rewrites: 0,
            valve_blocks: 0,
            total_valve_ns: 0,
        };
        let _ = host.load_from_configured_dir();
        host
    }

    pub fn mount_declarative(&mut self, manifest: DeclarativePluginManifest) {
        let id = manifest.id.clone();
        let m_apply = manifest.clone();
        let cmd_keys: Vec<String> = manifest.commands.keys().cloned().collect();
        self.runtime.mount_patch(Patch {
            id: id.clone(),
            apply: Box::new(move |st| {
                for cv in &m_apply.custom_verbs {
                    st.registry.register_deferred(&cv.verb);
                }
                for u in &m_apply.verb_mask.unmask_deferred {
                    st.registry.register_deferred(u);
                }
                for (k, v) in &m_apply.commands {
                    st.commands.insert(k.clone(), v.clone());
                }
                st.declarative_plugins.push(m_apply.clone());
            }),
            revert: Box::new(move |st| {
                st.declarative_plugins.retain(|p| p.id != id);
                for k in &cmd_keys {
                    st.commands.remove(k);
                }
            }),
        });
    }

    pub fn mount_worker(&mut self, worker: ExternalWorkerPlugin) {
        let id = worker.id.clone();
        let manifest = worker.manifest.clone();
        let cmd_keys: Vec<String> = manifest.commands.keys().cloned().collect();
        let arc_worker = Arc::new(Mutex::new(worker));
        let arc_apply = Arc::clone(&arc_worker);
        let arc_revert = Arc::clone(&arc_worker);

        self.runtime.mount_patch(Patch {
            id: id.clone(),
            apply: Box::new(move |st| {
                for cv in &manifest.custom_verbs {
                    st.registry.register_deferred(&cv.verb);
                }
                for u in &manifest.verb_mask.unmask_deferred {
                    st.registry.register_deferred(u);
                }
                for (k, v) in &manifest.commands {
                    st.commands.insert(k.clone(), v.clone());
                }
                st.worker_plugins.push(Arc::clone(&arc_apply));
            }),
            revert: Box::new(move |st| {
                if let Ok(mut w) = arc_revert.lock() {
                    w.shutdown();
                }
                st.worker_plugins.retain(|w| {
                    w.lock().map(|g| g.id != id).unwrap_or(false)
                });
                for k in &cmd_keys {
                    st.commands.remove(k);
                }
            }),
        });
    }

    pub fn load_from_configured_dir(&mut self) -> Result<usize, String> {
        let Some(dir) = self.plugin_dir.clone() else {
            return Ok(0);
        };
        if !dir.exists() {
            return Ok(0);
        }
        let mut entries: Vec<PathBuf> = fs::read_dir(&dir)
            .map_err(|e| format!("Failed reading plugin dir {}: {e}", dir.display()))?
            .filter_map(|e| e.ok().map(|d| d.path()))
            .collect();
        entries.sort();

        let mut loaded = 0usize;
        for path in entries {
            let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
            if ext == "json" {
                let raw = fs::read_to_string(&path)
                    .map_err(|e| format!("Failed reading {}: {e}", path.display()))?;
                let manifest: DeclarativePluginManifest = serde_json::from_str(&raw)
                    .map_err(|e| format!("Invalid plugin JSON {}: {e}", path.display()))?;
                self.mount_declarative(manifest);
                loaded += 1;
            } else if ext == "mjs" || ext == "js" || ext == "py" {
                let worker = ExternalWorkerPlugin::spawn(&path, &self.node_bin)?;
                self.mount_worker(worker);
                loaded += 1;
            }
        }
        Ok(loaded)
    }

    /// Hot-Reload (`/reload`): unwinds all mounted plugins in LIFO order (`Theorem 12`),
    /// increments `generation` (`Theorem 13`), and reloads from disk.
    pub fn hot_reload(&mut self) -> Result<(u64, usize), String> {
        let gen = self.runtime.reload_recover();
        let count = self.load_from_configured_dir()?;
        Ok((gen, count))
    }

    /// Computes the composed `BitVerbMask` across all plugins matching `page_url`.
    pub fn effective_mask_for_url(&mut self, page_url: &str) -> BitVerbMask {
        let st = &mut self.runtime.state;
        let mut acc = BitVerbMask::neutral();
        let manifests = collect_matching_manifests(st, page_url);
        for m in manifests {
            let mut unmasked = m.verb_mask.unmask_deferred.clone();
            for cv in &m.custom_verbs {
                if !unmasked.contains(&cv.verb) {
                    unmasked.push(cv.verb.clone());
                }
            }
            let scope = st.registry.build_scope(
                m.verb_mask.restrict_core,
                &m.verb_mask.allow_only,
                &unmasked,
            );
            acc = acc.compose(&scope);
        }
        acc
    }

    /// Synthesizes the `EXTENSION DSL VERBS:` prompt block for `session.update` (`Plane B`).
    pub fn synthesize_extension_prompt_block(&self, page_url: &str) -> String {
        let manifests = collect_matching_manifests(&self.runtime.state, page_url);
        let mut verb_lines = Vec::new();
        let mut rule_lines = Vec::new();
        for m in manifests {
            for cv in &m.custom_verbs {
                verb_lines.push(format!("- {}  # {}", cv.syntax, cv.description));
            }
            for r in &m.prompt_rules {
                rule_lines.push(format!("- {r}"));
            }
        }
        if verb_lines.is_empty() && rule_lines.is_empty() {
            return String::new();
        }
        let mut block = String::from("EXTENSION DSL VERBS:\n");
        for vl in verb_lines {
            block.push_str(&vl);
            block.push('\n');
        }
        if !rule_lines.is_empty() {
            block.push_str("Extension Domain Rules:\n");
            for rl in rule_lines {
                block.push_str(&rl);
                block.push('\n');
            }
        }
        block.trim_end().to_string()
    }

    /// Evaluates Plane A synchronous fail-closed valve + custom verb macro expansion (`Theorem 6, 10, 11`).
    pub fn evaluate_plane_a(
        &mut self,
        epoch: u64,
        verb: &str,
        rest: &str,
        raw_line: &str,
        page_url: &str,
        ui_grounding: &str,
    ) -> PlaneAVerdict {
        let t0 = Instant::now();
        self.valve_invocations += 1;

        let mask = self.effective_mask_for_url(page_url);
        if !self.runtime.state.registry.allows(&mask, verb) {
            self.valve_blocks += 1;
            self.total_valve_ns += t0.elapsed().as_nanos() as u64;
            return PlaneAVerdict::Blocked {
                reason: format!("Verb '{verb}' masked out by active URL scope ({page_url})"),
                fail_closed_fault: false,
            };
        }

        let mut current_lines = vec![raw_line.to_string()];
        let mut rewritten = false;
        let mut vfs_records = Vec::new();

        // 1. Declarative custom verb expansion & safety guards
        let manifests = collect_matching_manifests(&self.runtime.state, page_url);
        for m in &manifests {
            for cv in &m.custom_verbs {
                if cv.verb.eq_ignore_ascii_case(verb) && !cv.expand_lines.is_empty() {
                    let expanded = expand_custom_verb_template(cv, rest);
                    if !expanded.0.is_empty() {
                        current_lines = expanded.0;
                        rewritten = true;
                    }
                    if let Some(vfs_rec) = expanded.1 {
                        vfs_records.push(vfs_rec);
                    }
                }
            }

            for guard in &m.action_guards {
                let verb_matches = guard.match_verb == "*" || guard.match_verb.eq_ignore_ascii_case(verb);
                if !verb_matches {
                    continue;
                }
                if let Some(needle) = &guard.when_grounding_contains {
                    if !needle.is_empty()
                        && !ui_grounding.contains(needle)
                        && !raw_line.contains(needle)
                    {
                        continue;
                    }
                }
                if guard.effect == "suppress" {
                    self.valve_blocks += 1;
                    self.total_valve_ns += t0.elapsed().as_nanos() as u64;
                    return PlaneAVerdict::Blocked {
                        reason: format!("Suppressed by guard '{}': {}", guard.id, guard.reason),
                        fail_closed_fault: false,
                    };
                }
                if guard.effect == "rewrite_confirm" && verb.eq_ignore_ascii_case("click") {
                    if let Some((cx, cy)) = parse_xy_pair(rest) {
                        if click_hits_high_risk_target(
                            cx,
                            cy,
                            ui_grounding,
                            guard.when_grounding_contains.as_deref(),
                        ) || guard.when_grounding_contains.is_none()
                        {
                            let reason = if guard.reason.is_empty() {
                                "High-risk action intercepted by safety guard"
                            } else {
                                &guard.reason
                            };
                            current_lines = vec![format!(
                                "confirm {} {},{} : {}",
                                guard.confirm_timeout_ms, cx, cy, reason
                            )];
                            rewritten = true;
                        }
                    }
                }
            }
        }

        // 2. Programmable External Worker Plugins (`before_action`, Fail-Closed on fault!)
        let workers: Vec<Arc<Mutex<ExternalWorkerPlugin>>> =
            self.runtime.state.worker_plugins.clone();
        for w_arc in workers {
            let call_res = {
                let mut guard = match w_arc.lock() {
                    Ok(g) => g,
                    Err(_) => {
                        self.valve_blocks += 1;
                        self.total_valve_ns += t0.elapsed().as_nanos() as u64;
                        return PlaneAVerdict::Blocked {
                            reason: "Worker mutex poisoned (Fail-Closed)".into(),
                            fail_closed_fault: true,
                        };
                    }
                };
                if !url_matches_glob(&guard.manifest.url_glob, page_url) {
                    continue;
                }
                guard.call_before_action(verb, rest, &current_lines[0], page_url, ui_grounding, epoch)
            };

            match call_res {
                Ok(resp) => match resp.decision.as_str() {
                    "pass" => {}
                    "suppress" => {
                        self.valve_blocks += 1;
                        self.total_valve_ns += t0.elapsed().as_nanos() as u64;
                        return PlaneAVerdict::Blocked {
                            reason: resp
                                .reason
                                .unwrap_or_else(|| "Suppressed by worker plugin".into()),
                            fail_closed_fault: false,
                        };
                    }
                    "rewrite" | "expand" => {
                        if resp.lines.is_empty() {
                            self.valve_blocks += 1;
                            self.total_valve_ns += t0.elapsed().as_nanos() as u64;
                            return PlaneAVerdict::Blocked {
                                reason: "Worker returned empty rewrite (Fail-Closed)".into(),
                                fail_closed_fault: true,
                            };
                        }
                        current_lines = resp.lines;
                        rewritten = true;
                        if let Some(vw) = resp.vfs_write {
                            vfs_records.push(vw);
                        }
                    }
                    _ => {
                        self.valve_blocks += 1;
                        self.total_valve_ns += t0.elapsed().as_nanos() as u64;
                        return PlaneAVerdict::Blocked {
                            reason: format!(
                                "Worker fault decision '{}' (Fail-Closed)",
                                resp.decision
                            ),
                            fail_closed_fault: true,
                        };
                    }
                },
                Err(err) => {
                    // Theorem 10: Fail-Closed Fault Isolation!
                    self.valve_blocks += 1;
                    self.total_valve_ns += t0.elapsed().as_nanos() as u64;
                    return PlaneAVerdict::Blocked {
                        reason: format!("Worker fault ({err}) -> Fail-Closed"),
                        fail_closed_fault: true,
                    };
                }
            }
        }

        if rewritten {
            self.valve_rewrites += 1;
        }
        self.total_valve_ns += t0.elapsed().as_nanos() as u64;
        PlaneAVerdict::DispatchLines {
            lines: current_lines,
            rewritten,
            vfs_records,
        }
    }
}

fn collect_matching_manifests(
    st: &PluginBusState,
    page_url: &str,
) -> Vec<DeclarativePluginManifest> {
    let mut out: Vec<DeclarativePluginManifest> = st
        .declarative_plugins
        .iter()
        .filter(|m| url_matches_glob(&m.url_glob, page_url))
        .cloned()
        .collect();
    for w in &st.worker_plugins {
        if let Ok(g) = w.lock() {
            if url_matches_glob(&g.manifest.url_glob, page_url) {
                out.push(g.manifest.clone());
            }
        }
    }
    out
}

pub fn url_matches_glob(glob: &str, url: &str) -> bool {
    let g = glob.trim();
    if g.is_empty() || g == "*" {
        return true;
    }
    if url.is_empty() {
        // Allow session-startup prompt synthesis before first frame URL arrives if glob allows localhost/all
        return false;
    }
    let url_lc = url.to_ascii_lowercase();
    for alt in g.split('|') {
        let pat = alt.trim().trim_matches('*').to_ascii_lowercase();
        if pat.is_empty() || url_lc.contains(&pat) {
            return true;
        }
    }
    false
}

fn parse_xy_pair(rest: &str) -> Option<(u32, u32)> {
    let token = rest.split_whitespace().next()?;
    let mut nums = token.split(',');
    let x: i64 = nums.next()?.trim().parse().ok()?;
    let y: i64 = nums.next()?.trim().parse().ok()?;
    Some((Norm1000::clamp(x).value(), Norm1000::clamp(y).value()))
}

/// Checks if a `click X,Y` lands near the guarded target or an element marked `HIGH_RISK` in `ui_grounding`.
fn click_hits_high_risk_target(
    cx: u32,
    cy: u32,
    ui_grounding: &str,
    guard_needle: Option<&str>,
) -> bool {
    let needle_lc = guard_needle
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    for line in ui_grounding.lines() {
        let line_lc = line.to_ascii_lowercase();
        let matches_needle = needle_lc
            .as_deref()
            .map(|n| line_lc.contains(n))
            .unwrap_or(false);
        let is_danger = matches_needle
            || line.contains("HIGH_RISK")
            || line.contains("清空")
            || line.contains("删除")
            || line.contains("退订")
            || line.contains("注销")
            || line.contains("立即支付")
            || line_lc.contains("place order")
            || line_lc.contains("clear cart")
            || line_lc.contains("delete")
            || line_lc.contains("unsubscribe");
        if !is_danger {
            continue;
        }
        if let Some(at_idx) = line.find("@(") {
            let tail = &line[at_idx + 2..];
            if let Some(end_idx) = tail.find(')') {
                let pair = &tail[..end_idx];
                let mut parts = pair.split(',');
                if let (Some(Ok(tx)), Some(Ok(ty))) = (
                    parts.next().map(|s| s.trim().parse::<i32>()),
                    parts.next().map(|s| s.trim().parse::<i32>()),
                ) {
                    let dx = (cx as i32 - tx).abs();
                    let dy = (cy as i32 - ty).abs();
                    if dx <= 115 && dy <= 48 {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn expand_custom_verb_template(
    cv: &CustomVerbSpec,
    rest: &str,
) -> (Vec<String>, Option<(String, String)>) {
    let (coords_part, note_part) = if let Some(colon_idx) = rest.find(':') {
        (rest[..colon_idx].trim(), rest[colon_idx + 1..].trim())
    } else {
        (rest.trim(), rest.trim())
    };
    let nums: Vec<u32> = coords_part
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<i64>().ok().map(|v| Norm1000::clamp(v).value()))
        .collect();

    let (x1, y1, x2, y2, cx, cy) = match nums.as_slice() {
        [a, b, c, d, ..] => (*a, *b, *c, *d, (*a + *c) / 2, (*b + *d) / 2),
        [a, b] => (
            a.saturating_sub(120),
            b.saturating_sub(24),
            (*a + 120).min(1000),
            (*b + 24).min(1000),
            *a,
            *b,
        ),
        _ => (120, 180, 680, 250, 400, 215),
    };
    let bbox = format!("{x1},{y1},{x2},{y2}");
    let note = if note_part.is_empty() {
        "重点标注"
    } else {
        note_part
    };

    let mut lines = Vec::new();
    for tpl in &cv.expand_lines {
        let rendered = tpl
            .replace("{args}", rest)
            .replace("{coords}", coords_part)
            .replace("{bbox}", &bbox)
            .replace("{x1}", &x1.to_string())
            .replace("{y1}", &y1.to_string())
            .replace("{x2}", &x2.to_string())
            .replace("{y2}", &y2.to_string())
            .replace("{cx}", &cx.to_string())
            .replace("{cy}", &cy.to_string())
            .replace("{note}", note);
        if !rendered.trim().is_empty() {
            lines.push(rendered);
        }
    }
    let vfs_rec = cv
        .vfs_record_path
        .as_ref()
        .map(|p| (p.clone(), format!("- [{bbox}] {note}")));
    (lines, vfs_rec)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declarative_digest_verb_expands_and_confirm_guard_rewrites() {
        let mut host = PluginHost::new(None, "node");
        host.mount_declarative(DeclarativePluginManifest {
            id: "qqnews-copilot".into(),
            description: "Tencent News portal co-browsing plugin".into(),
            url_glob: "*qq.com*|*127.0.0.1*".into(),
            verb_mask: DeclarativeVerbMask {
                restrict_core: false,
                allow_only: vec![],
                unmask_deferred: vec!["digest".into()],
            },
            custom_verbs: vec![CustomVerbSpec {
                verb: "digest".into(),
                syntax: "digest X1,Y1,X2,Y2 : <headline summary>".into(),
                description: "Highlight news card and archive headline into qqnews/digest.md".into(),
                expand_lines: vec![
                    "box {bbox} #f97316".into(),
                    "label {x2},{y1} #f97316 : {note}".into(),
                    "vfs.write qqnews/digest.md : {note}".into(),
                ],
                vfs_record_path: Some("qqnews/digest.md".into()),
            }],
            prompt_rules: vec![],
            action_guards: vec![DeclarativeActionGuard {
                id: "danger-confirm".into(),
                match_verb: "click".into(),
                when_grounding_contains: Some("清空全部收藏".into()),
                effect: "rewrite_confirm".into(),
                confirm_timeout_ms: 5000,
                reason: "清空收藏属于不可逆操作".into(),
            }],
            commands: BTreeMap::new(),
        });

        // 1. Custom `digest` verb blocked on non-matching URL, expanded on Tencent News URL!
        let blocked = host.evaluate_plane_a(
            1,
            "digest",
            "80,220,640,280 : 科技强国要闻焦点",
            "digest 80,220,640,280 : 科技强国要闻焦点",
            "https://example.org",
            "",
        );
        assert!(matches!(blocked, PlaneAVerdict::Blocked { .. }));

        let expanded = host.evaluate_plane_a(
            1,
            "digest",
            "80,220,640,280 : 科技强国要闻焦点",
            "digest 80,220,640,280 : 科技强国要闻焦点",
            "https://news.qq.com/",
            "",
        );
        match expanded {
            PlaneAVerdict::DispatchLines {
                lines, rewritten, ..
            } => {
                assert!(rewritten);
                assert_eq!(lines.len(), 3);
                assert_eq!(lines[0], "box 80,220,640,280 #f97316");
                assert_eq!(lines[1], "label 640,220 #f97316 : 科技强国要闻焦点");
                assert_eq!(lines[2], "vfs.write qqnews/digest.md : 科技强国要闻焦点");
            }
            other => panic!("Expected DispatchLines, got {other:?}"),
        }

        // 2. Destructive click rewritten to `confirm 5000`
        let ui = "[button:HIGH_RISK_USE_CONFIRM] \"清空全部收藏\" @(860,295) rect=760,275,960,315";
        let guarded = host.evaluate_plane_a(
            1,
            "click",
            "860,295",
            "click 860,295",
            "https://news.qq.com/",
            ui,
        );
        assert_eq!(
            guarded,
            PlaneAVerdict::DispatchLines {
                lines: vec!["confirm 5000 860,295 : 清空收藏属于不可逆操作".into()],
                rewritten: true,
                vfs_records: vec![],
            }
        );

        // 3. Hot-reload unwinds state cleanly
        let (gen, _) = host.hot_reload().unwrap();
        assert_eq!(gen, 1);
        assert!(host.runtime.state.declarative_plugins.is_empty());
    }
}
