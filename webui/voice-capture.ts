// AudioWorklet global scope; time and frame count are independent of the UI event loop.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

class VoiceCapture extends AudioWorkletProcessor {
  private muted = false;
  private preRoll: Float32Array[] = [];
  private frames: Float32Array[] = [];
  private samples = 0;
  private speech = 0;
  private silence = 0;
  private consecutive = 0;

  constructor() {
    super();
    this.port.onmessage = (event) => {
      this.muted = Boolean(event.data?.mute);
      this.reset();
    };
  }
  private reset() {
    this.preRoll = [];
    this.frames = [];
    this.samples = this.speech = this.silence = this.consecutive = 0;
  }
  process(inputs: Float32Array[][]) {
    const frame = inputs[0]?.[0];
    if (this.muted || !frame?.length) return true;
    let power = 0;
    for (const v of frame) power += v * v;
    const voiced = power / frame.length > 0.012 ** 2;
    this.consecutive = voiced ? this.consecutive + frame.length : 0;
    if (!this.frames.length) {
      this.preRoll.push(frame.slice());
      if (this.preRoll.length > Math.ceil((sampleRate * 0.24) / frame.length)) this.preRoll.shift();
      if (this.consecutive < sampleRate * 0.032) return true;
      this.frames = this.preRoll;
      this.preRoll = [];
      this.samples = this.frames.reduce((n, f) => n + f.length, 0);
      this.speech = this.consecutive;
      this.port.postMessage({ type: 'speech' });
    } else {
      this.frames.push(frame.slice());
      this.samples += frame.length;
      if (voiced) this.speech += frame.length;
    }
    this.silence = voiced ? 0 : this.silence + frame.length;
    if (this.silence < sampleRate * 0.72 && this.samples < sampleRate * 25) return true;
    if (this.speech >= sampleRate * 0.18) {
      const pcm = new Int16Array(this.samples);
      let i = 0;
      for (const block of this.frames)
        for (const v of block) {
          const value = Math.max(-1, Math.min(1, v));
          pcm[i++] = Math.round(value * (value < 0 ? 32768 : 32767));
        }
      this.muted = true;
      this.port.postMessage({ type: 'segment', pcm, rate: sampleRate }, [pcm.buffer]);
    } else this.port.postMessage({ type: 'quiet' });
    this.reset();
    return true;
  }
}
registerProcessor('voice-capture', VoiceCapture);
