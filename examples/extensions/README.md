# TypeScript Full-Duplex Extensions (`examples/extensions/`)

Single-file `DuplexExtension` plugins built on `@openskydive/protocol`, demonstrating synchronous `< 0.1 ms` inline valves, URL-reactive `VerbMask` composition, detached async tools, and zero-blocking telemetry:

| Extension | Hook Planes Used | Description |
|---|---|---|
| [deferred-verbs-extension.ts](deferred-verbs-extension.ts) | Plane 1 (`percept`) + Plane 2 (`registerVerb`, `before_compact`) | Keeps `cite` & `tag` hidden on general pages (`tier: "deferred"`) and unmasks them in `< 0.05 ms` on scholarly URLs (`arxiv.org`, `scholar.google`) |
| [ecommerce-budget-guard-extension.ts](ecommerce-budget-guard-extension.ts) | Plane 1 (`percept`, `before_action`) + Plane 2 (`registerVerb`, `before_compact`) | Unmasks `coupon` on shopping pages and rewrites raw checkout/clear-cart clicks into 5 s voice-cancellable `confirm 5000` countdowns |
| [pii-redactor-extension.ts](pii-redactor-extension.ts) | Plane 1 (`percept` + `setVerbMask`) | Scrubs card/phone/API-key PII before model ingestion and locks `*readonly-audit*` pages to read-only annotation verbs |
| [domain-reflex-extension.mjs](domain-reflex-extension.mjs) | Plane 1 (`before_action`) | Domain-aware inline guard rewriting destructive actions on financial/admin portals |
| [pin-compare-extension.mjs](pin-compare-extension.mjs) | Plane 2 (`registerVerb`, `vfs`) | Multi-tab product comparison pinboard writing structured Markdown tables to `vfs` |
| [flight-recorder-extension.mjs](flight-recorder-extension.mjs) | Plane 3 (`observe("*")`) | Zero-blocking session flight recorder exporting replayable JSONL timelines |
| [guide-mode-extension.mjs](guide-mode-extension.mjs) | Plane 1 (`setVerbMask`) | Co-browsing guide mode restricting actuation to Liquid Glass visual pointers (`platter`, `box`, `label`, `say`) |
