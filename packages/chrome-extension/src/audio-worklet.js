/**
 * Hard-real-time `AudioWorkletProcessor` slicing live microphone audio into
 * low-jitter `10.0 ms` PCM16 packets:
 * - Zero `Float32Array` re-allocation on the CoreAudio render thread (`this._ring` reused in place)
 * - Zero-copy Transferable `ArrayBuffer` (`[pcm16.buffer]`) across thread boundary
 * - Dynamic `sampleRate * 0.010` sizing (160 samples @ 16kHz, 240 @ 24kHz, 480 @ 48kHz)
 */
class SkydivePcmWorkletProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const packetMs = options?.processorOptions?.packetMs ?? 10;
    this._targetSamples = Math.max(128, Math.round((sampleRate * packetMs) / 1000));
    this._ring = new Float32Array(this._targetSamples);
    this._offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];

    let idx = 0;
    while (idx < channel.length) {
      const needed = this._targetSamples - this._offset;
      const toCopy = Math.min(needed, channel.length - idx);
      this._ring.set(channel.subarray(idx, idx + toCopy), this._offset);
      this._offset += toCopy;
      idx += toCopy;

      if (this._offset >= this._targetSamples) {
        const pcm16 = new Int16Array(this._targetSamples);
        let sumSq = 0;
        for (let i = 0; i < this._targetSamples; i++) {
          const s = Math.max(-1, Math.min(1, this._ring[i]));
          sumSq += s * s;
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        const rms = Math.sqrt(sumSq / this._targetSamples);
        this.port.postMessage(
          {
            pcm16Buffer: pcm16.buffer,
            rms,
            sampleRate,
            durationMs: Math.round((this._targetSamples / sampleRate) * 1000),
          },
          [pcm16.buffer]
        );
        this._offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("skydive-pcm-worklet", SkydivePcmWorkletProcessor);
