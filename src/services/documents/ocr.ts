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

// ---- Tesseract for Indian scripts --------------------------------------------------------------------------------------------
// NIM reads English scans well but turns Kannada and Hindi into noise (about 31% and 73% confidence in testing). Tesseract with the
// Kannada and Hindi models reads the same pages cleanly, so pages NIM is unsure about are re-read with it when it is installed.

/** Characters of the Indian scripts (Devanagari to Malayalam). */
const INDIC = /[\u0900-\u0DFF]/;
/** NIM pages below this mean confidence (0 to 100) are re-read with Tesseract. */
const NIM_TRUST = 85;

let tessLangsCache: Promise<string | null> | undefined;
/** The configured Tesseract languages that are installed (e.g. "eng+kan+hin"), or null when Tesseract or the Indian models are missing. */
export function tesseractLangs(): Promise<string | null> {
  if (!config.ocrTesseractFallback) return Promise.resolve(null);
  tessLangsCache ??= execFileAsync("tesseract", ["--list-langs"], { timeout: 15_000 })
    .then(({ stdout }) => {
      const have = new Set(stdout.split("\n").map((l) => l.trim()));
      const use = config.ocrTesseractLangs.split(/[+, ]/).filter((l) => l && have.has(l));
      return use.some((l) => l !== "eng") ? use.join("+") : null;
    })
    .catch(() => null);
  return tessLangsCache;
}

/** Tesseract TSV to readable text (lines kept, paragraphs apart) and mean word confidence. */
export function fromTsv(tsv: string): { text: string; confidence: number } {
  const lines: Array<{ par: string; words: string[] }> = [];
  let cur: { par: string; words: string[] } | null = null;
  let key = "";
  let sum = 0;
  let n = 0;
  for (const row of tsv.split("\n").slice(1)) {
    const c = row.split("\t");
    if (c.length < 12 || c[0] !== "5") continue;
    const word = c.slice(11).join("\t").trim();
    if (!word) continue;
    const conf = Number(c[10]);
    if (conf >= 0) { sum += conf; n++; }
    const k = `${c[2]}-${c[3]}-${c[4]}`;
    if (k !== key) { cur = { par: `${c[2]}-${c[3]}`, words: [] }; lines.push(cur); key = k; }
    cur!.words.push(word);
  }
  let text = "";
  let lastPar = "";
  for (const l of lines) {
    if (text) text += l.par !== lastPar ? "\n\n" : "\n";
    text += l.words.join(" ");
    lastPar = l.par;
  }
  return { text, confidence: n ? Math.round(sum / n) : 0 };
}

async function tesseractImage(file: string, langs: string): Promise<{ text: string; confidence: number }> {
  const { stdout } = await execFileAsync("tesseract", [file, "stdout", "-l", langs, "--psm", "3", "-c", "tessedit_create_tsv=1"], { timeout: 120_000, maxBuffer: 64e6, env: { ...process.env, OMP_THREAD_LIMIT: "1" } });
  return fromTsv(stdout);
}

/** Whether a page NIM read should be re-read with Tesseract. */
export function needsSecondRead(nim: { text: string; confidence: number } | null): boolean {
  return !nim || !nim.text.trim() || nim.confidence < NIM_TRUST || INDIC.test(nim.text);
}

/** Picks between the two reads of one page: NIM unless it was unsure and Tesseract was about as sure or surer. */
export function chooseRead<T extends { text: string; confidence: number }>(nim: T | null, tess: T | null): T {
  if (!tess || !tess.text.trim()) return nim ?? { text: "", confidence: 0 } as T;
  if (!nim || !nim.text.trim()) return tess;
  if (nim.confidence >= NIM_TRUST && !INDIC.test(nim.text)) return nim;
  return tess.confidence >= 50 && tess.confidence >= nim.confidence - 10 ? tess : nim;
}

/** Reads a PDF (pages drawn with pdftoppm) or a single photo through NVIDIA NIM, a few pages at a time. */
async function nvidiaOcrFile(buffer: Buffer): Promise<OcrResult> {
  if (buffer.subarray(0, 4).toString("latin1") !== "%PDF") {
    const png = buffer[0] === 0x89;
    const nim = await nvidiaOcrImage(buffer, png ? "image/png" : "image/jpeg").catch(() => null);
    let one = nim ?? { text: "", confidence: 0 };
    const langs = needsSecondRead(nim) ? await tesseractLangs() : null;
    if (langs) {
      const d = await mkdtemp(join(tmpdir(), "lirava-ocr-"));
      try {
        const f = join(d, png ? "in.png" : "in.jpg");
        await writeFile(f, buffer);
        one = chooseRead(nim, await tesseractImage(f, langs).catch(() => null));
      } finally {
        await rm(d, { recursive: true, force: true });
      }
    }
    if (!nim && !one.text) throw new Error("NVIDIA OCR could not read the image.");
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
        const pageNo = parseInt(todo[i].slice(2), 10);
        const nim = await nvidiaOcrImage(await readFile(join(dir, todo[i])), "image/jpeg").catch(() => null);
        let out = nim ?? { text: "", confidence: 0 };
        const langs = needsSecondRead(nim) ? await tesseractLangs() : null;
        if (langs) {
          try {
            // A sharper picture of just this page, for Tesseract.
            await execFileAsync("pdftoppm", ["-r", "250", "-gray", "-png", "-f", String(pageNo), "-l", String(pageNo), join(dir, "in.pdf"), join(dir, `t${pageNo}`)], { timeout: 120_000 });
            const img = (await readdir(dir)).find((f) => f.startsWith(`t${pageNo}-`) && f.endsWith(".png"));
            if (img) out = chooseRead(nim, await tesseractImage(join(dir, img), langs));
          } catch {
            /* keep the NIM read */
          }
        }
        if (!nim && !out.text) throw new Error(`NVIDIA OCR could not read page ${pageNo}.`);
        pages[i] = { page: pageNo, ...out };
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
