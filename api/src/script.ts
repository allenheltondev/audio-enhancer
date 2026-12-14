// A recording's script: the text of the blog post it narrates (from Booked), reduced to what a
// speaker reads aloud, and a way to find which part of it a stretch of the transcript corresponds to.

import type { Word } from "./transcript.js";

/** Shortcodes whose content is code or an embed, not prose: dropped with what they wrap. */
const CODE_SHORTCODES = "highlight|code|codeblock|gist|tweet|x|youtube|vimeo|instagram|figure|mermaid|raw";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

/**
 * Hugo Markdown (front matter already removed) reduced to the words a narrator reads: no code
 * blocks, shortcodes, images, HTML tags, URLs, tables or heading and emphasis markup. Link text is
 * kept, and so is inline code (narrators say "kubectl" too). Paragraphs are separated by blank lines.
 */
export function markdownToScript(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, "\n");
  // Paired shortcodes wrapping code or embeds go with their content; every other shortcode tag goes alone.
  text = text.replace(new RegExp(`\\{\\{[<%]\\s*(${CODE_SHORTCODES})\\b[\\s\\S]*?[>%]\\}\\}[\\s\\S]*?\\{\\{[<%]\\s*/\\s*\\1\\s*[>%]\\}\\}`, "g"), "\n");
  text = text.replace(/\{\{[<%][\s\S]*?[>%]\}\}/g, " ");
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<(script|style|pre|code|svg|iframe|table)\b[\s\S]*?<\/\1\s*>/gi, "\n");

  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) { if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined; continue; }
    if (marker) { fence = marker; continue; }
    if (/^\s*\|.*\|\s*$/.test(line) || /^\s*[-:| ]*-{3,}[-:| ]*\|/.test(line)) continue; // table rows and separators
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line) || /^\s{0,3}=+\s*$/.test(line)) { lines.push(""); continue; } // rules, setext underlines
    if (/^\s{0,3}\[[^\]]+\]:\s*\S+/.test(line)) continue; // link reference definitions and footnotes
    lines.push(line
      .replace(/^\s{0,3}#{1,6}\s+/, "").replace(/\s+#+\s*$/, "") // headings
      .replace(/^(\s*>)+\s?/, "") // block quotes
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")); // list items and task boxes
  }

  text = lines.join("\n")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ") // images
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, " ")
    .replace(/\[\^[^\]]+\]:?/g, "") // footnote markers
    .replace(/\[([^\]]*)\]\((?:[^()]|\([^)]*\))*\)/g, "$1") // links keep their text
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/<\/?[A-Za-z][^>]*>/g, " ") // HTML tags (and <https://...> autolinks)
    .replace(/\bhttps?:\/\/\S+/g, " ") // bare URLs
    .replace(/`+([^`]*)`+/g, "$1") // inline code keeps its text
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2") // bold
    .replace(/(^|[^\p{L}\p{N}*])\*(?=\S)([^*\n]*?\S)\*/gu, "$1$2") // italics, but not snake_case or 2*3
    .replace(/(^|[^\p{L}\p{N}_])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}])/gu, "$1$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] === "#") {
        const code = name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
      }
      return ENTITIES[name.toLowerCase()] ?? entity;
    });

  return text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").replace(/ ([.,!?;:])/g, "$1").trim()).filter((p) => /[\p{L}\p{N}]/u.test(p)).join("\n\n");
}

/**
 * Hugo Markdown made fit to render for the narrator: plain Markdown, with Hugo's shortcodes gone.
 * A shortcode that wraps code becomes a fenced code block, so the reader still sees where the code
 * is; one that embeds something (a video, a tweet) leaves a line saying so; any other shortcode tag
 * is dropped and what it wraps is kept. A leading heading that repeats the post's title is removed.
 */
export function markdownForReading(markdown: string, title?: string): string {
  let text = markdown.replace(/\r\n?/g, "\n");
  text = text.replace(/<!--[\s\S]*?-->/g, "");
  const tag = (names: string) => `\\{\\{[<%]\\s*(${names})\\b([\\s\\S]*?)[>%]\\}\\}`;
  // {{< highlight go >}} ... {{< /highlight >}}: the body, fenced, in the language the tag names.
  text = text.replace(new RegExp(`${tag("highlight|code|codeblock|raw|mermaid")}([\\s\\S]*?)\\{\\{[<%]\\s*/\\s*\\1\\s*[>%]\\}\\}`, "g"),
    (_all, name: string, args: string, body: string) => {
      const language = name === "mermaid" ? "mermaid" : /^\s*([A-Za-z0-9+#-]+)/.exec(args)?.[1] ?? "";
      return `\n\n\`\`\`\`${language}\n${body.replace(/^\n+|\s+$/g, "")}\n\`\`\`\`\n\n`;
    });
  text = text.replace(new RegExp(tag("gist|tweet|x|youtube|vimeo|instagram|figure"), "g"), (_all, name: string) => `\n\n*(${name === "figure" ? "image" : `${name} embed`})*\n\n`);
  text = text.replace(/\{\{[<%][\s\S]*?[>%]\}\}/g, "");
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  if (title) {
    const heading = /^#\s+(.+?)\s*#*\s*(?:\n|$)/.exec(text);
    const same = (a: string, b: string) => a.trim().toLowerCase().replace(/\s+/g, " ") === b.trim().toLowerCase().replace(/\s+/g, " ");
    if (heading && same(heading[1]!, title)) text = text.slice(heading[0].length).trim();
  }
  return text;
}

// ---------------------------------------------------------------------------------------------
// Alignment: which part of the script a chunk of transcript words was read from.
//
// Both sides are cut into normalized tokens (lowercase letters and digits, apostrophes dropped, so
// "Let's" matches "lets" and "real-time" matches "real time"). Every run of three tokens in the chunk
// that occurs at most twice in the script is an anchor: a likely match between the two. Misheard
// words break the runs they are in, but a chunk read from the script still has dozens of anchors,
// while ad-libbed speech has few, scattered ones. The excerpt is the window of the script, about as
// long as the chunk (with room for skips), that holds the most anchors, widened a little on both
// sides. Too few anchors and there is no excerpt: that chunk is proofread the usual way.

const TOKEN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const normalize = (token: string) => token.toLowerCase().replace(/['’]/g, "");
/** The normalized tokens of a text: lowercase letters and digits, apostrophes dropped. */
export const tokenize = (text: string): string[] => [...text.matchAll(TOKEN)].map((m) => normalize(m[0]));
const NGRAM = 3;
/** An n-gram seen more often than this in the script says too little about where the speaker is. */
const MAX_OCCURRENCES = 2;
/** Script tokens added before and after the matched region, for words at its edges. */
const MARGIN = 25;

export interface ScriptIndex {
  text: string;
  /** Start and end offsets in `text` of each token. */
  starts: number[];
  ends: number[];
  /** Token positions of each n-gram (key: the normalized tokens joined by spaces). */
  ngrams: Map<string, number[]>;
}

export function indexScript(text: string): ScriptIndex {
  const starts: number[] = [];
  const ends: number[] = [];
  const tokens: string[] = [];
  for (const match of text.matchAll(TOKEN)) {
    starts.push(match.index);
    ends.push(match.index + match[0].length);
    tokens.push(normalize(match[0]));
  }
  const ngrams = new Map<string, number[]>();
  for (let i = 0; i + NGRAM <= tokens.length; i++) {
    const key = tokens.slice(i, i + NGRAM).join(" ");
    const list = ngrams.get(key);
    if (list) list.push(i); else ngrams.set(key, [i]);
  }
  return { text, starts, ends, ngrams };
}

/**
 * The part of the script that words[start, end) were read from, as the script spells it, or
 * undefined when nothing in the script plausibly matches them.
 */
export function scriptExcerpt(index: ScriptIndex, words: readonly Word[], start: number, end: number): string | undefined {
  const tokens = words.slice(start, end).flatMap((w) => [...w.text.matchAll(TOKEN)].map((m) => normalize(m[0])));
  const anchors: number[] = []; // script token positions
  for (let i = 0; i + NGRAM <= tokens.length; i++) {
    const found = index.ngrams.get(tokens.slice(i, i + NGRAM).join(" "));
    if (found && found.length <= MAX_OCCURRENCES) anchors.push(...found);
  }
  const needed = Math.max(3, Math.ceil(tokens.length * 0.05));
  if (anchors.length < needed) return undefined;

  // The window of script positions, up to about twice the chunk's length, holding the most anchors.
  anchors.sort((a, b) => a - b);
  const width = 2 * tokens.length + 50;
  let best = { from: 0, to: 0 };
  for (let from = 0, to = 0; from < anchors.length; from++) {
    while (to < anchors.length && anchors[to]! - anchors[from]! <= width) to++;
    if (to - from > best.to - best.from) best = { from, to };
  }
  if (best.to - best.from < needed) return undefined;

  const first = Math.max(0, anchors[best.from]! - MARGIN);
  const last = Math.min(index.starts.length - 1, anchors[best.to - 1]! + NGRAM - 1 + MARGIN);
  // Out to the surrounding whitespace, so punctuation and quotes around the edge words come along.
  const from = index.text.slice(0, index.starts[first]).search(/\S*$/);
  const after = index.text.slice(index.ends[last]!).search(/\s/);
  return index.text.slice(from, after < 0 ? undefined : index.ends[last]! + after).trim();
}
