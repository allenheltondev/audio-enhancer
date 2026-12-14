// A recording is kept as 16-bit mono PCM and written as a WAV file: uncompressed, so nothing is lost
// before enhancement, and a format every later step already reads (upload, the timeline's waveform,
// transcription, export).

/** Float samples in [-1, 1] as 16-bit PCM, clipped at full scale. */
export function toPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = Math.round(x < 0 ? x * 0x8000 : x * 0x7fff);
  }
  return out;
}

/** The loudest sample of a batch, 0 to 1 and beyond when the input is clipping. */
export function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = Math.abs(samples[i]!);
    if (x > peak) peak = x;
  }
  return peak;
}

/** A peak as a meter position, 0 to 1, over a 60 dB range: -60 dBFS and below is 0, full scale is 1. */
export function meterPosition(peak: number): number {
  if (!(peak > 0)) return 0;
  return Math.max(0, Math.min(1, 1 + (20 * Math.log10(peak)) / 60));
}

/** The 44-byte header of a PCM WAV file holding `dataBytes` of 16-bit samples. */
export function wavHeader(sampleRate: number, dataBytes: number, channels = 1): ArrayBuffer {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
  const blockAlign = channels * 2;
  text(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);          // size of the format chunk
  view.setUint16(20, 1, true);           // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);          // bits per sample
  text(36, "data");
  view.setUint32(40, dataBytes, true);
  return header;
}

/** A WAV file from the recording's PCM parts, in order. */
export function wavFile(parts: readonly ArrayBuffer[], sampleRate: number, name: string): File {
  const dataBytes = parts.reduce((n, part) => n + part.byteLength, 0);
  return new File([wavHeader(sampleRate, dataBytes), ...parts], name, { type: "audio/wav" });
}

/** "home-recording-studio-sound" from a post's title, for the file name. */
export function slugify(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

/** The recording's file name: the post it narrates, or the date and time it was made. */
export function recordingName(postTitle: string | undefined, at: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const slug = postTitle ? slugify(postTitle) : "";
  return slug ? `${slug}.wav` : `Recording ${day} ${pad(at.getHours())}${pad(at.getMinutes())}.wav`;
}
