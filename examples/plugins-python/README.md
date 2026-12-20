# Python Full-Duplex Plugins (`examples/plugins-python/`)

Zero-dependency Python plugin examples built on `openskydive` (`python/openskydive/`), matching the TypeScript (`examples/extensions/`) and Rattle/Rust (`examples/rattle-plugins/`) extension APIs 1-to-1:

| File | Hook Planes Used | Capabilities Demonstrated |
|---|---|---|
| [ecommerce_budget_guard.py](ecommerce_budget_guard.py) | Plane 1 (`percept`, `before_action`) + Plane 2 (`register_verb`, `before_compact`) + Plane 3 (`observe`) | Unmasks deferred `coupon <CODE>` on `/shop`, rewrites raw checkout/clear-cart `click` into a 5 s voice-cancellable `confirm 5000` ring, and preserves cart audit notes across context resets |
| [pii_redactor_readonly.py](pii_redactor_readonly.py) | Plane 1 (`percept` + `set_verb_mask`) | Scrubs card/phone/API-key PII in `< 0.05 ms` before model ingestion and locks `*audit*` pages to read-only verbs while preserving `PINNED_SAFETY_MASK` (`confirm`, `stop`, `idle`, `release`) |
| [issue_triage_copilot.py](issue_triage_copilot.py) | Plane 1 (`percept`) + Plane 2 (`execution_mode="detach"`) | Dual-speed tool execution on `DevHub`: emits `box` + `label` inline (`< 1 ms`) while detaching async Markdown triage logging with `signal.aborted` epoch cancellation |
| [flame_trace_observer.py](flame_trace_observer.py) | Plane 3 (`observe("*")`, `register_command`) | Zero-blocking telemetry ring buffer off the motor path with `/trace-summary` inspection |

## Run Demo

```bash
python3 ./examples/plugins-python/run_plugins_demo.py
```
