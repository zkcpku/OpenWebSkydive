import { CdpTabController } from "./cdp-controller.js";
import type {
  BgToPanelEvent,
  OverlayToBgMessage,
  PanelToBgMessage,
} from "./messages.js";

const panelPorts = new Set<chrome.runtime.Port>();

function broadcastToPanel(evt: BgToPanelEvent): void {
  if (evt.type === "panel.status") {
    chrome.action?.setBadgeText({ text: evt.attached ? "ON" : "" }).catch(() => {});
    if (evt.attached) {
      chrome.action?.setBadgeBackgroundColor({ color: "#10b981" }).catch(() => {});
    }
  }
  for (const port of panelPorts) {
    try {
      port.postMessage(evt);
    } catch {
      panelPorts.delete(port);
    }
  }
}

const cdp = new CdpTabController(broadcastToPanel);

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
});

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

chrome.commands?.onCommand.addListener((command) => {
  if (command === "preempt-ai") {
    cdp.onHumanConflict("escape", "Global shortcut Preempt AI triggered");
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "openskydive-panel") return;
  panelPorts.add(port);

  port.onMessage.addListener((msg: PanelToBgMessage) => {
    void handlePanelMessage(msg);
  });

  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
    if (panelPorts.size === 0) {
      void cdp.detach();
    }
  });
});

async function handlePanelMessage(msg: PanelToBgMessage): Promise<any> {
  switch (msg.type) {
    case "bg.attachActiveTab": {
      cdp.configure({
        cursorPreset: msg.cursorPreset,
        collapseSleep: msg.collapseSleep,
        visionScale: msg.visionScale,
        followActiveTab: msg.followActiveTab,
        elapsedCreditMs: msg.elapsedCreditMs,
      });
      const tabId = await cdp.attachToTab(msg.tabId);
      return { ok: true, tabId };
    }
    case "bg.prewarmTab": {
      if (msg.visionScale) cdp.configure({ visionScale: msg.visionScale });
      await cdp.prewarmActiveTabMetadata();
      return { ok: true };
    }
    case "bg.detachTab": {
      await cdp.detach();
      return { ok: true };
    }
    case "bg.executeUpdates": {
      cdp.enqueueBatch(msg.batchSeq, msg.updates, msg.preemptSequence);
      return { ok: true };
    }
    case "bg.preemptAll": {
      cdp.preemptAll(msg.reason);
      return { ok: true };
    }
    case "bg.setTaskBadge": {
      cdp.setTaskBadge(msg.badge);
      return { ok: true };
    }
    case "bg.setPickerMode": {
      cdp.setPickerMode(msg.enabled);
      return { ok: true };
    }
  }
}

chrome.runtime.onMessage.addListener(
  (msg: OverlayToBgMessage | PanelToBgMessage | { type: string }, _sender, sendResponse) => {
    if (msg.type === "overlay.humanConflict") {
      const m = msg as Extract<OverlayToBgMessage, { type: "overlay.humanConflict" }>;
      cdp.onHumanConflict(m.scope, m.reason);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "overlay.confirmDecision") {
      const m = msg as Extract<OverlayToBgMessage, { type: "overlay.confirmDecision" }>;
      cdp.onConfirmDecision(m.commandId, m.approved);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "overlay.userClearedAnnotations") {
      broadcastToPanel({ type: "panel.annotationsCleared" });
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "overlay.elementPicked") {
      const m = msg as Extract<OverlayToBgMessage, { type: "overlay.elementPicked" }>;
      cdp.onElementPicked(m.cssX, m.cssY, m.tag, m.label);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type.startsWith("bg.")) {
      handlePanelMessage(msg as PanelToBgMessage)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
      return true;
    }

    return false;
  }
);
