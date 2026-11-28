"""
Reads the Schedule to the Limitation Act, 1963 (the table of periods of limitation: Articles 1 to 137) from India Code and writes one
record per Article in the shape scripts/ingest-statutes.ts reads.

Why a separate script: India Code holds the Schedule as one item with no text of its own; the table is in an attached PDF with a text layer.
fetch_india_code.py reads sections and deliberately skips schedule entries. Nothing here is typed from memory: every Article is the text
printed in that file, with its India Code URL and the date it was fetched.

The Articles are stored under their own act code, LIMITART, so "Article 19" can never be confused with "Section 19" of the Act (LIMIT).

Each record's text is the Article as printed, with wrapped lines joined and page numbers and amendment footnotes removed. Where a row is
simple (one description, one period, one starting point) it is also laid out under three labels. A row with sub-clauses (for example
Article 133) is kept as printed, because splitting it by pattern would guess which period belongs to which clause.

Usage:  python extract_limitation_schedule.py <out_dir>
Output: <out_dir>/LIMITART.jsonl and <out_dir>/LIMITART.REPORT.txt
"""
import hashlib
import importlib.util
import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("fic", HERE / "fetch_india_code.py")
fic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fic)

ACT_TITLE = "The Limitation Act, 1963"
YEAR = 1963
CODE = "LIMITART"
SCHEDULE_TITLE = "The Limitation Act, 1963: Schedule (periods of limitation)"

NUMBER_WORDS = (
    "One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|Eleven|Twelve|Thirteen|Fourteen|Fifteen|Sixteen|Seventeen|Eighteen|Nineteen|"
    "Twenty|Thirty|Forty|Fifty|Sixty|Seventy|Eighty|Ninety|Hundred"
)
# A period written in the middle column starts with a capital: "Three years.", "Ninety days.", "Thirty years."
PERIOD = re.compile(rf"\b((?:{NUMBER_WORDS})(?:[- ](?:{NUMBER_WORDS}))? (?:years?|months?|days?|weeks?)\.)")
FOOTNOTE = re.compile(r"^\d+\.\s+(?:Subs\.|Ins\.|Omitted|Added|Rep\.|Renumbered|The words|Clause|Sub-clause)")
COLUMN_HEAD = re.compile(r"^Description of (?:suit|appeal|application)", re.I)
ENTRY = re.compile(r"^(\d{1,3})\.\s+(\S.*)$")
DIVISION = re.compile(r"^(FIRST|SECOND|THIRD) DIVISION[—-]+(.+)$")
PART = re.compile(r"^PART\s+([IVX]+)\.?[—-]+(.+)$")


def tidy(text: str) -> str:
    t = re.sub(r"\b\d+\[([^\]]*)\]", r"\1", text)  # "1[When]": a footnote mark around the words that were substituted
    t = t.replace("\xa0", " ")
    return re.sub(r"\s+", " ", t).strip()


def parse(text: str) -> tuple[list[dict], list[str]]:
    lines = [l.rstrip() for l in text.replace("\f", "\n").splitlines()]
    entries: list[dict] = []
    division = part = ""
    current: dict | None = None
    last = 0
    problems: list[str] = []
    started = False
    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        m = DIVISION.match(line)
        if m:
            division, part, started = f"{m.group(1).title()} Division: {m.group(2).strip().title()}", "", True
            current = None
            continue
        if not started:
            continue
        m = PART.match(line)
        if m:
            part = f"Part {m.group(1)}: {m.group(2).strip().title()}"
            current = None
            continue
        if re.fullmatch(r"\d{1,3}", line) or COLUMN_HEAD.match(line) or FOOTNOTE.match(line):
            continue  # a page number, the column headings, or an amendment footnote
        m = ENTRY.match(line)
        # An Article number runs 1, 2, 3...: a line that merely starts with a number is text of the row, not a new Article.
        if m and int(m.group(1)) == last + 1:
            last = int(m.group(1))
            current = {"n": last, "division": division, "part": part, "lines": [m.group(2)]}
            entries.append(current)
            continue
        if current is not None:
            current["lines"].append(line)
        else:
            problems.append(f"text outside an Article: {line[:80]}")
    return entries, problems


def lay_out(body: str) -> tuple[str, bool]:
    """Description / period / starting point, only when the row is simple enough to split without guessing."""
    if re.search(r"(?:^|\s)\([a-z]\)\s", body):
        return body, False  # sub-clauses with their own periods
    hits = list(PERIOD.finditer(body))
    if len(hits) != 1:
        return body, False
    h = hits[0]
    description, period, starts = body[: h.start()].strip(), h.group(1), body[h.end() :].strip()
    if not description or not starts or len(description) > 400:
        return body, False
    return f"Description: {description}\nPeriod of limitation: {period}\nTime from which the period begins to run: {starts}", True


def main(out_dir: str) -> None:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    act_id = fic.central_act_id(ACT_TITLE)
    if not act_id:
        sys.exit("The Limitation Act is not on India Code under that title.")
    item = next(
        (it for it in fic.search(f'dc.identifier.act_name:"{ACT_TITLE}"') if fic.first(it["metadata"], "dc.identifier.collection") == "SCHEDULE" and fic.first(it["metadata"], "dc.identifier.act_id") == act_id),
        None,
    )
    if not item:
        sys.exit("No Schedule item for the Limitation Act on India Code.")
    text_url = None
    for bundle in fic.get(item["_links"]["bundles"]["href"])["_embedded"]["bundles"]:
        if bundle["name"] == "TEXT":
            files = fic.get(bundle["_links"]["bitstreams"]["href"])["_embedded"]["bitstreams"]
            text_url = files[0]["_links"]["content"]["href"]
    if not text_url:
        sys.exit("The Schedule item has no text file.")
    req = urllib.request.Request(text_url, headers={"User-Agent": "Mozilla/5.0"})
    raw = urllib.request.urlopen(req, timeout=90).read().decode("utf-8", errors="replace")

    entries, problems = parse(raw)
    fetched = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    source_url = f"https://indiacode.gov.in/handle/{item['handle']}"
    records, split = [], 0
    for e in entries:
        body = tidy(" ".join(e["lines"]))
        laid, ok = lay_out(body)
        split += ok
        title = tidy(re.split(r"(?<=[.;:])\s", body, maxsplit=1)[0])[:160]
        head = f"Article {e['n']} of the Schedule to the Limitation Act, 1963 ({e['division']}; {e['part']})."
        if ok:
            text = f"{head}\n{laid}"
        else:
            text = f"{head} As printed (columns: description, period of limitation, time from which the period begins to run):\n{body}"
        records.append(
            {
                "act_code": CODE,
                "act_id": act_id,
                "act_title": SCHEDULE_TITLE,
                "year": YEAR,
                "act_status": "in_force",
                "in_force": True,
                "section_num": str(e["n"]),
                "title": title,
                "chapter": f"{e['division']}; {e['part']}".strip("; "),
                "text": text,
                "text_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
                "source_url": source_url,
                "source_publisher": fic.PUBLISHER,
                "dataset": fic.DATASET,
                "licence": fic.LICENCE,
                "fetched": fetched,
            }
        )
    with open(out / f"{CODE}.jsonl", "w", encoding="utf-8") as f:
        for r in records:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    nums = {int(r["section_num"]) for r in records}
    missing = [n for n in range(1, 138) if n not in nums]
    report = (
        f"{CODE} {len(records)} Articles read (expected 137); numbers 1..137 with no row: {len(missing)}{' -> ' + ','.join(map(str, missing)) if missing else ''}; "
        f"laid out in three labelled columns: {split}; kept as printed: {len(records) - split}; stray lines: {len(problems)}\n"
        + "\n".join(problems[:20])
    )
    (out / f"{CODE}.REPORT.txt").write_text(report + "\n", encoding="utf-8")
    print(report)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    main(sys.argv[1])
