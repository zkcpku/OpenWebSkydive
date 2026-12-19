import WebSocket from "ws";
import {
  CascadedDuplexProvider,
  DashScopeOmniProvider,
  GeminiLiveProvider,
  MockDuplexProvider,
  VllmOmniProvider,
  createNodeWebSocketFactory,
  type DuplexProviderFactory,
  type DuplexProviderPort,
  type MockDuplexProviderOptions,
  type StreamAudioChunk,
  type StreamConnectResult,
  type StreamProviderCallbacks,
  type StreamProviderEnvironment,
  type StreamVideoFrame,
} from "@openskydive/stream";

export const nodeWebSocketFactory = createNodeWebSocketFactory(WebSocket as any);

export type VideoFramePacket = StreamVideoFrame;
export type AudioChunkPacket = StreamAudioChunk;
export type AdapterConnectResult = StreamConnectResult;
export type DuplexProviderEnvironment = StreamProviderEnvironment;
export type AdapterCallbacks = StreamProviderCallbacks;
export type OmniRealtimeAdapter = DuplexProviderPort;
export type OmniProviderFactory = DuplexProviderFactory;

export class VllmOmniDuplexAdapter extends VllmOmniProvider {
  constructor(env: StreamProviderEnvironment = {}) {
    super({ webSocketFactory: nodeWebSocketFactory, ...env });
  }
}

export class DashScopeOmniAdapter extends DashScopeOmniProvider {
  constructor(env: StreamProviderEnvironment = {}) {
    super({ webSocketFactory: nodeWebSocketFactory, ...env });
  }
}

export class GeminiLiveAdapter extends GeminiLiveProvider {
  constructor(env: StreamProviderEnvironment = {}) {
    super({ webSocketFactory: nodeWebSocketFactory, ...env });
  }
}

export class OpenAICompatSseAdapter extends CascadedDuplexProvider {}

export class MockOmniAdapter extends MockDuplexProvider {
  constructor(opts: MockDuplexProviderOptions = {}) {
    super(opts);
  }
}
