// The real microphone behind MicCapture: getUserMedia, MediaRecorder and a level meter.
import { peakOf } from "../recorder/wav";
import type { CaptureDeps, CaptureRecorder } from "./micCapture";

/** How often the level is read. A timer, not animation frames, so it keeps going in a hidden tab. */
const METER_MS = 100;

/** Nothing here touches the browser until MicCapture calls it. */
export function browserCaptureDeps(): CaptureDeps {
  return {
    async getUserMedia(constraints) {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        throw new Error("this browser cannot record audio");
      }
      return navigator.mediaDevices.getUserMedia(constraints);
    },
    createRecorder: (stream, options) => new MediaRecorder(stream as MediaStream, options) as unknown as CaptureRecorder,
    isTypeSupported: (mimeType) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mimeType),
    createLevelMeter(stream, onLevel) {
      const context = new AudioContext();
      // Not connected to the output: nothing of the microphone must be heard (it would feed back).
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream as MediaStream).connect(analyser);
      void context.resume().catch(() => {});
      const samples = new Float32Array(analyser.fftSize);
      const timer = setInterval(() => { analyser.getFloatTimeDomainData(samples); onLevel(peakOf(samples)); }, METER_MS);
      return { close() { clearInterval(timer); void context.close().catch(() => {}); } };
    },
  };
}
