// Measures, against a running API, whether the answer to a background question reaches the live event stream.
//
// Why: the chat shows an answer as it is written only if the server that runs the question is the same one that holds the browser's
// event stream (the event bus and run state live in one process's memory). On a host that runs several instances (serverless) they can
// differ and the answer arrives only after a reload. On one always-on process every question shows live. This script tells which you have.
//
// It CREATES a throwaway account and a few chats on the API you point it at, and asks real questions (the model is called). Run it
// only against a server you mean to test, and never by accident: there is deliberately no default address.
//
// Usage:  node scripts/stream-probe.mjs <api base url> [number of questions, default 6]
//   e.g.  node scripts/stream-probe.mjs http://127.0.0.1:4000 4
const base = process.argv[2];
const trials = Number(process.argv[3] ?? 6);
if (!base || !/^https?:\/\//.test(base)) {
  console.error("Give the API address, for example: node scripts/stream-probe.mjs http://127.0.0.1:4000");
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = Date.now();
const email = `stream_probe_${stamp}@example.com`;
const password = "Password123!Probe";

async function json(path, opts = {}, token) {
  const res = await fetch(`${base}${path}`, { ...opts, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(opts.headers ?? {}) } });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

const reg = await json("/api/auth/register", { method: "POST", body: JSON.stringify({ name: "Stream probe (throwaway)", email, password }) });
console.log("register:", reg.status);
const token = reg.body?.token ?? (await json("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) })).body?.token;
if (!token) {
  console.log("Could not sign in (a signup gate may be on):", JSON.stringify(reg.body).slice(0, 300));
  process.exit(1);
}

// One long-lived stream, as a browser tab holds.
const events = [];
const ctl = new AbortController();
const res = await fetch(`${base}/api/events`, { headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" }, signal: ctl.signal });
console.log("stream open:", res.status, res.headers.get("content-type"));
(async () => {
  const dec = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = frame.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        try {
          const ev = JSON.parse(line.slice(5));
          events.push({ type: ev.type, conv: ev.conversationId ?? ev.data?.conversationId, role: ev.data?.role });
        } catch { /* not JSON */ }
      }
    }
  } catch { /* closed at the end */ }
})();
await sleep(1500);

const results = [];
for (let n = 1; n <= trials; n++) {
  const conv = `conv_probe_${stamp}_${n}`;
  await json("/api/conversations", { method: "POST", body: JSON.stringify({ vakilId: "lirava_master", id: conv, title: `probe ${n}` }) }, token);
  const t0 = Date.now();
  const mark = events.length;
  const sent = await json("/api/agent/message", { method: "POST", body: JSON.stringify({ vakilId: "lirava_master", conversationId: conv, text: "In one sentence, which BNSS section covers anticipatory bail?", background: true }) }, token);
  const postMs = Date.now() - t0;
  // Wait for the answer to be saved (read the database through the API), up to 90 seconds.
  let savedMs = null;
  while (Date.now() - t0 < 90000) {
    const c = await json(`/api/conversations/${conv}`, {}, token);
    if ((c.body?.messages ?? []).some((m) => m.role === "vakil")) { savedMs = Date.now() - t0; break; }
    await sleep(1500);
  }
  await sleep(1500);
  const mine = events.slice(mark).filter((e) => e.conv === conv || e.type === "message_delta");
  const types = {};
  for (const e of mine) types[e.type] = (types[e.type] ?? 0) + 1;
  const finalOnStream = mine.some((e) => e.type === "message" && e.role === "vakil");
  results.push({ n, post: sent.status, postMs, savedMs, streamEvents: mine.length, types, finalOnStream });
  console.log(JSON.stringify(results.at(-1)));
}
ctl.abort();
const saved = results.filter((r) => r.savedMs !== null).length;
const live = results.filter((r) => r.streamEvents > 0).length;
const final = results.filter((r) => r.finalOnStream).length;
console.log(`\nSUMMARY: ${trials} questions; answer saved in ${saved}; any event reached the stream in ${live}; final answer reached the stream in ${final}`);
console.log(final === trials ? "Every answer was delivered live: this host keeps the stream and the run together." : "Some answers did not reach the stream: the stream and the run are on different instances, or the run stopped early.");
process.exit(0);
