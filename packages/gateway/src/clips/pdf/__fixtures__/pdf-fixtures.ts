// Minimal hand-written PDFs for the extractor tests: one object per page, Helvetica, a correct
// `xref`. Built in memory so no binary fixture is checked in.
import { randomBytes } from "node:crypto";

const enc = new TextEncoder();

/** `(…)` string literal: backslash, parentheses escaped. */
function pdfString(s: string): string {
  const escaped = s
    .replaceAll("\\", "\\\\")
    .replaceAll("(", String.raw`\(`)
    .replaceAll(")", String.raw`\)`);
  return `(${escaped})`;
}

/**
 * Assemble numbered objects (1-based, in order) into a PDF with an `xref` whose offsets are the
 * byte offsets of each `n 0 obj`. `trailerExtra` lands inside the trailer dictionary.
 */
function assemble(objects: readonly string[], trailerExtra = ""): Uint8Array {
  let out = "%PDF-1.7\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(enc.encode(out).byteLength);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = enc.encode(out).byteLength;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra}>>\n`;
  out += `startxref\n${xrefAt}\n%%EOF\n`;
  return enc.encode(out);
}

/** Objects: 1 catalog, 2 pages, 3 font, then a page + content stream pair per entry. */
function pageObjects(streams: readonly string[]): string[] {
  const kids = streams.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${streams.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  streams.forEach((content, i) => {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${enc.encode(content).byteLength} >>\nstream\n${content}\nendstream`,
    );
  });
  return objects;
}

function textStream(text: string): string {
  return `BT /F1 12 Tf 72 720 Td ${pdfString(text)} Tj ET`;
}

/** One page per entry, each drawing its string with a single `Tj`. */
export function textPdf(pages: readonly string[]): Uint8Array {
  return assemble(pageObjects(pages.map(textStream)));
}

/** A page with no text operators (what a scan without OCR looks like to a text extractor). */
export function scannedPdf(): Uint8Array {
  return assemble(pageObjects(["0 0 0 rg 72 72 468 648 re f"]));
}

/** A text PDF with a `/Info` dictionary carrying `/Title`. */
export function titledPdf(title: string): Uint8Array {
  const objects = pageObjects([textStream("body")]);
  objects.push(`<< /Title ${pdfString(title)} >>`);
  return assemble(objects, `/Info ${objects.length} 0 R `);
}

/**
 * A text PDF under the Standard security handler with random `/O` and `/U`, so the empty user
 * password does not verify and pdf.js refuses to open it.
 */
export function encryptedPdf(): Uint8Array {
  const objects = pageObjects([textStream("secret")]);
  const hex = (): string => randomBytes(32).toString("hex");
  objects.push(`<< /Filter /Standard /V 1 /R 2 /O <${hex()}> /U <${hex()}> /P -4 >>`);
  const id = randomBytes(16).toString("hex");
  return assemble(objects, `/Encrypt ${objects.length} 0 R /ID [<${id}> <${id}>] `);
}

/** The magic, then noise. */
export function corruptPdf(): Uint8Array {
  const head = enc.encode("%PDF-1.7\n");
  const out = new Uint8Array(head.byteLength + 2048);
  out.set(head);
  out.set(randomBytes(2048), head.byteLength);
  return out;
}
