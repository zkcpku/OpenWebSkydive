use rattle_duplex_gateway::plugins::{PlaneAVerdict, PluginHost};
use std::path::PathBuf;

fn find_node_bin() -> String {
    for c in [
        "/Users/tencent_go/.local/bin/node",
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "node",
    ] {
        if std::path::Path::new(c).exists() {
            return c.to_string();
        }
    }
    "node".to_string()
}

#[test]
fn loads_all_three_example_plugins_including_node_worker_and_hot_reloads() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let plugin_dir = manifest_dir
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("examples")
        .join("rattle-plugins");
    let mut host = PluginHost::new(Some(plugin_dir), find_node_bin());

    assert_eq!(host.runtime.mounted_ids().len(), 4);

    // 0. Scoped VerbMask restriction on readonly-audit.local blocks `click` but preserves pinned `confirm`!
    let v_ro_click = host.evaluate_plane_a(
        1,
        "click",
        "400,300",
        "click 400,300",
        "https://readonly-audit.local/doc",
        "",
    );
    assert!(matches!(v_ro_click, PlaneAVerdict::Blocked { .. }));
    let v_ro_confirm = host.evaluate_plane_a(
        1,
        "confirm",
        "5000 400,300 : check",
        "confirm 5000 400,300 : check",
        "https://readonly-audit.local/doc",
        "",
    );
    assert!(matches!(v_ro_confirm, PlaneAVerdict::DispatchLines { .. }));

    // 1. Declarative `digest` verb expands on Tencent News URL
    let v_digest = host.evaluate_plane_a(
        1,
        "digest",
        "90,200,660,260 : 年度十大科学突破中国占两席",
        "digest 90,200,660,260 : 年度十大科学突破中国占两席",
        "https://news.qq.com/",
        "",
    );
    match v_digest {
        PlaneAVerdict::DispatchLines { lines, rewritten, vfs_records } => {
            assert!(rewritten);
            assert_eq!(lines.len(), 3);
            assert_eq!(vfs_records.len(), 1);
            assert_eq!(vfs_records[0].0, "qqnews/digest.md");
        }
        other => panic!("Unexpected digest verdict: {other:?}"),
    }

    // 2. External Node.js worker `radar` verb expands via NDJSON RPC!
    let v_radar = host.evaluate_plane_a(
        2,
        "radar",
        "320,240 : 人工智能",
        "radar 320,240 : 人工智能",
        "https://news.qq.com/",
        "",
    );
    match v_radar {
        PlaneAVerdict::DispatchLines { lines, rewritten, vfs_records } => {
            assert!(rewritten);
            assert_eq!(lines.len(), 3);
            assert!(lines[0].starts_with("circle 320,240,32"));
            assert_eq!(vfs_records.len(), 1);
            assert_eq!(vfs_records[0].0, "qqnews/radar.md");
        }
        other => panic!("Unexpected radar verdict: {other:?}"),
    }

    // 3. External Node.js worker suppresses ad/tracker navigation
    let v_ad = host.evaluate_plane_a(
        2,
        "goto",
        "https://adclick.example.com/banner",
        "goto https://adclick.example.com/banner",
        "https://news.qq.com/",
        "",
    );
    assert!(matches!(v_ad, PlaneAVerdict::Blocked { fail_closed_fault: false, .. }));

    // 4. Hot-reload unwinds LIFO stack (terminating old worker) and reloads cleanly
    let (gen, loaded) = host.hot_reload().expect("hot_reload should succeed");
    assert_eq!(gen, 1);
    assert_eq!(loaded, 4);
}
