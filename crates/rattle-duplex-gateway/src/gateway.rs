//! Full-Duplex Realtime WebSocket Gateway & HTTP Telemetry/Control Server (`gateway.rs`).
//!
//! Sits between `@openskydive/chrome-extension` (or evaluation clients) and the upstream
//! multimodal model (`ws://127.0.0.1:8099/v1/realtime?duplex=1`), enforcing:
//!   - Monotonic `EpochFence` & `DisplayFrameFence`
//!   - Zero-regex O(1) `StreamDslParser`
//!   - Three-Plane `PluginHost` (URL-scoped `BitVerbMask`, Plane A fail-closed safety valve &
//!     custom verb macro expansion, Plane B `EXTENSION DSL VERBS` synthesis, LIFO `/api/reload`)
//!   - Plane C 4-track Perfetto span recorder & real-time TTFT telemetry

use crate::dsl_parser::{benchmark_parser_throughput, StreamDslParser, StreamParseEvent};
use crate::kernel::{EpochFence, MotorDecision, ThreeTierContext};
use crate::plugins::{PlaneAVerdict, PluginHost};
use crate::ws_codec::{
    accept_websocket_upgrade, connect_websocket_client, read_http_request, read_ws_frame,
    write_http_json, write_ws_frame, WsFrame,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PerfettoSpan {
    pub name: String,
    pub cat: String,
    pub tid: u32,
    pub ts_us: u64,
    pub dur_us: u64,
    pub args: Value,
}

pub struct SharedGatewayState {
    pub boot_instant: Instant,
    pub upstream_ws_url: String,
    pub fence: EpochFence,
    pub context: ThreeTierContext,
    pub plugins: PluginHost,
    pub active_url: String,
    pub latest_ui_grounding: String,
    pub base_client_instructions: String,
    pub last_synced_ext_block: String,
    pub turn_started_at: Option<Instant>,
    pub first_token_at: Option<Instant>,
    pub awaiting_first_token: bool,
    pub ttft_samples_ms: Vec<f64>,
    pub turn_e2e_samples_ms: Vec<f64>,
    pub prewarms_completed: u64,
    pub spans: Vec<PerfettoSpan>,
    pub task_start_us: u64,
    pub task_span_cursor: usize,
}

impl SharedGatewayState {
    pub fn new(
        upstream_ws_url: String,
        plugin_dir: Option<PathBuf>,
        node_bin: String,
    ) -> Self {
        Self {
            boot_instant: Instant::now(),
            upstream_ws_url,
            fence: EpochFence::boot(),
            context: ThreeTierContext::default(),
            plugins: PluginHost::new(plugin_dir, node_bin),
            active_url: "https://news.qq.com/".into(),
            latest_ui_grounding: String::new(),
            base_client_instructions: String::new(),
            last_synced_ext_block: String::new(),
            turn_started_at: None,
            first_token_at: None,
            awaiting_first_token: false,
            ttft_samples_ms: Vec::new(),
            turn_e2e_samples_ms: Vec::new(),
            prewarms_completed: 0,
            spans: Vec::new(),
            task_start_us: 0,
            task_span_cursor: 0,
        }
    }

    pub fn now_us(&self) -> u64 {
        self.boot_instant.elapsed().as_micros() as u64
    }

    pub fn record_span(
        &mut self,
        name: impl Into<String>,
        cat: impl Into<String>,
        tid: u32,
        ts_us: u64,
        dur_us: u64,
        args: Value,
    ) {
        if self.spans.len() < 65536 {
            self.spans.push(PerfettoSpan {
                name: name.into(),
                cat: cat.into(),
                tid,
                ts_us,
                dur_us: dur_us.max(1),
                args,
            });
        }
    }

    pub fn telemetry_json(&mut self) -> Value {
        let mask = self.plugins.effective_mask_for_url(&self.active_url);
        let active_verbs = self.plugins.runtime.state.registry.active_verb_names(&mask);
        let avg_valve_us = if self.plugins.valve_invocations > 0 {
            (self.plugins.total_valve_ns as f64 / self.plugins.valve_invocations as f64) / 1000.0
        } else {
            0.0
        };
        let avg_ttft_ms = if !self.ttft_samples_ms.is_empty() {
            self.ttft_samples_ms.iter().sum::<f64>() / (self.ttft_samples_ms.len() as f64)
        } else {
            0.0
        };
        json!({
            "ok": true,
            "engine": "rattle-duplex-gateway",
            "upstream": self.upstream_ws_url,
            "epoch": self.fence.epoch,
            "generation": self.plugins.runtime.generation,
            "frame_seq": self.fence.frame_seq,
            "frames_received": self.fence.frames_received,
            "frames_deduped": self.fence.frames_deduped,
            "stale_drops": self.fence.stale_drops,
            "steer_preemptions": self.fence.steer_preemptions,
            "mounted_plugins": self.plugins.runtime.mounted_ids(),
            "active_url": self.active_url,
            "active_verbs": active_verbs,
            "valve_invocations": self.plugins.valve_invocations,
            "valve_rewrites": self.plugins.valve_rewrites,
            "valve_blocks": self.plugins.valve_blocks,
            "avg_valve_us": (avg_valve_us * 1000.0).round() / 1000.0,
            "ttft_samples_ms": self.ttft_samples_ms,
            "avg_ttft_ms": (avg_ttft_ms * 100.0).round() / 100.0,
            "prewarms_completed": self.prewarms_completed,
            "turn_e2e_samples_ms": self.turn_e2e_samples_ms,
            "committed_count": self.fence.committed_ledger.len(),
            "committed_tail": self.fence.committed_ledger.iter().rev().take(12).cloned().collect::<Vec<_>>(),
            "vfs": self.context.vfs,
            "clean_prefix_hash": format!("{:016x}", self.context.clean_prefix_hash()),
        })
    }

    pub fn perfetto_json(&self) -> Value {
        let mut events = vec![
            json!({"name":"thread_name","ph":"M","pid":1,"tid":1,"args":{"name":"1_Sensory_Stream"}}),
            json!({"name":"thread_name","ph":"M","pid":1,"tid":2,"args":{"name":"2_FullDuplex_Model"}}),
            json!({"name":"thread_name","ph":"M","pid":1,"tid":3,"args":{"name":"3_Inline_Valve"}}),
            json!({"name":"thread_name","ph":"M","pid":1,"tid":4,"args":{"name":"4_Inline_Fast_Tool"}}),
            json!({"name":"thread_name","ph":"M","pid":1,"tid":5,"args":{"name":"5_Detached_Slow_Tool"}}),
        ];
        for sp in &self.spans {
            events.push(json!({
                "name": sp.name,
                "cat": sp.cat,
                "ph": "X",
                "pid": 1,
                "tid": sp.tid,
                "ts": sp.ts_us,
                "dur": sp.dur_us,
                "args": sp.args,
            }));
        }
        json!({
            "displayTimeUnit": "ms",
            "traceEvents": events,
        })
    }
}

pub fn run_gateway_server(
    listen_addr: &str,
    state: Arc<Mutex<SharedGatewayState>>,
) -> std::io::Result<()> {
    let listener = TcpListener::bind(listen_addr)?;
    println!(
        "[rattle-duplex-gateway] READY listening on ws://{listen_addr}/v1/realtime?duplex=1",
    );
    for incoming in listener.incoming() {
        let Ok(mut stream) = incoming else {
            continue;
        };
        let _ = stream.set_nodelay(true);
        let st_clone = Arc::clone(&state);
        thread::spawn(move || {
            handle_connection(&mut stream, st_clone);
        });
    }
    Ok(())
}

fn handle_connection(stream: &mut TcpStream, state: Arc<Mutex<SharedGatewayState>>) {
    let Ok(req) = read_http_request(stream) else {
        return;
    };
    if req.is_websocket_upgrade() {
        if accept_websocket_upgrade(stream, &req).is_ok() {
            if let Ok(client_owned) = stream.try_clone() {
                run_duplex_ws_bridge(client_owned, state);
            }
        }
        return;
    }

    // HTTP Control & Telemetry API
    let path_clean = req.path.split('?').next().unwrap_or("/");
    match (req.method.as_str(), path_clean) {
        ("GET", "/health") => {
            let body = json!({"ok": true, "service": "rattle-duplex-gateway"}).to_string();
            let _ = write_http_json(stream, 200, &body);
        }
        ("GET", "/api/telemetry") => {
            if let Ok(mut g) = state.lock() {
                let body = g.telemetry_json().to_string();
                let _ = write_http_json(stream, 200, &body);
            }
        }
        ("GET", "/api/perfetto") => {
            if let Ok(g) = state.lock() {
                let body = g.perfetto_json().to_string();
                let _ = write_http_json(stream, 200, &body);
            }
        }
        ("POST", "/api/reload") => {
            if let Ok(mut g) = state.lock() {
                let t_rel = Instant::now();
                let ts_us = g.now_us();
                match g.plugins.hot_reload() {
                    Ok((gen, count)) => {
                        let dur_us = t_rel.elapsed().as_micros() as u64;
                        g.record_span(
                            "hot_reload_lifo",
                            "lifecycle",
                            3,
                            ts_us,
                            dur_us,
                            json!({"generation": gen, "plugins": count}),
                        );
                        let body = json!({
                            "ok": true,
                            "generation": gen,
                            "loaded_plugins": count,
                            "dur_us": dur_us,
                            "mounted_plugins": g.plugins.runtime.mounted_ids(),
                        })
                        .to_string();
                        let _ = write_http_json(stream, 200, &body);
                    }
                    Err(err) => {
                        let body = json!({"ok": false, "error": err}).to_string();
                        let _ = write_http_json(stream, 400, &body);
                    }
                }
            }
        }
        ("POST", "/api/task_begin") => {
            if let Ok(mut g) = state.lock() {
                g.task_start_us = g.now_us();
                g.task_span_cursor = g.spans.len();
                let body = json!({
                    "ok": true,
                    "task_start_us": g.task_start_us,
                    "epoch": g.fence.epoch,
                    "generation": g.plugins.runtime.generation,
                })
                .to_string();
                let _ = write_http_json(stream, 200, &body);
            }
        }
        ("GET", "/api/task_spans") => {
            if let Ok(g) = state.lock() {
                let base = g.task_start_us;
                let slice: Vec<Value> = g.spans[g.task_span_cursor..]
                    .iter()
                    .map(|sp| {
                        json!({
                            "name": sp.name,
                            "cat": sp.cat,
                            "tid": sp.tid,
                            "rel_ts_us": sp.ts_us.saturating_sub(base),
                            "dur_us": sp.dur_us,
                            "args": sp.args,
                        })
                    })
                    .collect();
                let body = json!({
                    "ok": true,
                    "task_start_us": base,
                    "elapsed_us": g.now_us().saturating_sub(base),
                    "epoch": g.fence.epoch,
                    "generation": g.plugins.runtime.generation,
                    "stale_drops": g.fence.stale_drops,
                    "steer_preemptions": g.fence.steer_preemptions,
                    "valve_rewrites": g.plugins.valve_rewrites,
                    "valve_blocks": g.plugins.valve_blocks,
                    "ttft_last_ms": g.ttft_samples_ms.last().copied(),
                    "e2e_last_ms": g.turn_e2e_samples_ms.last().copied(),
                    "spans": slice,
                })
                .to_string();
                let _ = write_http_json(stream, 200, &body);
            }
        }
        ("GET", "/api/bench") => {
            let (lines_per_sec, ns_per_line) = benchmark_parser_throughput(400_000);
            let valve_ns = if let Ok(mut g) = state.lock() {
                let t0 = Instant::now();
                let n = 50_000usize;
                for _ in 0..n {
                    let _ = g.plugins.evaluate_plane_a(
                        1,
                        "click",
                        "309,19",
                        "click 309,19",
                        "https://news.qq.com/",
                        "[nav] \"科技\" @(309,19)",
                    );
                }
                (t0.elapsed().as_nanos() as f64) / (n as f64)
            } else {
                0.0
            };
            let body = json!({
                "ok": true,
                "rust_parser_lines_per_sec": lines_per_sec.round(),
                "rust_parser_ns_per_line": (ns_per_line * 100.0).round() / 100.0,
                "plane_a_valve_ns_per_action": (valve_ns * 100.0).round() / 100.0,
            })
            .to_string();
            let _ = write_http_json(stream, 200, &body);
        }
        _ => {
            let body = json!({"ok": false, "error": "Not found", "path": path_clean}).to_string();
            let _ = write_http_json(stream, 400, &body);
        }
    }
}

fn run_duplex_ws_bridge(client_stream: TcpStream, state: Arc<Mutex<SharedGatewayState>>) {
    let upstream_url = match state.lock() {
        Ok(g) => g.upstream_ws_url.clone(),
        Err(_) => return,
    };
    let Ok(upstream_stream) = connect_websocket_client(&upstream_url) else {
        let mut cs = client_stream;
        let err_msg = json!({
            "type": "error",
            "code": "upstream_unreachable",
            "message": format!("Cannot connect upstream Omni WS at {upstream_url}")
        })
        .to_string();
        let _ = write_ws_frame(&mut cs, &WsFrame::Text(err_msg), false);
        return;
    };

    let Ok(mut client_reader) = client_stream.try_clone() else {
        return;
    };
    let client_writer = Arc::new(Mutex::new(client_stream));

    let Ok(mut upstream_reader) = upstream_stream.try_clone() else {
        return;
    };
    let upstream_writer = Arc::new(Mutex::new(upstream_stream));

    let parser = Arc::new(Mutex::new(StreamDslParser::new()));

    // Thread B: Upstream (`Qwen3-VL-4B` :8099) -> Rattle Kernel & Plane A Valve -> Client (Chrome MV3)
    let st_up = Arc::clone(&state);
    let cw_up = Arc::clone(&client_writer);
    let uw_pong = Arc::clone(&upstream_writer);
    let parser_up = Arc::clone(&parser);
    let up_handle = thread::spawn(move || {
        while let Ok(frame) = read_ws_frame(&mut upstream_reader) {
            match frame {
                WsFrame::Ping(p) => {
                    if let Ok(mut uw) = uw_pong.lock() {
                        let _ = write_ws_frame(&mut uw, &WsFrame::Pong(p), true);
                    }
                }
                WsFrame::Close => {
                    if let Ok(mut cw) = cw_up.lock() {
                        let _ = write_ws_frame(&mut cw, &WsFrame::Close, false);
                    }
                    break;
                }
                WsFrame::Text(txt) => {
                    let outbound_frames =
                        process_upstream_json(&txt, &st_up, &parser_up);
                    if let Ok(mut cw) = cw_up.lock() {
                        for out_txt in outbound_frames {
                            if write_ws_frame(&mut cw, &WsFrame::Text(out_txt), false).is_err() {
                                return;
                            }
                        }
                    }
                }
                WsFrame::Binary(b) => {
                    if let Ok(mut cw) = cw_up.lock() {
                        let _ = write_ws_frame(&mut cw, &WsFrame::Binary(b), false);
                    }
                }
                WsFrame::Pong(_) => {}
            }
        }
    });

    // Thread A: Client (Chrome MV3) -> Frame Fence & Plane B Synthesis -> Upstream (`:8099`)
    while let Ok(frame) = read_ws_frame(&mut client_reader) {
        match frame {
            WsFrame::Ping(p) => {
                if let Ok(mut cw) = client_writer.lock() {
                    let _ = write_ws_frame(&mut cw, &WsFrame::Pong(p), false);
                }
            }
            WsFrame::Close => {
                if let Ok(mut uw) = upstream_writer.lock() {
                    let _ = write_ws_frame(&mut uw, &WsFrame::Close, true);
                }
                break;
            }
            WsFrame::Text(txt) => {
                let upstream_msgs = process_client_json(&txt, &state, &parser);
                if let Ok(mut uw) = upstream_writer.lock() {
                    for msg in upstream_msgs {
                        if write_ws_frame(&mut uw, &WsFrame::Text(msg), true).is_err() {
                            break;
                        }
                    }
                }
            }
            WsFrame::Binary(b) => {
                if let Ok(mut uw) = upstream_writer.lock() {
                    let _ = write_ws_frame(&mut uw, &WsFrame::Binary(b), true);
                }
            }
            WsFrame::Pong(_) => {}
        }
    }

    let _ = up_handle.join();
}

fn process_client_json(
    raw_txt: &str,
    state: &Arc<Mutex<SharedGatewayState>>,
    parser: &Arc<Mutex<StreamDslParser>>,
) -> Vec<String> {
    let Ok(mut val) = serde_json::from_str::<Value>(raw_txt) else {
        return vec![raw_txt.to_string()];
    };
    let msg_type = val
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let Ok(mut st) = state.lock() else {
        return vec![raw_txt.to_string()];
    };
    let ts_us = st.now_us();

    let mut extra_sync_msg: Option<String> = None;

    match msg_type.as_str() {
        "session.update" => {
            if let Some(sess_obj) = val.get_mut("session").and_then(|s| s.as_object_mut()) {
                let raw_inst = sess_obj
                    .get("instructions")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                st.base_client_instructions = raw_inst.clone();
                let ext_block = st.plugins.synthesize_extension_prompt_block(&st.active_url);
                st.last_synced_ext_block = ext_block.clone();
                if !ext_block.is_empty() && !raw_inst.contains("EXTENSION DSL VERBS") {
                    sess_obj.insert(
                        "instructions".into(),
                        Value::String(format!("{raw_inst}\n\n{ext_block}")),
                    );
                }
            }
            return vec![val.to_string()];
        }
        "input_audio_buffer.append" => {
            if let Some(u) = val.get("url").and_then(|v| v.as_str()) {
                if !u.is_empty() {
                    maybe_update_url_and_sync(&mut st, &format!("url={u}"), &mut extra_sync_msg);
                }
            }
            if let Some(ui) = val.get("ui_grounding").and_then(|u| u.as_str()) {
                if !ui.is_empty() {
                    maybe_update_url_and_sync(&mut st, ui, &mut extra_sync_msg);
                    st.latest_ui_grounding = ui.to_string();
                }
            }
            if let Some(frames) = val.get("video_frames").and_then(|f| f.as_array()) {
                if let Some(first_b64) = frames.first().and_then(|x| x.as_str()) {
                    let t_f = Instant::now();
                    let next_seq = st.fence.frame_seq + 1;
                    let accepted = st.fence.observe_frame(next_seq, first_b64.as_bytes());
                    let dur_us = t_f.elapsed().as_micros() as u64;
                    let fseq = st.fence.frame_seq;
                    st.record_span(
                        if accepted { "frame_accept" } else { "frame_deduped" },
                        "perception",
                        1,
                        ts_us,
                        dur_us,
                        json!({"seq": fseq, "accepted": accepted}),
                    );
                }
            }
        }
        "input.text.append" => {
            if let Some(ui) = val.get("ui_grounding").and_then(|u| u.as_str()) {
                if !ui.is_empty() {
                    st.latest_ui_grounding = ui.to_string();
                }
            }
            if let Some(text) = val.get("text").and_then(|t| t.as_str()) {
                maybe_update_url_and_sync(&mut st, text, &mut extra_sync_msg);
                if is_semantic_abort_clause(text) {
                    let old_ep = st.fence.epoch;
                    let new_ep = st.fence.preempt_steer();
                    if let Ok(mut p) = parser.lock() {
                        let _ = p.preempt(old_ep);
                    }
                    st.record_span(
                        "steer_preempt",
                        "epoch",
                        3,
                        ts_us,
                        8,
                        json!({"old_epoch": old_ep, "new_epoch": new_ep}),
                    );
                } else {
                    st.context.append_clean_turn(format!("user: {}", text.trim()));
                    st.turn_started_at = Some(Instant::now());
                    st.first_token_at = None;
                    st.awaiting_first_token = true;
                    st.record_span(
                        "user_clause",
                        "sensory",
                        1,
                        ts_us,
                        45,
                        json!({"len": text.len()}),
                    );
                }
            }
        }
        "conversation.item.create" => {
            if let Some(content) = val
                .pointer("/item/content")
                .and_then(|c| c.as_array())
            {
                for part in content {
                    let ptype = part.get("type").and_then(|t| t.as_str()).unwrap_or("");
                    if ptype == "input_text" {
                        if let Some(t) = part.get("text").and_then(|x| x.as_str()) {
                            maybe_update_url_and_sync(&mut st, t, &mut extra_sync_msg);
                            if t.contains("Visible UI Elements") {
                                st.latest_ui_grounding = t.to_string();
                            }
                            st.context.append_clean_turn(format!(
                                "user: {}",
                                t.lines().next().unwrap_or("").trim()
                            ));
                        }
                    } else if ptype == "input_image" {
                        if let Some(img) = part.get("image_url").and_then(|x| x.as_str()) {
                            let next_seq = st.fence.frame_seq + 1;
                            let accepted = st.fence.observe_frame(next_seq, img.as_bytes());
                            let fseq = st.fence.frame_seq;
                            st.record_span(
                                if accepted { "frame_accept" } else { "frame_deduped" },
                                "perception",
                                1,
                                ts_us,
                                12,
                                json!({"seq": fseq}),
                            );
                        }
                    }
                }
            }
        }
        "response.create" | "input_audio_buffer.commit" => {
            st.turn_started_at = Some(Instant::now());
            st.first_token_at = None;
            st.awaiting_first_token = true;
            st.record_span(
                "user_clause",
                "sensory",
                1,
                ts_us,
                35,
                json!({"trigger": msg_type}),
            );
        }
        "response.cancel" => {
            let old_ep = st.fence.epoch;
            let new_ep = st.fence.preempt_steer();
            if let Ok(mut p) = parser.lock() {
                let _ = p.preempt(old_ep);
            }
            st.record_span(
                "response_cancel_steer",
                "epoch",
                3,
                ts_us,
                6,
                json!({"old_epoch": old_ep, "new_epoch": new_ep}),
            );
        }
        _ => {}
    }

    let mut out = Vec::with_capacity(2);
    if let Some(sync_m) = extra_sync_msg {
        out.push(sync_m);
    }
    out.push(raw_txt.to_string());
    out
}

fn maybe_update_url_and_sync(
    st: &mut SharedGatewayState,
    text: &str,
    extra_sync_msg: &mut Option<String>,
) {
    let extracted_opt = if let Some(url_idx) = text.find("url=") {
        let after = &text[url_idx + 4..];
        let end = after
            .find(|c: char| c == ']' || c.is_whitespace())
            .unwrap_or(after.len());
        Some(after[..end].trim())
    } else if let Some(u_idx) = text.find("URL:") {
        let after = text[u_idx + 4..].trim_start();
        let end = after
            .find(|c: char| c == ']' || c.is_whitespace())
            .unwrap_or(after.len());
        Some(after[..end].trim())
    } else {
        None
    };
    if let Some(extracted) = extracted_opt {
        if !extracted.is_empty() && extracted != st.active_url {
            st.active_url = extracted.to_string();
            let new_block = st.plugins.synthesize_extension_prompt_block(&st.active_url);
            if new_block != st.last_synced_ext_block {
                st.last_synced_ext_block = new_block.clone();
                let merged = if new_block.is_empty() {
                    st.base_client_instructions.clone()
                } else {
                    format!("{}\n\n{new_block}", st.base_client_instructions)
                };
                *extra_sync_msg = Some(
                    json!({
                        "type": "session.update",
                        "session": { "instructions": merged }
                    })
                    .to_string(),
                );
            }
        }
    }
}

fn process_upstream_json(
    raw_txt: &str,
    state: &Arc<Mutex<SharedGatewayState>>,
    parser: &Arc<Mutex<StreamDslParser>>,
) -> Vec<String> {
    let Ok(val) = serde_json::from_str::<Value>(raw_txt) else {
        return vec![raw_txt.to_string()];
    };
    let msg_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");

    match msg_type {
        "conversation.item.input_audio_transcription.completed" => {
            if let Some(transcript) = val.get("transcript").and_then(|t| t.as_str()) {
                if let Ok(mut st) = state.lock() {
                    let ts_us = st.now_us();
                    let is_cc = val
                        .get("course_correction")
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false);
                    let raw_tr = val
                        .get("raw_transcript")
                        .and_then(|t| t.as_str())
                        .unwrap_or(transcript);
                    st.record_span(
                        if is_cc { "course_correction_asr" } else { "spoken_clause_asr" },
                        "sensory",
                        1,
                        ts_us.saturating_sub(55_000),
                        55_000,
                        json!({"transcript": transcript, "raw": raw_tr}),
                    );
                    if is_cc {
                        let old_ep = st.fence.epoch;
                        let new_ep = st.fence.advance_turn_epoch();
                        st.context
                            .append_supersede_marker(new_ep, transcript.trim());
                        st.record_span(
                            "course_correction",
                            "epoch",
                            3,
                            ts_us,
                            10,
                            json!({"old_epoch": old_ep, "new_epoch": new_ep, "from": raw_tr, "to": transcript}),
                        );
                    }
                    if is_pure_abort_transcript(transcript) {
                        let old_ep = st.fence.epoch;
                        let new_ep = st.fence.preempt_steer();
                        if let Ok(mut p) = parser.lock() {
                            let _ = p.preempt(old_ep);
                        }
                        st.record_span(
                            "steer_preempt",
                            "epoch",
                            3,
                            ts_us,
                            12,
                            json!({"old_epoch": old_ep, "new_epoch": new_ep, "transcript": transcript}),
                        );
                        let cursor = st.task_span_cursor;
                        for sp in st.spans.iter_mut().skip(cursor) {
                            if sp.name == "async_confirm_gate" && sp.ts_us < ts_us && sp.ts_us + sp.dur_us > ts_us {
                                sp.dur_us = ts_us.saturating_sub(sp.ts_us).max(10_000);
                            }
                        }
                    } else {
                        st.fence.clear_nav_fence();
                        st.context.append_clean_turn(format!("user: {}", transcript.trim()));
                        st.turn_started_at = Some(Instant::now());
                        st.first_token_at = None;
                        st.awaiting_first_token = true;
                    }
                }
            }
            vec![raw_txt.to_string()]
        }
        "response.output_text.delta" | "response.text.delta" => {
            let Some(delta) = val.get("delta").and_then(|d| d.as_str()) else {
                return vec![raw_txt.to_string()];
            };
            let current_epoch = if let Ok(mut st) = state.lock() {
                if st.awaiting_first_token {
                    st.awaiting_first_token = false;
                    let ft_now = Instant::now();
                    st.first_token_at = Some(ft_now);
                    if let Some(t0) = st.turn_started_at {
                        let ttft = t0.elapsed().as_secs_f64() * 1000.0;
                        st.ttft_samples_ms.push((ttft * 100.0).round() / 100.0);
                        let now_us = st.now_us();
                        let dur_us = (ttft * 1000.0) as u64;
                        st.record_span(
                            "qwen_ttft",
                            "cognitive",
                            2,
                            now_us.saturating_sub(dur_us),
                            dur_us,
                            json!({"ttft_ms": (ttft * 100.0).round() / 100.0}),
                        );
                    }
                }
                st.fence.epoch
            } else {
                1
            };

            let events = if let Ok(mut p) = parser.lock() {
                p.feed_chunk(current_epoch, delta)
            } else {
                return vec![raw_txt.to_string()];
            };

            dispatch_parsed_events(msg_type, events, state)
        }
        "response.prewarm.done" => {
            if let Ok(mut st) = state.lock() {
                st.prewarms_completed += 1;
                let dur_ms = val.get("dur_ms").and_then(|v| v.as_f64()).unwrap_or(150.0);
                let dur_us = (dur_ms * 1000.0) as u64;
                let now_us = st.now_us();
                st.record_span(
                    "co_speech_prewarm",
                    "cognitive",
                    2,
                    now_us.saturating_sub(dur_us),
                    dur_us.max(1000),
                    json!({"dur_ms": dur_ms}),
                );
            }
            Vec::new()
        }
        "response.done" => {
            let current_epoch = state.lock().map(|s| s.fence.epoch).unwrap_or(1);
            let trailing = if let Ok(mut p) = parser.lock() {
                p.flush_eof(current_epoch)
            } else {
                Vec::new()
            };
            let mut out = dispatch_parsed_events("response.output_text.delta", trailing, state);
            if let Ok(mut st) = state.lock() {
                if let Some(ft) = st.first_token_at.take() {
                    let dec_us = ft.elapsed().as_micros() as u64;
                    let now_us = st.now_us();
                    st.record_span(
                        "qwen_decode",
                        "cognitive",
                        2,
                        now_us.saturating_sub(dec_us),
                        dec_us.max(20),
                        json!({"decode_ms": (dec_us as f64 / 1000.0 * 100.0).round() / 100.0}),
                    );
                }
                if let Some(t0) = st.turn_started_at.take() {
                    let e2e = t0.elapsed().as_secs_f64() * 1000.0;
                    st.turn_e2e_samples_ms.push((e2e * 100.0).round() / 100.0);
                }
                st.awaiting_first_token = false;
            }
            out.push(raw_txt.to_string());
            out
        }
        _ => vec![raw_txt.to_string()],
    }
}

fn dispatch_parsed_events(
    delta_msg_type: &str,
    events: Vec<StreamParseEvent>,
    state: &Arc<Mutex<SharedGatewayState>>,
) -> Vec<String> {
    let mut outbound = Vec::new();
    let Ok(mut st) = state.lock() else {
        return outbound;
    };

    for ev in events {
        match ev {
            StreamParseEvent::SpeculativeBegin { epoch, verb } => {
                let _ = st.fence.stage_speculative(epoch, verb);
            }
            StreamParseEvent::SpeculativeDelta { epoch, raw_partial } => {
                let _ = st.fence.stage_speculative(epoch, raw_partial);
            }
            StreamParseEvent::SpeculativeCancelled { .. } => {}
            StreamParseEvent::ActionReady {
                epoch,
                verb,
                rest,
                raw_line,
            } => {
                let valve_ts_us = st.now_us();
                let t_valve = Instant::now();
                let url = st.active_url.clone();
                let grounding = st.latest_ui_grounding.clone();

                let verdict = st
                    .plugins
                    .evaluate_plane_a(epoch, &verb, &rest, &raw_line, &url, &grounding);
                let valve_dur_us = t_valve.elapsed().as_micros() as u64;

                match verdict {
                    PlaneAVerdict::Blocked {
                        reason,
                        fail_closed_fault,
                    } => {
                        st.record_span(
                            "valve_blocked",
                            "plane_a",
                            3,
                            valve_ts_us,
                            valve_dur_us,
                            json!({"verb": verb, "reason": reason, "fault": fail_closed_fault}),
                        );
                    }
                    PlaneAVerdict::DispatchLines {
                        lines,
                        rewritten,
                        vfs_records,
                    } => {
                        st.record_span(
                            if rewritten { "valve_rewrite" } else { "valve_pass" },
                            "plane_a",
                            3,
                            valve_ts_us,
                            valve_dur_us,
                            json!({"verb": verb, "out_lines": lines.len()}),
                        );
                        for (vpath, vcontent) in vfs_records {
                            st.context.write_vfs(vpath, vcontent, true);
                        }
                        for line in lines {
                            let (req_coords, trig_nav) =
                                classify_line_nav_and_coords(&line, &grounding);
                            match st
                                .fence
                                .step_motor_fenced(epoch, &line, req_coords, trig_nav)
                            {
                                MotorDecision::Accepted(committed_line) => {
                                    let is_slow_async = committed_line.starts_with("vfs.write ")
                                        || committed_line.starts_with("confirm ")
                                        || committed_line.starts_with("task ");
                                    let commit_ts_us = st.now_us();
                                    let mut vfs_dur_us = 180u64;
                                    if let Some(rest_vfs) = committed_line.strip_prefix("vfs.write ") {
                                        let t_vfs = Instant::now();
                                        if let Some((p, c)) = rest_vfs.split_once(':') {
                                            st.context.write_vfs(p.trim(), c.trim(), true);
                                        }
                                        vfs_dur_us = (t_vfs.elapsed().as_micros() as u64).max(120);
                                    }
                                    st.context
                                        .append_clean_turn(format!("assistant: {committed_line}"));
                                    if is_slow_async {
                                        let async_dur = if committed_line.starts_with("confirm ") {
                                            5_000_000u64
                                        } else {
                                            vfs_dur_us
                                        };
                                        st.record_span(
                                            if committed_line.starts_with("confirm ") {
                                                "async_confirm_gate"
                                            } else {
                                                "async_vfs_write"
                                            },
                                            "slow_tool",
                                            5,
                                            commit_ts_us,
                                            async_dur,
                                            json!({"line": committed_line, "epoch": epoch}),
                                        );
                                    } else {
                                        st.record_span(
                                            "fast_motor",
                                            "motor",
                                            4,
                                            commit_ts_us,
                                            420,
                                            json!({"line": committed_line, "epoch": epoch}),
                                        );
                                    }
                                    outbound.push(
                                        json!({
                                            "type": delta_msg_type,
                                            "delta": format!("{committed_line}\n"),
                                        })
                                        .to_string(),
                                    );
                                }
                                MotorDecision::DroppedStaleNav { nav_seq } => {
                                    let drop_ts_us = st.now_us();
                                    st.record_span(
                                        "stale_nav_coord_drop",
                                        "motor",
                                        4,
                                        drop_ts_us,
                                        12,
                                        json!({"line": line, "nav_seq": nav_seq}),
                                    );
                                }
                                MotorDecision::DroppedStale { .. }
                                | MotorDecision::DroppedFuture { .. } => {
                                    let drop_ts_us = st.now_us();
                                    let cur_ep = st.fence.epoch;
                                    st.record_span(
                                        "stale_epoch_drop",
                                        "slow_tool",
                                        5,
                                        drop_ts_us,
                                        15,
                                        json!({"line": line, "ev_epoch": epoch, "cur_epoch": cur_ep}),
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    outbound
}

fn classify_line_nav_and_coords(line: &str, ui_grounding: &str) -> (bool, bool) {
    let trimmed = line.trim();
    let verb = trimmed
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let requires_fresh_coords = matches!(
        verb.as_str(),
        "click"
            | "double_click"
            | "move"
            | "hover"
            | "drag"
            | "box"
            | "platter"
            | "bg"
            | "circle"
            | "line"
            | "label"
            | "select"
    );
    let triggers_nav = match verb.as_str() {
        "back" | "goto" => true,
        "press" => trimmed.to_ascii_lowercase().ends_with(" enter"),
        "click" => {
            // Focusing a `[textbox]` / `[combobox]` or toggling an in-page `[button]` does NOT navigate;
            // clicking a `[nav]` channel or `[link` article navigates and fences trailing stale coords!
            let rest = trimmed[verb.len()..].trim();
            let coords_opt: Option<(i32, i32)> = rest.split_once(',').and_then(|(sx, sy)| {
                let x = sx.trim().parse::<i32>().ok()?;
                let y = sy
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .parse::<i32>()
                    .ok()?;
                Some((x, y))
            });
            if let Some((cx, cy)) = coords_opt {
                ui_grounding.lines().any(|gl| {
                    let s = gl.trim();
                    if !(s.starts_with("[nav]") || s.starts_with("[link")) {
                        return false;
                    }
                    if let Some(at_idx) = s.find("@(") {
                        let tail = &s[at_idx + 2..];
                        if let Some(end_idx) = tail.find(')') {
                            if let Some((gx_s, gy_s)) = tail[..end_idx].split_once(',') {
                                if let (Ok(gx), Ok(gy)) =
                                    (gx_s.trim().parse::<i32>(), gy_s.trim().parse::<i32>())
                                {
                                    return (gx - cx).abs() <= 24 && (gy - cy).abs() <= 18;
                                }
                            }
                        }
                    }
                    false
                })
            } else {
                false
            }
        }
        _ => false,
    };
    (requires_fresh_coords, triggers_nav)
}

fn is_pure_abort_transcript(txt: &str) -> bool {
    let clean: String = txt
        .chars()
        .filter(|c| !c.is_whitespace() && !"，,。！!？?；;、…—-\"'".contains(*c))
        .collect::<String>()
        .to_ascii_lowercase();
    if clean.is_empty() {
        return false;
    }
    // Reject conversational opinion / non-abort statements (e.g. "不我觉得这篇挺好的", "这篇取消限购的新闻")
    if [
        "我觉得",
        "挺好",
        "有意思",
        "不错",
        "不用擦",
        "不算",
        "取消政策",
        "取消限购",
        "关于取消",
        "ithink",
        "looksgood",
        "looksgreat",
        "cancellationpolicy",
    ]
    .iter()
    .any(|p| clean.contains(p))
    {
        return false;
    }
    let has_abort = [
        "停一下",
        "听一下取消",
        "停下",
        "先停",
        "快停",
        "等一下取消",
        "等等取消",
        "别删",
        "别清",
        "别退订",
        "不要删",
        "不要清",
        "千万别",
        "取消操作",
        "取消删除",
        "stop",
        "cancel",
        "abort",
    ]
    .iter()
    .any(|k| clean.contains(k))
        || clean == "取消"
        || clean == "算了别点了"
        || clean == "等一下别点";
    if !has_abort {
        return false;
    }
    let has_replacement = [
        "改成", "换成", "重新", "擦掉", "清除", "退回", "返回", "切到", "切换", "点开", "打开", "点击", "搜索", "搜一下", "框出", "圈出", "高亮", "标黄", "画一", "摘录", "收录", "移到", "悬停", "指一下", "输入", "往下", "往上",
    ]
    .iter()
    .any(|k| clean.contains(k));
    !has_replacement
}

fn is_semantic_abort_clause(txt: &str) -> bool {
    let lc = txt.trim().to_ascii_lowercase();
    const KEYWORDS: [&str; 12] = [
        "停一下",
        "停下",
        "先停",
        "等一下",
        "别点",
        "不要点",
        "取消",
        "算了",
        "stop",
        "cancel",
        "abort",
        "undo",
    ];
    KEYWORDS.iter().any(|k| lc == *k || lc.starts_with(k))
}
