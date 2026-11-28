"""
Records the few sections that the generic readers in extract_pdf_acts.py cannot read because the official PDF prints their heading oddly.
Each one is listed below with the exact heading it has in the text and the heading that ends it, and the script refuses to run if either does
not match exactly once. Nothing is typed from memory: the text is what the PDF prints, with its footnote marks removed.

  IEA 145, 161   the footnote mark is glued to the number ("1145. Cross-examination..."), so the reader saw section 1145.
  IPC 17         the heading has no full stop after the number: '17 "Government".--'.

The other numbers the generic readers report as missing are not gaps: the same PDFs print them as repealed or omitted
(IPC 13, 15, 16, 56, 58, 59, 61, 62, 162 to 165, 226, 480, 490, 492; the Constitution's 238 and 389), so there is no text to hold.

Usage:  pdftotext -layout <iea>.pdf iea.txt ; pdftotext -layout <ipc>.pdf ipc.txt
        python extract_named_sections.py <iea.txt> <ipc.txt> <out_dir>
Output: <out_dir>/IEA.jsonl and <out_dir>/IPC.jsonl (only these sections: they are merged into the library by section number)
"""
import hashlib
import importlib.util
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("epa", HERE / "extract_pdf_acts.py")
epa = importlib.util.module_from_spec(spec)
spec.loader.exec_module(epa)

FETCHED = datetime.now(timezone.utc).strftime("%Y-%m-%d")

# (act code, meta, section number, title, regex of the heading line, regex of the line that ends the section)
SPECS = [
    ("IEA", epa.IEA_META, "145", "Cross-examination as to previous statements in writing", r"^\s*1145\.\s+Cross-examination as to previous statements in writing\.\s*--", r"^\s*146\.\s+Questions lawful"),
    ("IEA", epa.IEA_META, "161", "Right of adverse party as to writing used to refresh memory", r"^\s*1161\.\s+Right of adverse party as to writing used to refresh memory\.\s*--", r"^\s*162\.\s+Production of documents"),
    ("IPC", epa.IPC_META, "17", "\"Government\"", r"^\s*2\*\[17\s+\"Government\"\.--", r"^\s*18\.\s*$"),
]


def clean(text: str) -> str:
    t = re.sub(r"\d{0,3}\*{3,4}", "", text)  # footnote marks for words that were substituted or omitted
    t = re.sub(r"^\d*\*?\[", "", t.strip())
    t = re.sub(r"\]\s*$", "", t.strip())
    return re.sub(r"\s+", " ", t).strip()


def one(code: str, meta: dict, num: str, title: str, head: str, end: str, lines: list[str]) -> dict:
    heads = [i for i, l in enumerate(lines) if re.match(head, l)]
    if len(heads) != 1:
        sys.exit(f"{code} {num}: expected the heading exactly once, found {len(heads)}")
    i = heads[0]
    stop = next((j for j in range(i + 1, len(lines)) if re.match(end, lines[j])), None)
    if stop is None:
        sys.exit(f"{code} {num}: the line that ends the section was not found")
    block = [re.sub(head, "", lines[i], count=1)] + lines[i + 1 : stop]
    block = [l for l in block if not re.match(r"^\s*\d{1,3}\.\s+(Subs\.|Ins\.|Omitted|The words|Added|Rep\.)", l) and not re.fullmatch(r"\s*-{5,}\s*", l)]
    joined = ""
    for l in block:
        piece = l.strip()
        # a word split at the end of a line ("cross-" / "examined") is joined without a space
        joined += piece if joined.endswith("-") else (" " + piece if joined else piece)
    text = clean(joined)
    if len(text) < 30:
        sys.exit(f"{code} {num}: the text came out too short ({text!r})")
    return {
        "act_code": code, "act_id": meta["act_id"], "act_title": meta["title"], "year": meta["year"], "act_status": meta["status"], "in_force": meta["status"] == "in_force",
        "section_num": num, "title": title, "chapter": "", "text": text, "text_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        "source_url": meta["url"], "source_publisher": "Government of India", "dataset": meta["dataset"], "licence": epa.LICENCE, "fetched": FETCHED,
    }


def main(iea_txt: str, ipc_txt: str, out_dir: str) -> None:
    sources = {"IEA": Path(iea_txt).read_text(encoding="utf-8", errors="replace").split("\n"), "IPC": Path(ipc_txt).read_text(encoding="utf-8", errors="replace").split("\n")}
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    by_code: dict[str, list[dict]] = {}
    for code, meta, num, title, head, end in SPECS:
        by_code.setdefault(code, []).append(one(code, meta, num, title, head, end, sources[code]))
    for code, recs in by_code.items():
        with open(out / f"{code}.jsonl", "w", encoding="utf-8") as f:
            for r in recs:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        for r in recs:
            print(f"{code} {r['section_num']}: {r['text'][:110]}")


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    main(*sys.argv[1:])
