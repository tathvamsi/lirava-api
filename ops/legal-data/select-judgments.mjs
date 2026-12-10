import fs from "node:fs";
const all = JSON.parse(fs.readFileSync("all.json", "utf8"));
// [title fragment (upper case), year] grouped by area. Curated from general knowledge of well-known Indian precedents; matched, not computed.
const W = {
  constitutional: [["KESAVANANDA BHARATI",1973],["MANEKA GANDHI",1978],["JUSTICE K S PUTTASWAMY",2017],["JUSTICE K. S. PUTTASWAMY",2018],["S.R. BOMMAI",1994],["INDRA SAWHNEY",1992],["MINERVA MILLS",1980],["I. R. COELHO",2007],["A.K. GOPALAN",1950],["E. P. ROYAPPA",1973],["SHAYARA BANO",2017],["NAVTEJ SINGH JOHAR",2018],["JOSEPH SHINE",2018],["INDIAN YOUNG LAWYERS ASSOCIATION",2018],["SHREYA SINGHAL",2015],["PEOPLE'S UNION FOR CIVIL LIBERTIES",1997],["VISHAKA",1997],["BANDHUA MUKTI MORCHA",1983],["OLGA TELLIS",1985],["MOHINI JAIN",1992],["UNNI KRISHNAN",1993],["CHAMPAKAM DORAIRAJAN",1951],["SUPRIYO",2023],["SHAKTI VAHINI",2018],["LATA SINGH",2006],["SARLA MUDGAL",1995],["MOHD. AHMED KHAN",1985],["DANIAL LATIFI",2001]],
  criminal: [["ARNESH KUMAR",2014],["SATENDER KUMAR ANTIL",2022],["LALITA KUMARI",2013],["D.K. BASU",1996],["JOGINDER KUMAR",1994],["GURBAKSH SINGH SIBBIA",1980],["SUSHILA AGGARWAL",2020],["HUSSAINARA KHATOON",1979],["CH. BHAJAN LAL",1990],["NEEHARIKA INFRASTRUCTURE",2021],["SIDDHARTH MUKESH BHANDARI",2022],["NANDINI SATPATHY",1978],["SMT. SELVI",2010],["BACHAN SINGH",1980],["MITHU",1983],["ARNAB MANORANJAN GOSWAMI",2020],["VIJAY MADANLAL CHOUDHARY",2022],["MOHAMMED AJMAL",2012],["KHATRI",1981],["SHEELA BARSE",1983],["SUNIL BATRA",1978],["NILABATI BEHERA",1993],["RUPAN DEOL BAJAJ",1995],["PRAKASH SINGH",2006],["STATE OF PUNJAB versus GURMIT SINGH",1996],["SHARAD BIRDHI CHAND SARDA",1984],["HANUMANT",1952],["VIRSA SINGH",1958]],
  evidence: [["ANVAR P.V.",2014],["ARJUN PANDITRAO KHOTKAR",2020],["SHAFHI MOHAMMAD",2018],["TOMASO BRUNO",2015]],
  ni_act: [["DASHRATH RUPSINGH RATHOD",2014],["METERS AND INSTRUMENTS",2017],["SRIPATI SINGH",2021],["INDIAN BANK ASSOCIATION",2014],["KUMAR EXPORTS",2009],["RANGAPPA",2010],["BIR SINGH",2019],["MSR LEATHERS",2013],["BASALINGAPPA",2019],["KALAMANI TEX",2021],["N. HARIHARA KRISHNAN",2017],["JOHN K. ABRAHAM",2014],["ANSS RAJASHEKAR",2019]],
  sc_st: [["HITESH VERMA",2020],["SHAJAN SKARIA",2024],["SUBHASH KASHINATH MAHAJAN",2018],["PRATHVI RAJ CHAUHAN",2020],["SWARAN SINGH",2008],["GORIGE PENTAIAH",2008],["KHUMAN SINGH",2019],["MASUMSHA HASANASHA MUSALMAN",2000],["VILAS PANDURANG PATIL",2004]],
  civil_family: [["SALEM ADVOCATE BAR ASSOCIATION",2005],["BHAU RAM",1962],["SURAJ LAMP",2011],["SATISH CHANDER AHUJA",2020],["S.R. BATRA",2006],["HIRAL P. HARSORA",2016],["INDRA SARMA",2013],["D. VELUSAMY",2010],["VINEETA SHARMA",2020],["DANAMMA",2018],["SHILPA SAILESH",2023],["RAJNESH",2020]],
};
const picks = new Map(), unmatched = [];
for (const [area, list] of Object.entries(W)) for (const [frag, year] of list) {
  const m = all.filter((r) => r.path && r.title.toUpperCase().includes(frag.toUpperCase().replace(/ VERSUS /, " VERSUS ")) && Math.abs(r.year - year) <= 1);
  if (!m.length) { unmatched.push(frag + " " + year); continue; }
  const exact = m.filter((r) => r.title.toUpperCase().startsWith(frag.toUpperCase().slice(0, 12)));
  for (const r of (exact.length ? exact : m).slice(0, 3)) if (!picks.has(r.path)) picks.set(r.path, { area, ...r });
}
const out = [...picks.values()].map((r) => ({ area: r.area, year: r.year, title: r.title.replace(/\s+/g, " ").trim(), citation: r.citation || "", case_id: r.case_id || "", decision_date: r.decision_date || "", judge: r.judge || "", disposal: r.disposal_nature || "", path: r.path, languages: r.available_languages || "" }));
console.log("picked", out.length, "| unmatched:", unmatched.length, unmatched.join("; "));
console.log(out.filter(o => o.area === "criminal").map(o => `${o.year} ${o.title.slice(0, 55)}`).join("\n"));
fs.writeFileSync("picks.json", JSON.stringify(out, null, 1));
