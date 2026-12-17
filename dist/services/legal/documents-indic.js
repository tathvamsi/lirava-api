/**
 * The PDF of a document written in Kannada, Hindi, Marathi, Tamil or Telugu. The Latin-only renderer in documents.ts cannot
 * draw these scripts, and pdf-lib does not shape them (conjuncts and vowel signs come out in the wrong place), so they are
 * laid out with PDFKit, which does. Each script uses its Noto Serif face from assets/fonts; Latin text, numbers and
 * punctuation use Times, because the Noto script fonts carry no Latin letters.
 */
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import { LATIN_EQUIVALENTS, parseBlocks, UnsupportedTextError } from "./documents.js";
const SCRIPTS = [
    { name: "Kannada", re: /[ಀ-೿]/ },
    { name: "Devanagari", re: /[ऀ-ॿ꣠-ꣿ]/ },
    { name: "Tamil", re: /[஀-௿]/ },
    { name: "Telugu", re: /[ఀ-౿]/ },
];
const FONT_DIR = fileURLToPath(new URL("../../../assets/fonts/", import.meta.url));
const ZERO_WIDTH_JOINERS = /[‌‍]/;
export function usesIndicScript(text) {
    return SCRIPTS.some((s) => s.re.test(text));
}
/** Splits text into runs of one script, so each can be drawn with its own font. Joiners stay inside the Indic word. */
function runsOf(text) {
    const runs = [];
    for (const ch of text) {
        const script = SCRIPTS.find((s) => s.re.test(ch))?.name ?? (ZERO_WIDTH_JOINERS.test(ch) ? (runs.at(-1)?.script ?? null) : null);
        const last = runs.at(-1);
        if (last && last.script === script)
            last.text += ch;
        else
            runs.push({ text: ch, script });
    }
    return runs;
}
/** Latin text mapped to what Times can draw; any other character it cannot draw is reported, never dropped quietly. */
function clean(text, bad) {
    let out = "";
    for (const ch of text.replace(/\s+/g, " ")) {
        if (SCRIPTS.some((s) => s.re.test(ch)) || ZERO_WIDTH_JOINERS.test(ch)) {
            out += ch;
            continue;
        }
        for (const m of LATIN_EQUIVALENTS[ch] ?? ch) {
            if (m.codePointAt(0) <= 0xff)
                out += m;
            else
                bad.add(m);
        }
    }
    return out.trim();
}
export async function generateIndicPdf(input) {
    const left = 108;
    const width = 595.28 - left - 72;
    const doc = new PDFDocument({ size: "A4", margins: { top: 72, bottom: 80, left, right: 72 }, bufferPages: true });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    const done = new Promise((resolve, reject) => {
        doc.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
        doc.on("error", reject);
    });
    for (const s of SCRIPTS) {
        doc.registerFont(s.name, `${FONT_DIR}NotoSerif${s.name}-Regular.ttf`);
        doc.registerFont(`${s.name}-Bold`, `${FONT_DIR}NotoSerif${s.name}-Bold.ttf`);
    }
    const bad = new Set();
    const fontFor = (script, bold) => (script ? (bold ? `${script}-Bold` : script) : bold ? "Times-Bold" : "Times-Roman");
    const bottomLimit = () => doc.page.height - doc.page.margins.bottom;
    /**
     * One paragraph, wrapped by hand. Words are drawn run by run so that Indic and Latin text in one line sit on the same
     * baseline (PDFKit's own "continued" text lines up the tops of the fonts, which floats Latin text above the line).
     */
    const write = (raw, o) => {
        const text = clean(raw, bad);
        if (!text)
            return;
        const x0 = o.x ?? left;
        const w = o.w ?? width;
        const bold = o.bold ?? false;
        const lineH = o.size * 1.7;
        const measure = (t, fn) => doc.font(fn).fontSize(o.size).widthOfString(t);
        const spaceW = measure(" ", fontFor(null, bold));
        const lines = [];
        let cur = { pieces: [], width: 0 };
        for (const word of text.split(" ").filter(Boolean)) {
            const pieces = runsOf(word).map((r) => {
                const fn = fontFor(r.script, bold);
                return { t: r.text, fn, w: measure(r.text, fn) };
            });
            const ww = pieces.reduce((sum, p) => sum + p.w, 0);
            if (cur.pieces.length && cur.width + spaceW + ww > w) {
                lines.push(cur);
                cur = { pieces: [], width: 0 };
            }
            if (cur.pieces.length) {
                cur.pieces.push({ t: " ", fn: fontFor(null, bold), w: spaceW });
                cur.width += spaceW;
            }
            cur.pieces.push(...pieces);
            cur.width += ww;
        }
        if (cur.pieces.length)
            lines.push(cur);
        let y = o.y ?? doc.y;
        for (const line of lines) {
            if (y + lineH > bottomLimit()) {
                doc.addPage();
                y = doc.page.margins.top;
            }
            const baseline = y + o.size;
            let cx = x0 + (o.align === "center" ? Math.max(0, (w - line.width) / 2) : 0);
            for (const p of line.pieces) {
                if (p.t !== " ") {
                    doc.font(p.fn).fontSize(o.size);
                    const ascent = (doc._font.ascender / 1000) * o.size;
                    doc.fillColor("#000000").text(p.t, cx, baseline - ascent, { lineBreak: false });
                }
                cx += p.w;
            }
            y += lineH;
        }
        doc.x = left;
        doc.y = y;
    };
    write(input.title.trim() || "Document", { bold: true, size: 14, align: "center" });
    doc.moveDown(0.8);
    for (const block of parseBlocks(input.content)) {
        if (block.type === "gap") {
            doc.moveDown(0.25);
        }
        else if (block.type === "rule") {
            doc.moveTo(left, doc.y + 3).lineTo(left + width, doc.y + 3).lineWidth(0.5).strokeColor("#666666").stroke();
            doc.moveDown(0.8);
        }
        else if (block.type === "heading") {
            doc.moveDown(block.level === 1 ? 0.6 : 0.3);
            write(block.text, { bold: true, size: block.level === 1 ? 14 : 12.5, align: block.level === 1 ? "center" : "left" });
            doc.moveDown(0.2);
        }
        else if (block.type === "table") {
            const cols = Math.max(...block.rows.map((r) => r.length));
            const cw = width / cols;
            for (const [ri, row] of block.rows.entries()) {
                const cells = Array.from({ length: cols }, (_, c) => clean(row[c] ?? "", bad));
                const longest = Math.max(...cells.map((t) => Math.ceil((t.length * 10 * 0.62) / (cw - 8)) || 1));
                const h = longest * 10 * 1.7 + 8;
                if (doc.y + h > bottomLimit())
                    doc.addPage();
                const top = doc.y;
                cells.forEach((t, c) => {
                    doc.rect(left + c * cw, top, cw, h).lineWidth(0.5).strokeColor("#777777").stroke();
                    write(t, { bold: ri === 0, size: 10, x: left + c * cw + 4, w: cw - 8, y: top + 4 });
                });
                doc.x = left;
                doc.y = top + h;
            }
            doc.moveDown(0.6);
        }
        else {
            const indent = block.type === "item" ? 24 : 0;
            const top = doc.y;
            if (block.type === "item")
                write(block.marker, { size: 11.5, w: indent, y: top });
            write(block.text, { size: 11.5, x: left + indent, w: width - indent, y: top });
            doc.x = left;
            doc.moveDown(0.3);
        }
    }
    if (bad.size)
        throw new UnsupportedTextError([...bad]);
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
        doc.switchToPage(i);
        doc.page.margins.bottom = 0; // otherwise text this low would start a new page
        doc.font("Times-Roman").fontSize(9).fillColor("#595959").text(`Page ${i + 1} of ${range.count}`, left, 790, { width, align: "center", lineBreak: false });
        doc.fontSize(8).fillColor("#808080").text("Draft prepared with Lirava. Review before filing.", left, 802, { width, align: "center", lineBreak: false });
    }
    doc.end();
    return done;
}
