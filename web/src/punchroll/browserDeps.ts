// The real microphone, MediaRecorder and level meter for MicCapture.
import { peakOf } from "../recorder/wav";
import type { CaptureDeps, CaptureRecorder } from "./micCapture";

const METER_MS = 100;

export function browserCaptureDeps(): CaptureDeps {
  return {
    async getUserMedia(constraints) {
      // Checked before asking: no point prompting for a microphone nothing can record.
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        throw new Error("this browser cannot record audio");
      }
      return navigator.mediaDevices.getUserMedia(constraints);
    },
    createRecorder: (stream, options) => new MediaRecorder(stream as MediaStream, options) as unknown as CaptureRecorder,
    isTypeSupported: (mimeType) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mimeType),
    createLevelMeter(stream, onLevel) {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      // The window covers most of the gap between readings, so short peaks are seen.
      analyser.fftSize = 4096;
      context.createMediaStreamSource(stream as MediaStream).connect(analyser);
      void context.resume().catch(() => {});
      const samples = new Float32Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        onLevel(peakOf(samples));
      }, METER_MS);
      return {
        close() {
          clearInterval(timer);
          void context.close().catch(() => {});
        },
      };
    },
  };
}
