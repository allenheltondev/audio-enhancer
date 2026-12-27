// The microphone, as a recorder: pick a device, watch its level, record with pause and resume, and
// end with a WAV file.
//
// The mic is opened raw: the browser's echo cancellation, noise suppression and automatic gain are
// all off, because they change the voice before enhancement gets it. Samples come from an audio
// worklet as mono floats and are kept as 16-bit PCM, in memory for the final file and in IndexedDB
// every few seconds so a closed tab does not lose the take (see store.ts).
import { useCallback, useEffect, useRef, useState } from "react";
import workletUrl from "./worklet.js?url&no-inline";
import { deleteSession, saveChunk, type RecordingSession } from "./store";
import { meterPosition, peakOf, toPcm16, wavFile, recordingName } from "./wav";

export type RecorderState = "starting" | "ready" | "recording" | "paused" | "stopped" | "blocked";

export interface Microphone { deviceId: string; label: string }

export interface Recorder {
  state: RecorderState;
  /** Why the microphone could not be opened, when state is "blocked". */
  problem?: string;
  /** Whether that is because the browser does not allow it, and not because it is missing or in use. */
  denied: boolean;
  microphones: Microphone[];
  /** The device in use ("" until one is open). */
  deviceId: string;
  /** Switches microphone. Ignored while a take is in progress. */
  choose(deviceId: string): void;
  /** Seconds recorded so far, updated a few times a second. */
  seconds: number;
  /** Whether the input hit full scale since recording started (or since the meter was last reset). */
  clipped: boolean;
  /**
   * Receives every batch of audio (about eleven a second) without a React render: its peak, where that
   * sits on the meter (0 to 1), and whether the batch went into the take.
   */
  onLevel(listener: (peak: number, position: number, kept: boolean) => void): void;
  start(): void;
  pause(): void;
  resume(): void;
  /** Ends the take and returns it as a WAV file. */
  stop(): File | undefined;
  /** Throws the take away and gets ready for another. */
  discard(): void;
  /** Forgets the saved copy of the take, once it is uploaded. */
  uploaded(): void;
  retry(): void;
}

const MIC_KEY = "audio-enhancer.microphone";
/** PCM is written to IndexedDB in chunks of about this long. */
const SAVE_SECONDS = 4;

const remembered = () => { try { return localStorage.getItem(MIC_KEY) ?? ""; } catch { return ""; } };

const isDenied = (error: unknown) => error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError");

function explain(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (isDenied(error)) return "The browser is blocking the microphone for this site. Allow it from the address bar, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found. Plug one in, then try again.";
  if (name === "NotReadableError") return "The microphone is in use by another app, or Windows is not letting the browser use it. Close the other app, then try again.";
  return `The microphone could not be opened: ${error instanceof Error ? error.message : String(error)}`;
}

export function useRecorder(post?: { contentId: string; title: string }): Recorder {
  const [state, setState] = useState<RecorderState>("starting");
  const [problem, setProblem] = useState<string>();
  const [denied, setDenied] = useState(false);
  const [microphones, setMicrophones] = useState<Microphone[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [wanted, setWanted] = useState(remembered);
  const [seconds, setSeconds] = useState(0);
  const [clipped, setClipped] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const stateRef = useRef<RecorderState>("starting");
  const level = useRef<(peak: number, position: number, kept: boolean) => void>(() => {});
  const rate = useRef(48000);
  /** The whole take, for the final file. */
  const parts = useRef<ArrayBuffer[]>([]);
  /** PCM not yet written to IndexedDB. */
  const unsaved = useRef<Int16Array[]>([]);
  const unsavedFrames = useRef(0);
  const frames = useRef(0);
  const sequence = useRef(0);
  const session = useRef<RecordingSession | undefined>(undefined);
  const shownSeconds = useRef(0);
  const postRef = useRef(post);
  postRef.current = post;

  const set = (next: RecorderState) => { stateRef.current = next; setState(next); };

  const flush = useCallback(() => {
    if (!session.current || unsavedFrames.current === 0) return;
    const chunk = new Int16Array(unsavedFrames.current);
    let at = 0;
    for (const piece of unsaved.current) { chunk.set(piece, at); at += piece.length; }
    unsaved.current = [];
    unsavedFrames.current = 0;
    session.current = { ...session.current, frames: frames.current };
    void saveChunk(session.current, sequence.current++, chunk.buffer);
  }, []);

  const onSamples = useCallback((samples: Float32Array) => {
    const peak = peakOf(samples);
    const kept = stateRef.current === "recording";
    level.current(peak, meterPosition(peak), kept);
    if (!kept) return;
    if (peak >= 0.999) setClipped(true);
    const pcm = toPcm16(samples);
    parts.current.push(pcm.buffer as ArrayBuffer);
    unsaved.current.push(pcm);
    unsavedFrames.current += pcm.length;
    frames.current += pcm.length;
    if (unsavedFrames.current >= SAVE_SECONDS * rate.current) flush();
    const now = frames.current / rate.current;
    if (now - shownSeconds.current >= 0.25) { shownSeconds.current = now; setSeconds(now); }
  }, [flush]);

  // Open the chosen microphone and keep it open: the meter runs before, during and between takes.
  useEffect(() => {
    let closed = false;
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    /** Lists the microphones and returns the listed id of the device `used` names. */
    const listDevices = async (used?: string): Promise<string | undefined> => {
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.deviceId);
      // Windows lists "Default" and "Communications" aliases of real devices; the real ones are enough.
      const real = devices.filter((d) => d.deviceId !== "default" && d.deviceId !== "communications");
      const listed = real.length ? real : devices;
      if (!closed) setMicrophones(listed.map((d, n) => ({ deviceId: d.deviceId, label: d.label.replace(/^Microphone \((.+)\)$/, "$1") || `Microphone ${n + 1}` })));
      if (used === undefined) return undefined;
      if (listed.some((d) => d.deviceId === used)) return used;
      // Opened through an alias ("default"): show the real device behind it, which shares its group.
      const alias = devices.find((d) => d.deviceId === used) ?? devices.find((d) => d.deviceId === "default");
      const behind = alias ? listed.find((d) => d.groupId && d.groupId === alias.groupId) : undefined;
      return (behind ?? listed[0])?.deviceId ?? used;
    };
    const open = async () => {
      if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined") {
        throw new Error("this browser cannot record audio");
      }
      const audio = (id: string): MediaTrackConstraints => ({
        ...(id ? { deviceId: { exact: id } } : {}),
        echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1,
      });
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: audio(wanted) });
      } catch (error) {
        // The remembered microphone is gone (unplugged): fall back to whatever the system offers.
        if (!wanted || !(error instanceof DOMException) || (error.name !== "OverconstrainedError" && error.name !== "NotFoundError")) throw error;
        stream = await navigator.mediaDevices.getUserMedia({ audio: audio("") });
      }
      // Left while the browser was still asking or opening: nobody else would close this microphone.
      if (closed) { stream.getTracks().forEach((track) => track.stop()); return; }
      context = new AudioContext();
      await context.audioWorklet.addModule(workletUrl);
      if (closed) return;
      rate.current = context.sampleRate;
      const node = new AudioWorkletNode(context, "recorder", { numberOfOutputs: 1, channelCount: 2, channelCountMode: "max" });
      node.port.onmessage = (event: MessageEvent<Float32Array>) => onSamples(event.data);
      // Through a silent gain to the output: the graph is only pulled when it ends somewhere, and
      // nothing of the microphone must be heard (it would feed back).
      const silent = context.createGain();
      silent.gain.value = 0;
      context.createMediaStreamSource(stream).connect(node).connect(silent).connect(context.destination);
      await context.resume();
      const used = await listDevices(stream.getAudioTracks()[0]?.getSettings().deviceId ?? "");
      if (closed) return;
      setDeviceId(used ?? "");
      setProblem(undefined);
      setDenied(false);
      set("ready");
    };
    set("starting");
    open().catch((error: unknown) => { if (!closed) { setProblem(explain(error)); setDenied(isDenied(error)); set("blocked"); } });
    const onChange = () => void listDevices().catch(() => {});
    navigator.mediaDevices?.addEventListener?.("devicechange", onChange);
    return () => {
      closed = true;
      navigator.mediaDevices?.removeEventListener?.("devicechange", onChange);
      stream?.getTracks().forEach((track) => track.stop());
      void context?.close();
    };
  }, [wanted, attempt, onSamples]);

  // A take in progress is saved when the tab is hidden or closed, and leaving asks first.
  useEffect(() => {
    const save = () => flush();
    const warn = (event: BeforeUnloadEvent) => {
      if (stateRef.current === "recording" || stateRef.current === "paused") { flush(); event.preventDefault(); }
    };
    document.addEventListener("visibilitychange", save);
    window.addEventListener("beforeunload", warn);
    return () => { document.removeEventListener("visibilitychange", save); window.removeEventListener("beforeunload", warn); flush(); };
  }, [flush]);

  // The screen stays awake while recording, where the browser can do that.
  useEffect(() => {
    if (state !== "recording") return;
    let lock: { release(): Promise<void> } | undefined;
    let released = false;
    (navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock
      ?.request("screen").then((l) => { if (released) void l.release(); else lock = l; }).catch(() => {});
    return () => { released = true; void lock?.release(); };
  }, [state]);

  const reset = () => {
    parts.current = [];
    unsaved.current = [];
    unsavedFrames.current = 0;
    frames.current = 0;
    sequence.current = 0;
    shownSeconds.current = 0;
    session.current = undefined;
    setSeconds(0);
    setClipped(false);
  };

  return {
    state, problem, denied, microphones, deviceId, seconds, clipped,
    choose(id) {
      if (stateRef.current === "recording" || stateRef.current === "paused") return;
      try { localStorage.setItem(MIC_KEY, id); } catch { /* private mode: not remembered */ }
      setWanted(id);
    },
    onLevel(listener) { level.current = listener; },
    start() {
      if (stateRef.current !== "ready") return;
      reset();
      const now = new Date();
      session.current = {
        id: `${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`, startedAt: now.toISOString(), sampleRate: rate.current, frames: 0,
        ...(postRef.current ? { contentId: postRef.current.contentId, postTitle: postRef.current.title } : {}),
      };
      set("recording");
    },
    pause() { if (stateRef.current === "recording") { set("paused"); flush(); setSeconds(frames.current / rate.current); } },
    resume() { if (stateRef.current === "paused") set("recording"); },
    stop() {
      if (stateRef.current !== "recording" && stateRef.current !== "paused") return undefined;
      set("stopped");
      flush();
      setSeconds(frames.current / rate.current);
      if (frames.current === 0) return undefined;
      return wavFile(parts.current, rate.current, recordingName(postRef.current?.title, new Date(session.current!.startedAt)));
    },
    discard() {
      if (session.current) void deleteSession(session.current.id);
      reset();
      set(stateRef.current === "blocked" || stateRef.current === "starting" ? stateRef.current : "ready");
    },
    uploaded() {
      if (session.current) void deleteSession(session.current.id);
      session.current = undefined;
    },
    retry() { setAttempt((n) => n + 1); },
  };
}
