/**
 * Client for the OCR service (Tesseract on our own server). It reads a scanned PDF or a photo and returns the
 * printed text page by page with a confidence score. It never guesses: a page it cannot read comes back thin or
 * with a low score, and the caller decides what to do with it.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { config } from "../../config.js";

const execFileAsync = promisify(execFile);

export interface OcrPage {
  page: number;
  text: string;
  /** Mean word confidence from Tesseract, 0 to 100. */
  confidence: number;
}

export interface OcrResult {
  pages: OcrPage[];
  /** True when the file had more pages than the service reads in one go. */
  truncated: boolean;
  lang: string;
}

const REQUEST_TIMEOUT_MS = 90_000;
/** Pages the service reads in one request. */
export const OCR_MAX_PAGES = 40;

const useNvidia = () => config.ocrProvider === "nvidia";

export function ocrEnabled(): boolean {
  if (useNvidia()) return Boolean(config.nvidiaApiKey);
  return Boolean(config.ocrBaseUrl && config.ocrApiKey);
}

/** One page image through NVIDIA NIM OCR. Lines come back in reading order with a 0 to 1 confidence each. */
async function nvidiaOcrImage(image: Buffer, mime: string): Promise<{ text: string; confidence: number }> {
  const res = await fetch(config.nvidiaOcrUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.nvidiaApiKey}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ input: [{ type: "image_url", url: `data:${mime};base64,${image.toString("base64")}` }] }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`NVIDIA OCR answered ${res.status}`);
  const body = (await res.json()) as { data?: Array<{ text_detections?: Array<{ text_prediction?: { text?: string; confidence?: number }; bounding_box?: { points?: Array<{ y: number }> } }> }> };
  const lines = (body.data?.[0]?.text_detections ?? [])
    .map((d) => ({ text: (d.text_prediction?.text ?? "").trim(), conf: d.text_prediction?.confidence ?? 0, y: d.bounding_box?.points?.[0]?.y ?? 0 }))
    .filter((l) => l.text);
  lines.sort((a, b) => a.y - b.y);
  const confidence = lines.length ? (lines.reduce((n, l) => n + l.conf, 0) / lines.length) * 100 : 0;
  return { text: lines.map((l) => l.text).join("\n"), confidence: Math.round(confidence * 10) / 10 };
}

/** Reads a PDF (pages drawn with pdftoppm) or a single photo through NVIDIA NIM, a few pages at a time. */
async function nvidiaOcrFile(buffer: Buffer): Promise<OcrResult> {
  if (buffer.subarray(0, 4).toString("latin1") !== "%PDF") {
    const mime = buffer[0] === 0x89 ? "image/png" : "image/jpeg";
    const one = await nvidiaOcrImage(buffer, mime);
    return { pages: [{ page: 1, ...one }], truncated: false, lang: "nvidia" };
  }
  const dir = await mkdtemp(join(tmpdir(), "lirava-ocr-"));
  try {
    await writeFile(join(dir, "in.pdf"), buffer);
    await execFileAsync("pdftoppm", ["-r", "150", "-jpeg", "-jpegopt", "quality=80", "-l", String(OCR_MAX_PAGES + 1), join(dir, "in.pdf"), join(dir, "p")], { timeout: 180_000 });
    const files = (await readdir(dir)).filter((f) => /^p-\d+\.jpg$/.test(f)).sort((a, b) => parseInt(a.slice(2), 10) - parseInt(b.slice(2), 10));
    const truncated = files.length > OCR_MAX_PAGES;
    const todo = files.slice(0, OCR_MAX_PAGES);
    const pages: OcrPage[] = new Array(todo.length);
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const i = next++;
        const out = await nvidiaOcrImage(await readFile(join(dir, todo[i])), "image/jpeg");
        pages[i] = { page: parseInt(todo[i].slice(2), 10), ...out };
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, todo.length) }, worker));
    return { pages, truncated, lang: "nvidia" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Sends the file to the OCR service. Throws if the service is down, busy or refuses the file. */
export async function ocrFile(buffer: Buffer): Promise<OcrResult> {
  if (!ocrEnabled()) throw new Error("OCR is not configured.");
  if (useNvidia()) return nvidiaOcrFile(buffer);
  const url = `${config.ocrBaseUrl}/ocr?lang=${encodeURIComponent(config.ocrLang)}&maxPages=${OCR_MAX_PAGES}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.ocrApiKey}`, "Content-Type": "application/octet-stream" },
    body: new Uint8Array(buffer),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OCR service answered ${res.status}`);
  const body = (await res.json()) as Partial<OcrResult>;
  if (!Array.isArray(body.pages)) throw new Error("OCR service sent an unexpected reply.");
  const pages = body.pages
    .filter((p): p is OcrPage => Boolean(p) && typeof p.page === "number" && typeof p.text === "string")
    .map((p) => ({ page: p.page, text: p.text, confidence: Number.isFinite(p.confidence) ? p.confidence : 0 }));
  return { pages, truncated: body.truncated === true, lang: typeof body.lang === "string" ? body.lang : config.ocrLang };
}
