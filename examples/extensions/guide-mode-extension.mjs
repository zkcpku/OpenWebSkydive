/**
 * Example Single-File Full-Duplex Extension: Co-Pilot Guide Mode (`guide-mode-extension.mjs`)
 *
 * The Full-Duplex counterpart to `pi` Agent's `plan-mode` extension:
 *   - In half-duplex `pi`, `plan-mode` calls `pi.setActiveTools(["read", "grep"])` between turns
 *     so the model can inspect without mutating files.
 *   - In a continuous Full-Duplex stream, `/guide on` toggles zero-await (`< 0.05 ms`) Action
 *     Transmutation on `S_out(t)`: every autonomous `click X,Y` emitted by the model is rewritten
 *     on the fly into a non-invasive `circle X,Y,26 #f59e0b` visual highlight showing the human
 *     *where* to click, without pausing speech or restarting the session.
 */

import { coPilotGuideExtension } from "../../packages/protocol/dist/src/index.js";

export default coPilotGuideExtension({ name: "user:guide-mode" });

