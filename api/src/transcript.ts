// Turns an Amazon Transcribe result into the word list the editor works with.

export interface Word {
  text: string;
  start: number;
  end: number;
  confidence: number;
  speaker?: string;
  /** Set only on words proofreading changed: what Transcribe heard (a merged word's texts joined by spaces). */
  original?: string;
}
export interface Transcript { words: Word[] }

interface TranscribeItem {
  type: "pronunciation" | "punctuation";
  alternatives?: { content?: string; confidence?: string }[];
  start_time?: string;
  end_time?: string;
  speaker_label?: string;
}

/** Punctuation items carry no times, so each mark is appended to the word before it. */
export function normalizeTranscript(providerOutput: unknown): Transcript {
  const items = ((providerOutput as { results?: { items?: TranscribeItem[] } } | undefined)?.results?.items) ?? [];
  const words: Word[] = [];
  for (const item of items) {
    const best = item.alternatives?.[0];
    if (!best?.content) continue;
    if (item.type === "punctuation") {
      const previous = words[words.length - 1];
      if (previous) previous.text += best.content;
      continue;
    }
    words.push({
      text: best.content,
      start: Number(item.start_time),
      end: Number(item.end_time),
      confidence: Number(best.confidence ?? 0),
      ...(item.speaker_label ? { speaker: item.speaker_label } : {}),
    });
  }
  return { words };
}
