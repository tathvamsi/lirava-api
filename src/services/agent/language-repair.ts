/**
 * After the model has written a document in an Indian language, make the language true. The small model keeps English
 * headings ("GROUNDS:", "IN THE COURT OF ..."), words half in one script ("ಸಿನ್opsis"), and calls a bail application an
 * appeal, whatever the prompt says. So the result is repaired by plain rules first, then any line that is still English is
 * translated by one short model call. Never throws: on any failure the text is returned as it was.
 */
import { getLlmClient } from "./client.js";
import { llmModel } from "./providers.js";

const SCRIPT_RANGES: Array<[string, RegExp]> = [
  ["Kannada", /[ಀ-೿]/],
  ["Hindi", /[ऀ-ॿ]/],
  ["Tamil", /[஀-௿]/],
  ["Telugu", /[ఀ-౿]/],
];
const LATIN = /[A-Za-z]/g;

/** The Indian language a document is mostly written in, or null when it is mostly Latin letters. */
export function dominantLanguage(text: string): string | null {
  const latin = (text.match(LATIN) ?? []).length;
  let best: [string, number] | null = null;
  for (const [name, re] of SCRIPT_RANGES) {
    const n = [...text].filter((c) => re.test(c)).length;
    if (n > (best?.[1] ?? 0)) best = [name, n];
  }
  return best && best[1] > latin * 0.5 ? best[0] : null;
}

const KANNADA_LABELS: Array<[RegExp, string]> = [
  [/^(\W*)(?:ಸಿನ್\w*opsis|Synopsis)\s*:/i, "$1ಸಂಕ್ಷಿಪ್ತ ವಿವರ:"],
  [/^(\W*)Grounds?\s*:?/i, "$1ಆಧಾರಗಳು:"],
  [/^(\W*)Prayers?\s*:?/i, "$1ಪ್ರಾರ್ಥನೆ:"],
  [/^(\W*)Facts(?: of the Case)?\s*:?/i, "$1ಪ್ರಕರಣದ ಸಂಗತಿಗಳು:"],
  [/^(\W*)Verification\s*:?/i, "$1ಪರಿಶೀಲನೆ:"],
  [/^(\W*)Most respectfully sheweth\s*:?/i, "$1ಗೌರವಪೂರ್ವಕವಾಗಿ ಸಲ್ಲಿಸುವುದೇನೆಂದರೆ:"],
];

const COURTS: Array<[RegExp, string]> = [
  [/\bsessions judge\b/i, "ಸೆಷನ್ಸ್ ನ್ಯಾಯಾಧೀಶರ ನ್ಯಾಯಾಲಯದಲ್ಲಿ"],
  [/\bhigh court of karnataka\b/i, "ಕರ್ನಾಟಕ ಉಚ್ಚ ನ್ಯಾಯಾಲಯದಲ್ಲಿ"],
];
const CITIES: Array<[RegExp, string]> = [
  [/bengaluru|bangalore/i, "ಬೆಂಗಳೂರು"],
  [/mysuru|mysore/i, "ಮೈಸೂರು"],
  [/mangaluru|mangalore/i, "ಮಂಗಳೂರು"],
  [/hubballi|hubli/i, "ಹುಬ್ಬಳ್ಳಿ"],
  [/belagavi|belgaum/i, "ಬೆಳಗಾವಿ"],
  [/kalaburagi|gulbarga/i, "ಕಲಬುರಗಿ"],
  [/bidar/i, "ಬೀದರ್"],
];

/** A bail application is a miscellaneous application, not an appeal. */
const APPEAL_NUMBER = /ಕ್ರಿಮಿನಲ್\s+ಅಪೀಲ್\s+(?:ನಂ|ಸಂ|ಸಂಖ್ಯೆ)\.?/g;

/** A line that is mostly English, apart from section numbers, citations and placeholders. */
function mostlyEnglish(line: string): boolean {
  const stripped = line.replace(/\[[^\]]*\]/g, "").replace(/\b(?:BNSS?|BNS|IPC|CrPC|BSA|NI Act|INSC|S\.C\.R\.|SCC|AIR)\b|\b\d[\d/().,-]*\b/g, "");
  const latin = (stripped.match(LATIN) ?? []).length;
  const native = [...stripped].filter((c) => SCRIPT_RANGES.some(([, re]) => re.test(c))).length;
  return latin >= 12 && latin > native * 2;
}

export function repairKannada(text: string): string {
  return text
    .split("\n")
    .map((raw) => {
      let line = raw.replace(APPEAL_NUMBER, "ಕ್ರಿಮಿನಲ್ ವಿವಿಧ ಅರ್ಜಿ ಸಂ.");
      for (const [re, to] of KANNADA_LABELS) if (re.test(line)) return line.replace(re, to).replace(/^(\W*ಆಧಾರಗಳು:|\W*ಪ್ರಾರ್ಥನೆ:|\W*ಪ್ರಕರಣದ ಸಂಗತಿಗಳು:)\s*$/, "$1");
      const court = /^\W*in the (?:court|high court)/i.test(line) ? COURTS.find(([re]) => re.test(line)) : undefined;
      if (court) {
        const city = CITIES.find(([re]) => re.test(line))?.[1];
        line = `${city ? `${city} ` : ""}${court[1]}`;
        return /^#/.test(raw) ? `# ${line}` : line;
      }
      // "ಸಿನ್opsis"-style words: a native-script prefix glued to Latin letters.
      return line.replace(/[ಀ-೿]+[A-Za-z]{3,}\w*/g, (w) => (/^ಸಿನ್opsis$/i.test(w) ? "ಸಂಕ್ಷಿಪ್ತ ವಿವರ" : w));
    })
    .join("\n");
}

/** A bail ground that claims the half-of-sentence rule or default bail cannot stand in a murder or life-sentence case. */
const SERIOUS_OFFENCE = /\bBNS\s*10[3-4]\b|\bIPC\s*30[2-3]\b|\bಕೊಲೆ\b|\bmurder\b/i;
const HALF_SENTENCE = /ಗರಿಷ್ಠ\s+ಶಿಕ್ಷೆಯ\s+(?:ಅರ್ಧ|ಅರ್ಧದಷ್ಟು)|one[- ]half of the maximum|\b479\b/i;
export function dropUnsoundGrounds(text: string): string {
  if (!SERIOUS_OFFENCE.test(text)) return text;
  return text
    .split("\n")
    .filter((l) => !HALF_SENTENCE.test(l))
    .join("\n");
}

/** Translates the lines that are still English. Section numbers, citations and [placeholders] stay as they are. */
async function translateLines(text: string, language: string, signal?: AbortSignal): Promise<string> {
  const lines = text.split("\n");
  const todo = lines.map((l, i) => ({ l, i })).filter((x) => mostlyEnglish(x.l));
  if (!todo.length) return text;
  const response = await getLlmClient().chat.completions.create(
    {
      model: llmModel(),
      temperature: 0,
      max_tokens: 1500,
      messages: [
        {
          role: "system",
          content: `You translate lines of an Indian court paper into ${language}. Return a JSON array of strings, one per input line, in the same order and the same count, and nothing else. Keep Act names, section numbers, case citations and anything in [square brackets] exactly as written; translate every other word, and write names of courts, places and officials in ${language}. Never mix scripts inside a word.`,
        },
        { role: "user", content: JSON.stringify(todo.map((x) => x.l.replace(/^#+\s*/, ""))) },
      ],
    },
    { signal, timeout: 40000 },
  );
  const raw = response.choices[0]?.message?.content ?? "";
  const parsed: unknown = JSON.parse(/\[[\s\S]*\]/.exec(raw)?.[0] ?? "null");
  if (!Array.isArray(parsed) || parsed.length !== todo.length || parsed.some((p) => typeof p !== "string" || !p.trim())) return text;
  todo.forEach((x, k) => {
    lines[x.i] = `${/^#+\s*/.exec(x.l)?.[0] ?? ""}${(parsed[k] as string).trim()}`;
  });
  return lines.join("\n");
}

export async function repairDocumentLanguage(text: string, signal?: AbortSignal): Promise<string> {
  const language = dominantLanguage(text);
  if (!language) return text;
  try {
    let out = language === "Kannada" ? repairKannada(text) : text;
    out = dropUnsoundGrounds(out);
    return await translateLines(out, language, signal).catch(() => out);
  } catch {
    return text;
  }
}
