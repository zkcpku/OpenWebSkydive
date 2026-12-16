#!/usr/bin/env node
/**
 * Midscene-Compatible `AgentOverChromeBridge` Quickstart Demo
 *
 * Drives your live desktop Chrome tab (preserving your cookies, extensions, SSO, and 2FA)
 * at Skydive speed (~15ms/click, 9-step AXTree fast-path `aiLocate` / `aiInput` / `aiTap` / `aiWaitFor`).
 *
 * Usage:
 *   1. Load `packages/chrome-extension/dist` in `chrome://extensions`
 *   2. Open `examples/playground.html` (or any web page) in Chrome
 *   3. In the OpenSkydive SidePanel, select `Gateway Bridge` and click `Connect`
 *   4. Run: `pnpm demo:bridge`
 */

import { AgentOverChromeBridge } from "../packages/omni-gateway/dist/src/index.js";

async function main() {
  const agent = new AgentOverChromeBridge({ port: 8787 });
  const wsUrl = await agent.start();
  console.log(`[OpenSkydive Bridge] Listening on ${wsUrl}`);
  console.log(`[OpenSkydive Bridge] Waiting for Chrome Extension SidePanel (Gateway Bridge mode) to connect...`);

  try {
    const tab = await agent.connectCurrentTab({ timeout: 60_000 });
    console.log(`[OpenSkydive Bridge] Attached to tab: "${tab.title}" (${tab.url})`);

    const ax = await agent.inspectAXTree();
    console.log(`[OpenSkydive Bridge] 9-Step Pruned AXTree (${ax.nodeCount} nodes):\n${ax.diffMarkdown}`);

    if (ax.diffMarkdown.includes("报销项目名称") || ax.diffMarkdown.includes("Expense Item")) {
      await agent.aiInput("算力租赁 Q4 集群", "报销项目名称", { clearFirst: true });
      await agent.aiInput("2560", "报销金额", { clearFirst: true });
      await agent.aiTap("提交报销单");
      const verified = await agent.aiWaitFor("已提交");
      console.log(`[OpenSkydive Bridge] Verified in ${verified.elapsedMs}ms: ${verified.matchedLine}`);
    }
  } finally {
    await agent.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
