"""
Extracts every section of an Act from the text of its official PDF, using the Act's OWN table of contents ("Arrangement of Sections") as the
list of what exists. For each section in that list the script finds its heading in the body, in order, and takes the text up to the next
heading. A section the list names but the body does not show is reported, so a gap is visible instead of silently verifying nothing.

Why this and not the margin-title / inline-heading readers in extract_pdf_acts.py: those lost most lettered sections (41A, 53A, 164A, 265A to
265L...), and the CrPC copy they read (WIPO Lex, 2006) predates the 2008 and later amendments that inserted them. India Code's PDF of the Code
is current to at least Act 22 of 2018 and lists all of them.

Nothing is typed from memory: each record is text printed in the PDF, with its URL and the fetch date. Amendment marks ("3[words]", "1***") are
removed, page footnotes are dropped, and a section that the table of contents shows as omitted or repealed gets no record.

Usage:  pdftotext -layout <act>.pdf <act>.txt
        python extract_toc_acts.py <CODE> <act>.txt <out_dir>
Output: <out_dir>/<CODE>.jsonl and <out_dir>/<CODE>.REPORT.txt
Codes:  CRPC (India Code PDF of the Code of Criminal Procedure, 1973)
"""
import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

FETCHED = datetime.now(timezone.utc).strftime("%Y-%m-%d")
LICENCE = "Government of India publication (reuse confirmed by the product owner 2026-11-18)"

ACTS = {
    "CRPC": {
        "act_id": "AC_CEN_2_1974",
        "title": "The Code of Criminal Procedure, 1973",
        "year": 1974,
        "status": "repealed",  # replaced by the BNSS on 1 July 2024; still governs earlier offences
        "dataset": "India Code PDF of the Code of Criminal Procedure, 1973 (amended; its footnotes cite Acts up to 22 of 2018)",
        "url": "https://www.indiacode.nic.in/bitstream/123456789/15272/1/the_code_of_criminal_procedure,_1973.pdf",
    },
}

FOOTNOTE = re.compile(r"^\s*\d{1,3}\.\s+(Subs\.|Ins\.|Omitted|The words|Added|Rep\.|Clause|Sub-section|Proviso|Section|Explanation|Re-numbered|Renumbered|See |Substituted|Inserted|Now |Vide )")
FIRST_HEADING = re.compile(r"^\s*(?:\d{0,3}\[)?1\.\s*Short title.*--")
TOC_LINE = re.compile(r"^\s{2,}(\d{1,3})(?:-?([A-Z]{1,2}))?\.\s+(\S.*)$")
SCHEDULE_HEAD = re.compile(r"^\s*(THE\s+)?(FIRST|SECOND)\s+SCHEDULE\b", re.I)
STATE_AMENDMENT = re.compile(r"^\s*STATE\s+AMENDMENTS?\s*$", re.I)
OMITTED = re.compile(r"^\[?\s*(Omitted|Repealed)\b", re.I)


def alnum(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def hyphen_ok(num: str) -> str:
    """'105I' is printed '105-I' in places: a pattern that accepts both."""
    return re.sub(r"(\d)([A-Z])", lambda m: m.group(1) + "-?" + m.group(2), num)


def strip_marks(text: str) -> str:
    """Removes amendment marks: '3[The police officer shall]' becomes 'The police officer shall'; '1***' (omitted words) disappears."""
    out, stack, i = [], [], 0
    while i < len(text):
        m = re.match(r"\d{1,3}\[", text[i:])
        if m and (i == 0 or not text[i - 1].isalnum()):
            stack.append("amend")
            i += m.end()
            continue
        c = text[i]
        if c == "[":
            stack.append("real")
        elif c == "]" and stack and stack.pop() == "amend":
            i += 1
            continue
        out.append(c)
        i += 1
    return re.sub(r"\s*\d{0,3}\*{3}", "", "".join(out))


def read_toc(lines: list[str]) -> tuple[int, list[tuple[str, str]]]:
    body = next(i for i, l in enumerate(lines) if FIRST_HEADING.match(l))
    toc, seen = [], set()
    for l in lines[:body]:
        m = TOC_LINE.match(l)
        if m:
            num = m.group(1) + (m.group(2) or "")
            if num not in seen:
                seen.add(num)
                toc.append((num, m.group(3).strip()))
    return body, toc


def extract(code: str, text: str) -> tuple[list[dict], list[str], list[str]]:
    meta = ACTS[code]
    lines = text.split("\n")
    body, toc = read_toc(lines)
    heads, not_found, omitted = [], [], []
    pos = body
    for num, title in toc:
        if OMITTED.match(title):
            omitted.append(num)
            continue
        key = alnum(title)[:18]
        pattern = re.compile(r"^\s*(?:\d{0,3}\[)*\s*" + hyphen_ok(num) + r"\.\s*(?:\d{0,3}\[)?\s*(.*)$")
        found = None
        for i in range(pos, len(lines)):
            m = pattern.match(lines[i])
            if not m:
                continue
            ahead = m.group(1) + " " + (lines[i + 1] if i + 1 < len(lines) else "")
            if key and key in alnum(ahead)[: len(key) + 40]:
                found = i
                break
        if found is None:
            not_found.append(num)
            continue
        heads.append((found, num, title))
        pos = found + 1

    recs = []
    for k, (i, num, title) in enumerate(heads):
        end = heads[k + 1][0] if k + 1 < len(heads) else len(lines)
        chunk = lines[i:end]
        chunk[0] = re.sub(r"^\s*(?:\d{0,3}\[)*\s*" + hyphen_ok(num) + r"\.\s*", "", chunk[0])
        # State amendments (a block that starts with a "STATE AMENDMENT" line, at the end of a section) change the law in single States only,
        # so they are not part of the Act's central text.
        # The last section runs on into the Schedules and Forms, which are not part of it.
        cut = next((j for j, l in enumerate(chunk) if STATE_AMENDMENT.match(l) or SCHEDULE_HEAD.match(l)), None)
        if cut is not None:
            chunk = chunk[:cut]
        kept, in_footnote = [], False
        for l in chunk:
            if FOOTNOTE.match(l):
                in_footnote = True  # a page-bottom footnote; it may wrap onto following lines until a blank line
                continue
            if in_footnote and l.strip():
                continue
            in_footnote = False
            if re.fullmatch(r"\s*\d{1,3}\s*", l) or re.fullmatch(r"\s*_{3,}\s*", l):
                continue
            kept.append(l)
        chunk = kept
        body_text = strip_marks("\n".join(chunk))
        body_text = re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]+", " ", body_text)).strip()
        # a chapter (or part) heading at the end belongs to the next section: cut from the last "CHAPTER ..." line when little follows it
        last_chapter = None
        for mc in re.finditer(r"\n\s*CHAPTER\s+[IVXLC]+[A-Z]?\b", body_text):
            last_chapter = mc
        if last_chapter and len(body_text) - last_chapter.start() < 300:
            body_text = body_text[: last_chapter.start()].strip()
        clean_title = re.sub(r"\s+", " ", strip_marks(title)).rstrip(". ")
        # the heading line repeats the title ("Title.--text"); the library stores the text without it
        mt = re.match(r"^(.{3,260}?)\.?\s*--\s*", body_text, re.S)
        if mt and alnum(mt.group(1))[:20] == alnum(clean_title)[:20]:
            body_text = body_text[mt.end():].lstrip()
        if len(body_text) < 15:
            not_found.append(num)
            continue
        recs.append(
            {
                "act_code": code,
                "act_id": meta["act_id"],
                "act_title": meta["title"],
                "year": meta["year"],
                "act_status": meta["status"],
                "in_force": meta["status"] == "in_force",
                "section_num": num,
                "title": clean_title,
                "chapter": "",
                "text": body_text,
                "text_sha256": hashlib.sha256(body_text.encode("utf-8")).hexdigest(),
                "source_url": meta["url"],
                "source_publisher": "Government of India (India Code)",
                "dataset": meta["dataset"],
                "licence": LICENCE,
                "fetched": FETCHED,
            }
        )
    return recs, not_found, omitted


def main(code: str, txt_path: str, out_dir: str) -> None:
    text = Path(txt_path).read_text(encoding="utf-8", errors="replace")
    recs, not_found, omitted = extract(code, text)
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    with open(out / f"{code}.jsonl", "w", encoding="utf-8") as f:
        for r in recs:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    report = f"{code}: {len(recs)} sections extracted; listed in the table of contents but not found in the body: {len(not_found)} {not_found}; listed as omitted or repealed (no text): {len(omitted)} {omitted}"
    (out / f"{code}.REPORT.txt").write_text(report + "\n", encoding="utf-8")
    print(report)


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[1] not in ACTS:
        sys.exit(__doc__)
    main(*sys.argv[1:])
