export interface FakeMicrophoneOptions {
  /** No chunk ever arrives, however long the take (an engine that encodes nothing). */
  silent?: boolean;
  /** Chunks arrive, but nothing here can decode them (listening back fails; sending still goes). */
  undecodable?: boolean;
  /** The encoder errors mid-take. */
  errors?: boolean;
  /** No type is supported, though the constructor still answers. */
  noTypes?: boolean;
  /** The constraints the microphone was asked for, for tests that check them. */
  constraints?: { audio?: unknown };
  /** Opening an `AudioContext` throws, as on an engine with no audio output. */
  contextThrows?: boolean;
  /** Counts `stop()` calls on the microphone's tracks, for tests that a failed open leaves nothing running. */
  trackStops?: { count: number };
}

/**
 * A microphone for tests that record (happy-dom has none): `getUserMedia`, `AudioContext` and `MediaRecorder`, enough
 * for the kit's recorder to record, pause, go on and stop. On `window` and on the globals alike (the DOM's are copies
 * there, `testing/dom.ts`). `open` stands for the browser's answer to the microphone (a refusal throws a
 * `DOMException`, a question never answered never settles). Returns the way back to what was there.
 */
export function fakeMicrophone(arg: FakeMicrophoneOptions | (() => Promise<unknown>) = {}) {
  const open = typeof arg === "function" ? arg : undefined;
  const options = typeof arg === "function" ? {} : arg;
  class Recorder {
    static isTypeSupported = () => !options.noTypes;
    state: "inactive" | "recording" | "paused" = "inactive";
    mimeType = "audio/webm";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onerror: (() => void) | null = null;
    onstop: (() => void) | null = null;
    start() {
      this.state = "recording";
    }
    pause() {
      this.state = "paused";
    }
    resume() {
      this.state = "recording";
    }
    requestData() {
      if (options.silent) return;
      this.ondataavailable?.({ data: new Blob(["voice"]) });
      if (options.errors) this.onerror?.();
    }
    stop() {
      this.requestData();
      this.state = "inactive";
      this.onstop?.();
    }
  }
  class Context {
    constructor() {
      if (options.contextThrows) throw new Error("NotSupportedError");
    }
    currentTime = 0;
    destination = {};
    resume = async () => {};
    close = async () => {};
    createBufferSource = () => ({ buffer: null, connect: () => {}, start: () => {}, stop: () => {}, onended: null });
    decodeAudioData = async () => {
      if (options.undecodable) throw new Error("EncodingError");
      return { duration: 1 };
    };
    // Someone speaking: never the silence a take is dropped for.
    createAnalyser = () => ({ fftSize: 1024, getFloatTimeDomainData: (buf: Float32Array) => buf.fill(0.2) });
    createMediaStreamSource = () => ({ connect: () => {} });
  }
  const devices = {
    getUserMedia:
      open ??
      (async (constraints: { audio?: unknown }) => {
        if (options.constraints) options.constraints.audio = constraints.audio;
        const stop = () => {
          if (options.trackStops) options.trackStops.count++;
        };
        return { getTracks: () => [{ stop, getSettings: () => ({ sampleRate: 48000 }) }] };
      }),
  };
  const fakes: [object, string, unknown][] = [
    ...[window, globalThis].flatMap((on): [object, string, unknown][] => [
      [on, "MediaRecorder", Recorder],
      [on, "AudioContext", Context],
    ]),
    [navigator, "mediaDevices", devices],
  ];
  const had = fakes.map(([on, name]) => Object.getOwnPropertyDescriptor(on, name));
  for (const [on, name, value] of fakes) Object.defineProperty(on, name, { configurable: true, value });
  return () =>
    fakes.forEach(([on, name], i) => {
      const was = had[i];
      if (was) Object.defineProperty(on, name, was);
      else Reflect.deleteProperty(on, name);
    });
}
