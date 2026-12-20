import type {
  ToolReceiptStatus,
  VerbMaskRule,
} from "@openskydive/duplex-core";

export type InputScope =
  | "pointer"
  | "mouseButton"
  | "keyboard"
  | "navigation"
  | "drawing"
  | "passive";

export type CoordinateSpace = "pixel" | "norm1000";

export type TypographyStyle =
  | "largetitle"
  | "title1"
  | "title2"
  | "title3"
  | "headline"
  | "body"
  | "callout"
  | "subheadline"
  | "footnote"
  | "caption1"
  | "caption2";

export interface Point2D {
  x: number;
  y: number;
}

export interface PeekTabSummary {
  tabId: number;
  title: string;
  url: string;
  active: boolean;
}

export type DslCommand =
  | {
      kind: "move";
      x: number;
      y: number;
      relative?: boolean;
      speed?: number;
      scope: "pointer";
    }
  | {
      kind: "click";
      button: "left" | "right" | "middle";
      count: 1 | 2 | 3;
      x?: number;
      y?: number;
      scope: "mouseButton";
    }
  | { kind: "drag"; waypoints: Point2D[]; speed?: number; scope: "mouseButton" }
  | { kind: "angle"; degrees: number; scope: "pointer" }
  | { kind: "scroll"; dy: number; dx: number; x?: number; y?: number; scope: "pointer" }
  | { kind: "hold"; target: string; scope: "keyboard" | "mouseButton" }
  | { kind: "release"; target?: string; scope: "passive" }
  | {
      kind: "text";
      text: string;
      alreadyStreamedLength?: number;
      scope: "keyboard";
    }
  | { kind: "press"; key: string; scope: "keyboard" }
  | { kind: "hotkey"; keys: string[]; scope: "keyboard" }
  | { kind: "select"; x: number; y: number; option: string; scope: "mouseButton" }
  | { kind: "goto"; url: string; scope: "navigation" }
  | { kind: "back"; scope: "navigation" }
  | { kind: "peek"; tabId: number; scope: "passive" }
  | {
      kind: "confirm";
      durationMs: number;
      x: number;
      y: number;
      reason: string;
      scope: "mouseButton";
    }
  | { kind: "confirm_cancel"; scope: "passive" }
  | { kind: "sleep"; durationMs: number; scope: "passive" }
  | { kind: "wait"; monotonicSec: number; scope: "passive" }
  | { kind: "inspect"; full?: boolean; scope: "passive" }
  | {
      kind: "platter";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      tint: string;
      radius: number;
      id?: string;
      scope: "drawing";
    }
  | {
      kind: "box";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      color: string;
      fillColor?: string;
      width?: number;
      id?: string;
      scope: "drawing";
    }
  | {
      kind: "circle";
      cx: number;
      cy: number;
      r: number;
      color: string;
      width?: number;
      id?: string;
      scope: "drawing";
    }
  | {
      kind: "arc";
      cx: number;
      cy: number;
      r: number;
      startDeg: number;
      endDeg: number;
      color: string;
      width?: number;
      id?: string;
      scope: "drawing";
    }
  | {
      kind: "line";
      points: Point2D[];
      color: string;
      width?: number;
      id?: string;
      scope: "drawing";
    }
  | {
      kind: "label";
      x: number;
      y: number;
      color: string;
      style: TypographyStyle;
      emphasized?: boolean;
      id?: string;
      text: string;
      scope: "drawing";
    }
  | {
      kind: "ink";
      tool: "pen" | "bg" | "eraser";
      points: Point2D[];
      color: string;
      penWidth?: number;
      speedMultiplier?: number;
      scope: "drawing";
    }
  | { kind: "clear"; scope: "drawing" }
  | {
      kind: "task";
      op: "request" | "title" | "activate" | "queue" | "finish" | "dismiss";
      alias: string;
      summary?: string;
      scope: "passive";
    }
  | {
      kind: "vfs";
      op: "list" | "read" | "write" | "append" | "search";
      path?: string;
      content?: string;
      offset?: number;
      limit?: number;
      scope: "passive";
    }
  | { kind: "vfs_patch"; patchText: string; scope: "passive" }
  | { kind: "context"; op: "remaining" | "new"; summary?: string; scope: "passive" }
  | { kind: "history"; op: "windows" | "items"; windowId?: number; scope: "passive" }
  | { kind: "say"; text: string; scope: "passive" }
  | { kind: "idle"; scope: "passive" }
  | { kind: "stop"; hangup?: boolean; summary?: string; scope: "passive" }
  | {
      kind: "custom";
      verb: string;
      rawArgs: string;
      params: Record<string, unknown>;
      previewTarget?: Point2D;
      scope: InputScope;
    };

export type UpdateOperation = "begin" | "delta" | "ready" | "cancelled";

export interface CommandStreamUpdate {
  id: string;
  op: UpdateOperation;
  rawLine?: string;
  inputFrameCaptureTs: number;
  tabGeneration: number;
  typingDelta?: string;
  inkPointsDelta?: Point2D[];
  previewTarget?: Point2D;
  command?: DslCommand;
  reason?: string;
}

export interface SpokenTaskState {
  alias: string;
  summary: string;
  status: "active" | "queued" | "completed" | "cancelled";
  createdAt: number;
}

export type BuiltinOmniProviderKind =
  | "vllm-omni-duplex"
  | "dashscope-omni"
  | "gemini-live"
  | "openai-compat-sse"
  | "mock";

export type OmniProviderKind = BuiltinOmniProviderKind | (string & {});

export type CursorSpeedPreset = "deliberate" | "balanced" | "fast";
export type ReasoningEffort = "none" | "brief";
export type VisionScalePreset = "turbo" | "hd";

export type BatchTruncationReason =
  | "stale_input_context"
  | "missing_display_picture"
  | "stale_post_nav_coords"
  | "review_cancelled"
  | "queue_full"
  | "command_before_typing_completed"
  | "lag_circuit_breaker";

export type InspectProbeStatus = "ok" | "inspection_pending" | "inspection_timeout";

export interface ToolReceiptPayload {
  callId: string;
  verb: string;
  status: ToolReceiptStatus;
  output?: string;
  nodeCount?: number;
  elapsedMs?: number;
  viewport?: { width: number; height: number };
  cssViewport?: { width: number; height: number };
  reason?: string;
  droppedCount?: number;
}

export interface ClientCapabilityFlags {
  previews?: boolean;
  canvases?: boolean;
  ink?: boolean;
  inspect?: boolean;
  frameTelemetry?: boolean;
}

export interface VfsStateSnapshotPayload {
  revision: number;
  files: Array<{ path: string; content: string; revision: number }>;
  tasks?: SpokenTaskState[];
}

export interface AVASTimingSnapshot {
  submitToAcceptedMs: number;
  acceptedToFirstActionMs: number;
  submitToReadyMs: number;
  videoQueueToSendMs: number;
  framesCaptured: number;
  staticFramesDeduped: number;
  frameDedupePercent: number;
  ttftMs: number;
  meanTbtMs: number;
  speculativeOverlapSavedMs: number;
  captureToReadyMs: number;
  readyToStartMs: number;
  executionMs: number;
  sleepCreditSavedMs: number;
  peakActionsPerMin: number;
}

export interface OmniSessionConfig {
  provider: OmniProviderKind;
  endpoint?: string;
  apiKey?: string;
  model?: string;
  coordSpace?: CoordinateSpace;
  viewportWidth: number;
  viewportHeight: number;
  instantTyping?: boolean;
  collapseSleep?: boolean;
  cursorPreset?: CursorSpeedPreset;
  reasoningEffort?: ReasoningEffort;
  visionScale?: VisionScalePreset;
  speechStrategy?: "co-speech" | "turn-eos";
  audioOutput?: boolean;
  strictGrammar?: boolean;
  customInstructions?: string;
  /** Client-generated idempotency ID for initial task submission (`session.bootstrap`). */
  submissionId?: string;
  /** Milliseconds already elapsed before bootstrap completed, deducted from the first `sleep` command. */
  elapsedCreditMs?: number;
  /** Client capability switches negotiated once during `session.bootstrap`. */
  capabilities?: ClientCapabilityFlags;
  /** Full VFS state snapshot with optimistic `revision` for cold-start sync. */
  stateSnapshot?: VfsStateSnapshotPayload;
  /** Lightweight optimistic revision checkpoint for warm reconnect sync. */
  stateCheckpoint?: { revision: number };
}

export type ClientToGatewayEvent =
  | {
      type: "session.bootstrap";
      sessionId?: string;
      config: OmniSessionConfig;
    }
  | {
      type: "media.video.frame";
      frameSeq: number;
      captureTs: number;
      tabGeneration: number;
      width: number;
      height: number;
      jpegBase64: string;
      url?: string;
      title?: string;
      incognito?: boolean;
      openTabs?: PeekTabSummary[];
      uiGrounding?: string;
    }
  | {
      type: "media.audio.append";
      seq: number;
      sampleRate: number;
      pcm16Base64: string;
      durationMs: number;
      rms: number;
    }
  | {
      type: "media.audio.commit";
    }
  | {
      type: "audio_clear";
    }
  | {
      type: "input.text.steering";
      submissionId: string;
      text: string;
    }
  | {
      type: "computer.input.nack";
      scope: InputScope | "escape";
      retiredFrameTs: number;
      tabGeneration: number;
      reason: string;
    }
  | {
      type: "computer.command.results";
      batchSeq: number;
      completedLines: string[];
      heldModifiers: string[];
      cursor: Point2D;
      executionMs: number;
      sleepCreditSavedMs: number;
      skippedStaleCount?: number;
      truncatedReason?: BatchTruncationReason;
      droppedCount?: number;
    }
  | {
      type: "computer.confirm.decision";
      commandId: string;
      approved: boolean;
    }
  | {
      type: "tool.inspect.result";
      callId?: string;
      diffMarkdown: string;
      nodeCount: number;
      status?: InspectProbeStatus;
      elapsedMs?: number;
      viewport?: { width: number; height: number };
      cssViewport?: { width: number; height: number };
    }
  | ({
      type: "tool.receipt";
    } & ToolReceiptPayload)
  | {
      type: "session.command";
      requestId?: string;
      command: string;
    }
  | {
      type: "session.reload";
      requestId?: string;
      paths?: string[];
    }
  | {
      type: "session.verb_mask";
      requestId?: string;
      verbs?: string[] | null;
      rule?: VerbMaskRule | null;
    }
  | {
      type: "session.cospeak";
      text: string;
    }
  | {
      type: "session.followup";
      text: string;
    }
  | {
      type: "session.diagnostics.request";
      requestId?: string;
    }
  | {
      type: "annotations.clear";
    }
  | {
      type: "session.stop";
    };

export type GatewayToClientEvent =
  | {
      type: "session.created";
      sessionId: string;
      provider: OmniProviderKind;
      model: string;
      capabilities: {
        nativeFullDuplex: boolean;
        liveTyping: boolean;
        videoInterleaved: boolean;
        guidedGrammar: boolean;
      };
    }
  | {
      type: "computer.commands";
      batchSeq: number;
      preemptSequence: number;
      updates: CommandStreamUpdate[];
    }
  | {
      type: "computer.label.updated";
      task: SpokenTaskState;
    }
  | {
      type: "computer.safety.started";
      checkId: string;
      commandId: string;
      reason: string;
    }
  | {
      type: "computer.safety.finished";
      checkId: string;
      commandId: string;
      outcome: "allowed" | "blocked";
      explanation?: string;
    }
  | {
      type: "vfs.updated";
      files: Array<{ path: string; revision: number; preview: string }>;
    }
  | {
      type: "context.window.updated";
      windowId: number;
      usedPercent: number;
      tokenPosition: number;
      resetTriggered?: boolean;
    }
  | {
      type: "transcript.delta";
      role: "user" | "assistant" | "thinking";
      delta: string;
    }
  | {
      type: "audio.output.delta";
      pcm16Base64: string;
      sampleRate: number;
    }
  | {
      type: "audio.output.clear";
    }
  | {
      type: "frame.telemetry";
      captureTs: number;
      ttftMs?: number;
      preemptSequence: number;
      tokenOffset: number;
      windowId: number;
      windowUsedPercent: number;
      providerMode: string;
      timing?: AVASTimingSnapshot;
    }
  | {
      type: "session.command.result";
      requestId?: string;
      handled: boolean;
      name: string;
      output?: string;
    }
  | {
      type: "session.diagnostics";
      requestId?: string;
      diagnostics: Record<string, unknown>;
    }
  | {
      type: "error";
      code: string;
      message: string;
    };
