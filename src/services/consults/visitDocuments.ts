/**
 * VISIT DOCUMENTS (Phase 1, Dec 8 2026) — the patient's downloadable copies of
 * a finished consult: the after-visit summary, the full SOAP note and each
 * referral letter, as PDFs built on request from the stored record (nothing is
 * stored as a file). Letters are drafted with bracket placeholders; the
 * patient's copy fills them from the record and the patient's profile.
 */
import { PDFDocument, PDFFont, StandardFonts, rgb } from "pdf-lib";
import moment from "moment";
import type { RecordWire } from "../seam/phase1/consultRecord.model";

export type DocKind = { kind: "summary" } | { kind: "note" } | { kind: "referral"; index: number };
export type PatientLine = { name: string; dob: Date | null };

/** "summary" | "note" | "referral-1" (1-based) → the document; anything else → null. */
export const parseDoc = (raw: string, rec: RecordWire): DocKind | null => {
  if (raw === "summary") return { kind: "summary" };
  if (raw === "note") return { kind: "note" };
  const m = /^referral-(\d{1,2})$/.exec(raw);
  if (m) {
    const index = Number(m[1]) - 1;
    return index >= 0 && index < rec.referrals.length ? { kind: "referral", index } : null;
  }
  return null;
};

const day = (d: Date | string) => moment(d).format("D MMMM YYYY");

/** Fills a letter's bracket placeholders for the patient's own copy. Unknown ones stay as written. */
export const fillPlaceholders = (body: string, rec: RecordWire, p: PatientLine) =>
  body
    .replace(/\[PATIENT\]/g, p.name || "[PATIENT]")
    .replace(/\[DATE OF BIRTH\]/g, p.dob ? day(p.dob) : "[DATE OF BIRTH]")
    .replace(/\[CLINICIAN\]/g, `Dr. ${rec.clinicianName}`)
    .replace(/\[CLINIC\]/g, rec.clinicName || "Ollo Health")
    .replace(/\[DATE\]/g, day(rec.signedAt));

const diagnosisLines = (rec: RecordWire) => rec.diagnoses.map((d) => `${d.text}${d.code ? ` (${d.code})` : ""}${d.primary && rec.diagnoses.length > 1 ? " - main" : ""}`);

/** Title, file stem and body text of one document. */
export const documentText = (doc: DocKind, rec: RecordWire, p: PatientLine): { title: string; stem: string; body: string } => {
  const on = moment(rec.signedAt).format("YYYY-MM-DD");
  if (doc.kind === "summary") {
    return {
      title: "After-visit summary",
      stem: `Ollo-visit-summary-${on}`,
      body: `Diagnosis\n${diagnosisLines(rec).map((l) => `- ${l}`).join("\n")}\n\n${rec.afterVisitSummary}${rec.referrals.length ? `\n\nReferrals\n${rec.referrals.map((r) => `- ${r.specialty}${r.reason ? `: ${r.reason}` : ""}`).join("\n")}` : ""}`,
    };
  }
  if (doc.kind === "note") return { title: "Visit note (SOAP)", stem: `Ollo-visit-note-${on}`, body: `Diagnosis\n${diagnosisLines(rec).map((l) => `- ${l}`).join("\n")}\n\n${rec.soapNote}` };
  const r = rec.referrals[doc.index];
  return { title: `Referral - ${r.specialty}`, stem: `Ollo-referral-${r.specialty.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "specialist"}-${on}`, body: fillPlaceholders(r.body, rec, p) };
};

/* ---------------------------------- render ---------------------------------- */

const PAGE = { w: 595.28, h: 841.89, margin: 56 }; // A4
const SIZE = 10.5;
const LEAD = 15;

/** The standard fonts are WinAnsi: common typography is mapped, anything else unencodable becomes "?". */
const encodable = (font: PDFFont) => {
  const cache = new Map<string, string>();
  const MAP: Record<string, string> = { "→": "->", "←": "<-", "≤": "<=", "≥": ">=", " ": " ", " ": " ", " ": " " };
  return (text: string) =>
    Array.from(text)
      .map((ch) => {
        if (ch === "\n" || ch === "\t") return ch === "\t" ? "  " : ch;
        if (cache.has(ch)) return cache.get(ch)!;
        let out = MAP[ch] ?? ch;
        try {
          font.encodeText(out);
        } catch {
          out = "?";
        }
        cache.set(ch, out);
        return out;
      })
      .join("");
};

const wrap = (text: string, font: PDFFont, size: number, width: number): string[] => {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    if (!para.trim()) {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      const next = line + word;
      if (font.widthOfTextAtSize(next.trimEnd(), size) <= width) {
        line = next;
        continue;
      }
      if (line.trim()) out.push(line.trimEnd());
      // A single word longer than the line is cut.
      let w = word.trimStart();
      while (font.widthOfTextAtSize(w, size) > width) {
        let cut = w.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > width) cut--;
        out.push(w.slice(0, cut));
        w = w.slice(cut);
      }
      line = w;
    }
    out.push(line.trimEnd());
  }
  return out;
};

/** A plain A4 document: header (title, patient, doctor, date), the body text, page numbers. */
export const renderPdf = async (doc: DocKind, rec: RecordWire, p: PatientLine): Promise<{ bytes: Uint8Array; filename: string }> => {
  const { title, stem, body } = documentText(doc, rec, p);
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setProducer("Ollo Health");
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const clean = encodable(regular);
  const width = PAGE.w - PAGE.margin * 2;
  const ink = rgb(0.1, 0.1, 0.1);
  const muted = rgb(0.4, 0.4, 0.4);

  let page = pdf.addPage([PAGE.w, PAGE.h]);
  let y = PAGE.h - PAGE.margin;
  const header = [
    `Patient: ${p.name || "-"}${p.dob ? `   Date of birth: ${day(p.dob)}` : ""}`,
    `Doctor: Dr. ${rec.clinicianName}${rec.clinicName ? `, ${rec.clinicName}` : ""}   Visit: ${day(rec.signedAt)}`,
  ];
  page.drawText(clean(title), { x: PAGE.margin, y, size: 16, font: bold, color: ink });
  y -= 24;
  for (const h of header) {
    page.drawText(clean(h), { x: PAGE.margin, y, size: 9.5, font: regular, color: muted });
    y -= 13;
  }
  y -= 4;
  page.drawLine({ start: { x: PAGE.margin, y }, end: { x: PAGE.w - PAGE.margin, y }, thickness: 0.5, color: muted });
  y -= 20;

  for (const line of wrap(clean(body), regular, SIZE, width)) {
    if (y < PAGE.margin + 24) {
      page = pdf.addPage([PAGE.w, PAGE.h]);
      y = PAGE.h - PAGE.margin;
    }
    // Lines in capitals (the SOAP headings) and short section labels read as headings.
    const heading = line.length > 1 && line.length < 60 && (line === line.toUpperCase() && /[A-Z]/.test(line) || /^(Diagnosis|Referrals)$/.test(line));
    if (line) page.drawText(line, { x: PAGE.margin, y, size: SIZE, font: heading ? bold : regular, color: ink });
    y -= LEAD;
  }

  const pages = pdf.getPages();
  pages.forEach((pg, i) => {
    pg.drawText(clean(`Ollo Health - ${title} - page ${i + 1} of ${pages.length}`), { x: PAGE.margin, y: PAGE.margin - 24, size: 8, font: regular, color: muted });
  });
  return { bytes: await pdf.save(), filename: `${stem}.pdf` };
};
