import type {
  CommandStreamUpdate,
  CursorSpeedPreset,
  DslCommand,
  InputScope,
  PeekTabSummary,
  Point2D,
  ToolReceiptPayload,
  VisionScalePreset,
} from "@openskydive/protocol";

/** Background -> Content Script (`content-overlay.ts`) messages */
export type BgToOverlayMessage =
  | {
      type: "overlay.aiLease";
      scope: InputScope;
      target?: Point2D;
      durationMs: number;
    }
  | {
      type: "overlay.prepareClickAndAudit";
      x: number;
      y: number;
      button: "left" | "right" | "middle";
      checkGuardian: boolean;
    }
  | {
      type: "overlay.cursorMove";
      x: number;
      y: number;
      durationMs: number;
      taskBadge?: string;
    }
  | {
      type: "overlay.cursorAngle";
      degrees: number;
    }
  | {
      type: "overlay.clickBurst";
      x: number;
      y: number;
      button: "left" | "right" | "middle";
    }
  | {
      type: "overlay.drawCommand";
      id: string;
      command: DslCommand;
    }
  | {
      type: "overlay.inkDelta";
      id: string;
      points: Point2D[];
      color?: string;
    }
  | {
      type: "overlay.clearAll";
    }
  | {
      type: "overlay.confirmPrompt";
      commandId: string;
      x: number;
      y: number;
      durationMs: number;
      reason: string;
    }
  | {
      type: "overlay.confirmCancel";
    }
  | {
      type: "overlay.taskBadge";
      text: string | null;
    }
  | {
      type: "overlay.setPickerMode";
      enabled: boolean;
    };

/** Content Script -> Background messages */
export type OverlayToBgMessage =
  | {
      type: "overlay.humanConflict";
      scope: InputScope | "escape";
      reason: string;
    }
  | {
      type: "overlay.confirmDecision";
      commandId: string;
      approved: boolean;
    }
  | {
      type: "overlay.userClearedAnnotations";
    }
  | {
      type: "overlay.elementPicked";
      cssX: number;
      cssY: number;
      tag: string;
      label: string;
    };

/** SidePanel -> Background RPC messages */
export type PanelToBgMessage =
  | {
      type: "bg.attachActiveTab";
      tabId?: number;
      cursorPreset?: CursorSpeedPreset;
      collapseSleep?: boolean;
      visionScale?: VisionScalePreset;
      followActiveTab?: boolean;
      elapsedCreditMs?: number;
    }
  | {
      type: "bg.prewarmTab";
      visionScale?: VisionScalePreset;
    }
  | {
      type: "bg.detachTab";
    }
  | {
      type: "bg.executeUpdates";
      batchSeq: number;
      preemptSequence: number;
      updates: CommandStreamUpdate[];
    }
  | {
      type: "bg.preemptAll";
      reason: string;
    }
  | {
      type: "bg.setTaskBadge";
      badge: string | null;
    }
  | {
      type: "bg.setPickerMode";
      enabled: boolean;
    };

/** Background -> SidePanel broadcast events */
export type BgToPanelEvent =
  | {
      type: "panel.screencastFrame";
      frameSeq: number;
      captureTs: number;
      tabGeneration: number;
      width: number;
      height: number;
      cssWidth: number;
      cssHeight: number;
      jpegBase64: string;
      fingerprint?: number;
      unchanged?: boolean;
      url: string;
      title: string;
      incognito: boolean;
      openTabs: PeekTabSummary[];
      uiGrounding?: string;
    }
  | {
      type: "panel.commandResults";
      batchSeq: number;
      completedLines: string[];
      skippedStaleCount: number;
      truncatedReason?: import("@openskydive/protocol").BatchTruncationReason;
      droppedCount?: number;
      heldModifiers: string[];
      cursor: Point2D;
      readyToStartMs: number;
      executionMs: number;
      sleepCreditSavedMs: number;
    }
  | {
      type: "panel.inspectResult";
      diffMarkdown: string;
      nodeCount: number;
      status?: import("@openskydive/protocol").InspectProbeStatus;
      elapsedMs?: number;
      viewport?: { width: number; height: number };
      cssViewport?: { width: number; height: number };
    }
  | {
      type: "panel.humanNack";
      scope: InputScope | "escape";
      retiredFrameTs: number;
      tabGeneration: number;
      reason: string;
    }
  | {
      type: "panel.annotationsCleared";
    }
  | {
      type: "panel.guardianEvent";
      checkId: string;
      commandId: string;
      stage: "started" | "finished";
      outcome?: "allowed" | "blocked";
      reason: string;
    }
  | {
      type: "panel.status";
      attached: boolean;
      tabId: number | null;
      url?: string;
      message?: string;
    }
  | {
      type: "panel.toolReceipt";
      receipt: ToolReceiptPayload;
    }
  | {
      type: "panel.elementPicked";
      imgX: number;
      imgY: number;
      cssX: number;
      cssY: number;
      tag: string;
      label: string;
    };
