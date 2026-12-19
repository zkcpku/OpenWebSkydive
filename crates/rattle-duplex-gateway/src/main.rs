use rattle_duplex_gateway::dsl_parser::benchmark_parser_throughput;
use rattle_duplex_gateway::gateway::{run_gateway_server, SharedGatewayState};
use std::env;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

fn main() {
    let mut listen = String::from("127.0.0.1:8199");
    let mut upstream = String::from("ws://127.0.0.1:8099/v1/realtime?duplex=1");
    let mut plugin_dir: Option<PathBuf> = None;
    let mut node_bin = env::var("NODE_BIN").unwrap_or_else(|_| String::from("node"));
    let mut bench_only = false;

    let args: Vec<String> = env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--listen" if i + 1 < args.len() => {
                listen = args[i + 1].clone();
                i += 2;
            }
            "--upstream" if i + 1 < args.len() => {
                upstream = args[i + 1].clone();
                i += 2;
            }
            "--plugin-dir" if i + 1 < args.len() => {
                plugin_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--node-bin" if i + 1 < args.len() => {
                node_bin = args[i + 1].clone();
                i += 2;
            }
            "--bench-only" => {
                bench_only = true;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }

    if bench_only {
        let (lps, ns) = benchmark_parser_throughput(500_000);
        println!(
            "{}",
            serde_json::json!({
                "rust_parser_lines_per_sec": lps.round(),
                "rust_parser_ns_per_line": (ns * 100.0).round() / 100.0,
            })
        );
        return;
    }

    let state = Arc::new(Mutex::new(SharedGatewayState::new(
        upstream,
        plugin_dir,
        node_bin,
    )));
    if let Ok(g) = state.lock() {
        println!(
            "[rattle-duplex-gateway] Booted epoch={} generation={} mounted_plugins={:?}",
            g.fence.epoch,
            g.plugins.runtime.generation,
            g.plugins.runtime.mounted_ids()
        );
    }

    if let Err(err) = run_gateway_server(&listen, state) {
        eprintln!("[rattle-duplex-gateway] Fatal error: {err}");
        std::process::exit(1);
    }
}
