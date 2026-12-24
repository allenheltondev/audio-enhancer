// MicCapture's dependencies in a real browser.
import { peakOf } from "../recorder/wav";
import type { CaptureRecorder, LevelMeter, MicCaptureDeps } from "./micCapture";

/** How often the input level is read. The analyser's window is about as long, so little is missed. */
const METER_MS = 40;

function createLevelMeter(stream: unknown, onLevel: (peak: number) => void): LevelMeter {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  // Through a silent gain to the output, so the graph is pulled and nothing of the microphone is heard.
  const silent = context.createGain();
  silent.gain.value = 0;
  context.createMediaStreamSource(stream as MediaStream).connect(analyser).connect(silent).connect(context.destination);
  void context.resume().catch(() => {});
  const samples = new Float32Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    onLevel(peakOf(samples));
  }, METER_MS);
  return { close() { clearInterval(timer); void context.close().catch(() => {}); } };
}

export function browserMicDeps(): MicCaptureDeps {
  return {
    async getUserMedia(constraints) {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("this browser cannot record audio");
      return navigator.mediaDevices.getUserMedia(constraints);
    },
    createRecorder: (stream, options) => new MediaRecorder(stream as MediaStream, options) as unknown as CaptureRecorder,
    isTypeSupported: (mimeType) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mimeType),
    createLevelMeter,
  };
}
