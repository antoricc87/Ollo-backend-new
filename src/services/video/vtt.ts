/**
 * WebVTT → readable transcript lines (pure). Daily's docs don't specify how
 * the speaker is marked, so every common form is read: a voice tag
 * (`<v Speaker>text</v>`), a cue identifier line, or a "Speaker: text" prefix.
 * A speaker that is a participant id is replaced by its name when known.
 * Consecutive lines from the same speaker are joined.
 */
export type TranscriptLine = { at: number; speaker: string | null; text: string };

const TIMING = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s+-->\s+/;
const seconds = (m: RegExpMatchArray) => Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
const strip = (s: string) => s.replace(/<\/?[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").trim();

export const parseVtt = (vtt: string, names: Record<string, string> = {}): TranscriptLine[] => {
  const blocks = vtt.replace(/\r\n?/g, "\n").split(/\n{2,}/);
  const out: TranscriptLine[] = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const ti = lines.findIndex((l) => TIMING.test(l));
    if (ti < 0) continue; // header, NOTE, STYLE
    const at = seconds(lines[ti].match(TIMING)!);
    const ident = ti > 0 ? lines[ti - 1] : null;
    let raw = lines.slice(ti + 1).join(" ");
    let speaker: string | null = null;
    const voice = raw.match(/<v(?:\.[^\s>]+)?\s+([^>]+)>/);
    if (voice) speaker = voice[1].trim();
    let text = strip(raw);
    if (!speaker) {
      const pre = text.match(/^([^:]{1,60}):\s+(.+)$/);
      if (pre && !/^\d/.test(pre[1])) {
        speaker = pre[1].trim();
        text = pre[2].trim();
      }
    }
    if (!speaker && ident && !/^\d+$/.test(ident)) speaker = ident;
    if (speaker && names[speaker]) speaker = names[speaker];
    if (!text) continue;
    const last = out[out.length - 1];
    if (last && last.speaker === speaker) last.text = `${last.text} ${text}`;
    else out.push({ at, speaker, text });
  }
  return out;
};

const clock = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** "[mm:ss] Speaker: text" per line; "Speaker" when nobody is marked. `offset` shifts the clock (later sessions of one call). */
export const renderLines = (lines: TranscriptLine[], offset = 0) => lines.map((l) => `[${clock(l.at + offset)}] ${l.speaker ?? "Speaker"}: ${l.text}`).join("\n");
