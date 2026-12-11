import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { spawn } from "node:child_process";
import ffmpegPath from "ffmpeg-static";
import ffprobe from "ffprobe-static";
import { MediaInspectionSchema, type MediaInspection } from "@studio/contracts";
import { canonicalHash } from "@studio/project-store";

export interface InspectionBounds {
  maximumDurationSamples: number; maximumChannels: number; maximumSampleRateHz: number;
  maximumProbeOutputBytes: number; maximumDecodeWallSeconds: number; maximumDecodeStderrBytes: number;
}
export class MediaInspectionError extends Error {
  constructor(readonly code: "UPLOAD_FORMAT_INVALID" | "UPLOAD_DECODE_INVALID" | "UPLOAD_CHANNELS_INVALID" | "UPLOAD_SAMPLE_RATE_INVALID" | "UPLOAD_BIT_DEPTH_INVALID" | "UPLOAD_DURATION_INVALID",
    readonly field: string, readonly measured?: number, readonly limit?: number, readonly unit?: string) {
    super(code); this.name = "MediaInspectionError";
  }
}
export interface MediaInspector { inspect(path: string, bounds: InspectionBounds): Promise<MediaInspection>; }
interface ProbeStream { codec_type?: string; codec_name?: string; sample_rate?: string; channels?: number; bits_per_sample?: number; bits_per_raw_sample?: number }
interface ProbeResult { format?: { format_name?: string }; streams?: ProbeStream[] }

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
function collectJson(executable: string, args: readonly string[], maximumBytes: number, timeoutMilliseconds: number): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const output: Buffer[] = []; let outputBytes = 0; let errorBytes = 0;
    const timer = setTimeout(() => { child.kill(); reject(new Error("MEDIA_PROBE_TIMEOUT")); }, timeoutMilliseconds);
    child.stdout.on("data", (chunk: Buffer) => { outputBytes += chunk.length; if (outputBytes > maximumBytes) { child.kill(); reject(new Error("MEDIA_PROBE_OUTPUT_LIMIT")); } else output.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { errorBytes += chunk.length; if (errorBytes > maximumBytes) { child.kill(); reject(new Error("MEDIA_PROBE_STDERR_LIMIT")); } });
    child.once("error", reject);
    child.once("close", (code) => { clearTimeout(timer); if (code !== 0) reject(new Error("MEDIA_PROBE_FAILED"));
      else { try { resolve(JSON.parse(Buffer.concat(output).toString("utf8")) as ProbeResult); } catch { reject(new Error("MEDIA_PROBE_JSON_INVALID")); } } });
  });
}
function detect(formatNames: string, codecName: string): Pick<MediaInspection, "format" | "container" | "codec"> {
  const names = new Set(formatNames.split(","));
  if ((names.has("wav") || names.has("w64")) && codecName.startsWith("pcm_")) return { format: "WAV", container: "WAV", codec: "PCM" };
  if (names.has("mp3") && codecName === "mp3") return { format: "MP3", container: "MP3", codec: "MP3" };
  if (["mov", "mp4", "m4a", "3gp", "3g2", "mj2"].some((name) => names.has(name)) && codecName === "aac") return { format: "M4A_AAC", container: "M4A", codec: "AAC" };
  if (names.has("flac") && codecName === "flac") return { format: "FLAC", container: "FLAC", codec: "FLAC" };
  throw new MediaInspectionError("UPLOAD_FORMAT_INVALID", "media.format");
}
function decodeCount(executable: string, path: string, channels: number, sampleRateHz: number, bounds: InspectionBounds): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["-nostdin", "-v", "error", "-i", path, "-map", "0:a:0", "-vn", "-sn", "-dn",
      "-ar", String(sampleRateHz), "-ac", String(channels), "-f", "s32le", "-acodec", "pcm_s32le", "pipe:1"],
    { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let bytes = 0; let stderrBytes = 0; let settled = false;
    const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); error === undefined ? resolve(bytes / (channels * 4)) : reject(error); };
    const timer = setTimeout(() => { child.kill(); finish(new Error("MEDIA_DECODE_TIMEOUT")); }, bounds.maximumDecodeWallSeconds * 1_000);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      const frames = Math.floor(bytes / (channels * 4));
      if (BigInt(frames) * 44_100n > BigInt(bounds.maximumDurationSamples) * BigInt(sampleRateHz)) {
        const measured = Number((BigInt(frames) * 44_100n) / BigInt(sampleRateHz));
        child.kill(); finish(new MediaInspectionError("UPLOAD_DURATION_INVALID", "media.duration", measured, bounds.maximumDurationSamples, "samples"));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { stderrBytes += chunk.length; if (stderrBytes > bounds.maximumDecodeStderrBytes) { child.kill(); finish(new Error("MEDIA_DECODE_STDERR_LIMIT")); } });
    child.once("error", (error) => finish(error));
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0 || bytes === 0 || bytes % (channels * 4) !== 0) finish(new Error("MEDIA_DECODE_FAILED")); else finish();
    });
  });
}

export interface DecoderArtifact {
  id: string; version: string; ffmpegSha256: string; ffprobeSha256: string; artifactSha256: string;
}
export class FfmpegMediaInspector implements MediaInspector {
  constructor(private readonly artifact: DecoderArtifact, private readonly ffmpeg = ffmpegPath, private readonly ffprobePath = ffprobe.path) {
    if (ffmpeg === null || ffprobePath.length === 0) throw new Error("PINNED_FFMPEG_UNAVAILABLE");
  }
  async inspect(path: string, bounds: InspectionBounds): Promise<MediaInspection> {
    if (this.ffmpeg === null) throw new Error("PINNED_FFMPEG_UNAVAILABLE");
    const ffmpegSha256 = await fileSha256(this.ffmpeg); const ffprobeSha256 = await fileSha256(this.ffprobePath);
    if (ffmpegSha256 !== this.artifact.ffmpegSha256 || ffprobeSha256 !== this.artifact.ffprobeSha256
      || canonicalHash({ ffmpegSha256, ffprobeSha256 }) !== this.artifact.artifactSha256) throw new Error("MEDIA_DECODER_ARTIFACT_MISMATCH");
    const probe = await collectJson(this.ffprobePath, ["-v", "error", "-show_entries",
      "format=format_name:stream=index,codec_type,codec_name,sample_rate,channels,bits_per_sample,bits_per_raw_sample", "-of", "json", path],
    bounds.maximumProbeOutputBytes, Math.min(bounds.maximumDecodeWallSeconds, 60) * 1_000);
    const streams = probe.streams ?? []; const audio = streams.filter((stream) => stream.codec_type === "audio");
    if (audio.length !== 1 || streams.some((stream) => stream.codec_type === "video")) throw new MediaInspectionError("UPLOAD_DECODE_INVALID", "media.streams");
    const stream = audio[0]!; const sampleRateHz = Number(stream.sample_rate); const channels = stream.channels ?? 0;
    if (!Number.isSafeInteger(sampleRateHz) || sampleRateHz <= 0 || sampleRateHz > bounds.maximumSampleRateHz) throw new MediaInspectionError("UPLOAD_SAMPLE_RATE_INVALID", "media.sampleRateHz", Number.isFinite(sampleRateHz) ? sampleRateHz : undefined, bounds.maximumSampleRateHz, "hertz");
    if (!Number.isSafeInteger(channels) || channels <= 0 || channels > bounds.maximumChannels) throw new MediaInspectionError("UPLOAD_CHANNELS_INVALID", "media.channels", channels, bounds.maximumChannels, "channels");
    const detected = detect(probe.format?.format_name ?? "", stream.codec_name ?? "");
    const sampleCount = await decodeCount(this.ffmpeg, path, channels, sampleRateHz, bounds);
    const meaningfulDepth = Number(stream.bits_per_raw_sample || stream.bits_per_sample || 0);
    if ((detected.codec === "PCM" || detected.codec === "FLAC") && meaningfulDepth <= 0) throw new MediaInspectionError("UPLOAD_BIT_DEPTH_INVALID", "media.bitDepth", meaningfulDepth, undefined, "bits");
    return MediaInspectionSchema.parse({ ...detected, channels, sampleRateHz,
      bitDepth: detected.codec === "MP3" || detected.codec === "AAC" ? { kind: "NOT_APPLICABLE_COMPRESSED" } : { kind: "PCM", value: meaningfulDepth },
      sampleCount, duration: { numerator: sampleCount, denominator: sampleRateHz },
      decoder: { id: this.artifact.id, version: this.artifact.version, checksumSha256: this.artifact.artifactSha256 } });
  }
}
