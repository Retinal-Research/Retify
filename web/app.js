// Retify hallucination review, a static page: the images come from a data folder (manifest.json + images),
// and, for a reviewer in a session, from the private sets the relay keeps on the lab machine. Each set is one tab;
// its task (guidelines.json "tasks") gives the words, the answer buttons, the legend and the guidelines.
// Every answer is kept in this browser (localStorage). With a relay (RETIFY_LABELS_URL, the lab's server) the
// reviewer also gives a name, and the answers are sent to the lab as they are made, so they can continue on
// any computer and everyone sees everyone's progress (never their answers). Without one, answers leave the
// browser only as a file the reviewer downloads.
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DATA = (params.get("data") || window.RETIFY_DATA_URL || "").replace(/\/?$/, "/");
const RELAY = (params.get("relay") || window.RETIFY_LABELS_URL || "").replace(/\/+$/, "");
let set = null, files = [], lab = {}, i = 0, filt = "all";
let G = {}, task = null, sets = [];   // guidelines.json; the task of the set; every set, one tab each
// Annotating: the set's cases. Disagreement (only for the reviewers named in guidelines.json): the reviewer's own
// list of cases the annotators disagree on, whose answers are kept apart, under "<set>@disagreement"
let mode = "annotate", reviewList = [];
const active = () => set.id + (mode === "disagreement" ? "@disagreement" : "");
let me = null;          // the reviewer's session on the relay: {id, name, key}

// a case's state: "p" to do, else "v<answer>"; an answer is the option's place in the task's list
const st = (f) => (lab[f] && lab[f].hallucination != null ? "v" + lab[f].hallucination : "p");
const opts = () => task.options;
const tone = (s) => (s === "p" ? "" : "t-" + ((opts()[+s.slice(1)] || {}).tone || "no"));
// the image of a case: from the data folder, or for a private set from the relay, with the session's key
const blobs = new Map();
function imgSrc(f) {
  if (!set.private) return Promise.resolve(DATA + set.dir + encodeURIComponent(f));
  if (blobs.has(f)) { const p = blobs.get(f); blobs.delete(f); blobs.set(f, p); return p; }
  const p = fetch(RELAY + "/image?set=" + encodeURIComponent(set.id) + "&name=" + encodeURIComponent(f) + "&session=" + (me ? me.id : ""),
    { headers: me ? { "X-Retify-Key": me.key } : {}, cache: "no-store" })
    .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.blob(); })
    .then((b) => URL.createObjectURL(b));
  blobs.set(f, p);
  p.catch(() => blobs.delete(f));
  while (blobs.size > 5) {   // the last few only; the one on screen is always the newest
    const [k, old] = blobs.entries().next().value;
    blobs.delete(k);
    old.then((u) => setTimeout(() => URL.revokeObjectURL(u), 60000), () => {});
  }
  return p;
}
const key = () => "retify.labels." + active() + (me ? "." + me.id : "");

function nextTodo(from) {
  for (let k = from; k < files.length; k++) if (st(files[k]) === "p") return k;
  for (let k = 0; k < from; k++) if (st(files[k]) === "p") return k;
  return -1;
}
function save(t, err) { const s = $("save"); s.textContent = t; s.classList.toggle("err", !!err); }
function store(changed) {
  try {
    localStorage.setItem(key(), JSON.stringify({ set: active(), labels: lab }));
    if (me) { queue(changed || []); return true; }
    save("Saved in this browser · " + new Date().toLocaleTimeString());
    return true;
  } catch (e) {
    save("Not saved — download your annotations before closing", true);
    return false;
  }
}
function restore() {
  try { lab = JSON.parse(localStorage.getItem(key()) || "{}").labels || {}; } catch (e) { lab = {}; }
}

function stats() {
  const n = files.length, count = opts().map((o, v) => files.filter((f) => st(f) === "v" + v).length);
  const done = count.reduce((a, b) => a + b, 0);
  $("ntotal").textContent = n; $("pdone").textContent = done + " / " + n;
  const C = $("pcounts"); C.replaceChildren();
  opts().forEach((o, v) => { const sp = document.createElement("span"); const b = document.createElement("b"); b.textContent = count[v]; sp.append(o.short + " ", b); C.append(sp); });
  const left = document.createElement("span"), lb = document.createElement("b"); lb.textContent = n - done; left.append("Left ", lb); C.append(left);
  $("pbar").style.width = (n ? (100 * done) / n : 0) + "%";
  return n - done;
}
function list() {
  const L = $("list"); L.innerHTML = "";
  files.forEach((f, k) => {
    const s = st(f);
    if (filt !== "all" && s !== filt) return;
    const b = document.createElement("button");
    b.className = "c " + tone(s) + (k === i ? " cur" : "");
    b.textContent = k + 1; b.title = f; b.onclick = () => go(k);
    L.appendChild(b);
  });
  const cur = L.querySelector(".cur");
  if (cur) cur.scrollIntoView({ block: "nearest" });
}
function show() {
  const f = files[i];
  $("doneview").hidden = true; $("caseview").hidden = false;
  $("title").textContent = "Case " + (i + 1) + " / " + files.length;
  $("fname").textContent = f.replace(/\.[^.]+$/, "");
  const s = st(f);
  $("state").className = "state " + (s === "p" ? "p" : tone(s));
  $("state").textContent = s === "p" ? "To do" : "Annotated: " + (opts()[+s.slice(1)] || {}).short;
  if (shown !== f) {   // until the case's own image is on screen, it cannot be annotated
    shown = f; ready = false; $("card").classList.add("loading");
    $("img").removeAttribute("src");
    imgSrc(f).then((u) => { if (files[i] === f) $("img").src = u; })
      .catch(() => { if (files[i] === f) save("This image did not load — check the connection, then click Next and Previous", true); });
  }
  resetView();
  document.querySelectorAll("#opts button").forEach((b) => b.classList.toggle("sel", s === "v" + b.dataset.v));
  $("note").value = (lab[f] && lab[f].note) || "";
  $("prev").disabled = i === 0; $("next").disabled = i === files.length - 1;
  if (files[i + 1]) imgSrc(files[i + 1]).then((u) => { if (!set.private) new Image().src = u; }, () => {});
  stats(); list();
}
function finished() {
  list(); $("caseview").hidden = true; $("doneview").hidden = false;
  $("donemsg").innerHTML = me ? "Your annotations are saved. Downloading a copy is optional."
    : "Please <b>download your annotations</b> and send the file back to us.";
}
let shown = null, ready = false;
function go(k) { if (k < 0 || k >= files.length) return; i = k; show(); }
function answer(v) {
  if (!ready || !(v >= 0 && v < opts().length)) return;
  const f = files[i];
  lab[f] = { hallucination: v, note: $("note").value.slice(0, 500), time: new Date().toISOString().slice(0, 19) };
  store([f]);
  if (!stats()) return finished();
  const k = nextTodo(i + 1);
  go(k < 0 ? i : k);
}

// ---------- download / load answers ----------
const HEAD = ["no", "image", "hallucination", "note", "annotated_at"];   // the third header says what the numbers mean, per task
const head = () => [HEAD[0], HEAD[1], "hallucination (" + opts().map((o, v) => v + " = " + o.label).join(", ") + ")", HEAD[3], HEAD[4]];
function rows() {
  return files.map((f, k) => { const r = lab[f] || {}; return [k + 1, f, r.hallucination ?? "", r.note || "", r.time || ""]; });
}
function fname(ext) { return `retify_labels_${active().replace("@", "_")}_${new Date().toISOString().slice(0, 10)}.${ext}`; }
function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const dl = {
  xlsx: () => download(XLSX_MINI.write([head(), ...rows()], [6, 26, 44, 40, 21], "labels"), fname("xlsx")),
  csv: () => download(new Blob(["﻿" + [head(), ...rows()].map((r) => r.map((v) => /[",\n]/.test(v) ? '"' + String(v).replace(/"/g, '""') + '"' : v).join(",")).join("\r\n")],
    { type: "text/csv" }), fname("csv")),
  json: () => download(new Blob([JSON.stringify({ set: active(), data: DATA, exported_at: new Date().toISOString(), labels: lab }, null, 1)],
    { type: "application/json" }), fname("json")),
};
function openDl() {
  const left = stats(), n = files.length;
  $("dlsum").textContent = (n - left) + " of " + n + " cases annotated" + (left ? " (" + left + " still to do; you can download now and again later)." : ". Thank you!") +
    (me ? " This is a copy; your annotations are already saved." : " Please send us the Excel file.");
  $("dlbox").hidden = false;
}

function csvRows(text) {
  const out = []; let row = [], cur = "", q = false;
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (q) { if (c === '"') { if (text[k + 1] === '"') { cur += '"'; k++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[k + 1] === "\n") k++; row.push(cur); out.push(row); row = []; cur = ""; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); out.push(row); }
  return out;
}
function fromRows(r) {             // spreadsheet rows -> labels; columns found by their header
  const h = r[0].map((x) => String(x).toLowerCase().replace(/^﻿/, ""));
  const ci = h.findIndex((x) => x === "image"), hi = h.findIndex((x) => x.startsWith("hallucination"));
  const ni = h.findIndex((x) => x === "note"), ti = h.findIndex((x) => x.startsWith("annotated") || x.startsWith("answered"));   // files from before "annotated" too
  if (ci < 0 || hi < 0) throw new Error('the file has no "image" and "hallucination" columns');
  const out = {};
  for (const row of r.slice(1)) {
    const f = String(row[ci] || "").trim(), v = String(row[hi] ?? "").trim();
    if (!f || !/^\d$/.test(v) || +v >= opts().length) continue;
    out[f] = { hallucination: +v, note: ni >= 0 ? String(row[ni] || "") : "", time: ti >= 0 ? String(row[ti] || "") : "" };
  }
  return out;
}
async function load(file) {
  try {
    let got;
    if (/\.json$/i.test(file.name)) {
      const j = JSON.parse(await file.text());
      if (j.set && j.set !== active()) throw new Error("these annotations are for another image set (" + j.set + ")");
      got = j.labels || {};
    } else if (/\.xlsx$/i.test(file.name)) got = fromRows(await XLSX_MINI.read(await file.arrayBuffer()));
    else got = fromRows(csvRows(await file.text()));
    const known = new Set(files);
    let n = 0, skip = 0;
    const took = [];
    for (const [f, r] of Object.entries(got)) {
      if (!known.has(f) || !(r.hallucination === null || (Number.isInteger(r.hallucination) && r.hallucination >= 0 && r.hallucination < opts().length))) { skip++; continue; }
      if (!lab[f] || lab[f].hallucination == null || (r.time || "") >= (lab[f].time || "")) { lab[f] = r; n++; took.push(f); }
    }
    store(took);
    alert("Loaded " + n + " annotations from " + file.name + (skip ? " (" + skip + " rows were not cases of this set)." : "."));
    const k = nextTodo(0);
    if (k < 0) finished(); else go(k);
  } catch (e) {
    alert("Could not load " + file.name + ": " + e.message);
  }
}

// ---------- the lab's relay: sessions by name, answers sent as they are made, everyone's progress ----------
async function api(method, path, body) {
  const r = await fetch(RELAY + path, {
    method, cache: "no-store",
    headers: { "Content-Type": "application/json", ...(me ? { "X-Retify-Key": me.key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || "HTTP " + r.status); e.status = r.status; throw e; }
  return j;
}
const outboxKey = () => "retify.outbox." + active() + "." + me.id;
function outbox() { try { return JSON.parse(localStorage.getItem(outboxKey()) || "[]"); } catch (e) { return []; } }
function setOutbox(o) { try { localStorage.setItem(outboxKey(), JSON.stringify(o)); } catch (e) { /* the answers are still in memory */ } }
function queue(names) {
  const o = outbox().filter((a) => !names.includes(a.image));
  for (const f of names) {
    const r = lab[f];
    if (r && r.time) o.push({ image: f, hallucination: r.hallucination ?? null, note: r.note || "", time: r.time });
  }
  setOutbox(o);
  flush();
}
let sending = false, wait = 2000, retry;
async function flush() {
  if (sending || !me) return;
  let o = outbox();
  if (!o.length) { save("Saved · " + new Date().toLocaleTimeString()); return; }
  sending = true; clearTimeout(retry);
  save("Saving…");
  try {
    while (o.length) {
      const batch = o.slice(0, 200);
      await api("POST", "/labels", { set: active(), session: me.id, answers: batch });
      const sent = new Map(batch.map((a) => [a.image, a.time]));
      o = outbox().filter((a) => sent.get(a.image) !== a.time);   // answers changed meanwhile stay queued
      setOutbox(o);
    }
    wait = 2000;
    save("Saved · " + new Date().toLocaleTimeString());
    team();
  } catch (e) {
    if (e.status === 403) { sending = false; return enter("Please type your name again."); }
    save("Not saved yet (" + o.length + ") — no connection; keep this page open, it will retry", true);
    retry = setTimeout(flush, wait);
    wait = Math.min(wait * 2, 60000);
  }
  sending = false;
}
addEventListener("online", () => flush());

async function team() {
  if (!me) return;
  try {
    const p = await api("GET", "/progress?set=" + encodeURIComponent(set.id) + "&session=" + me.id);
    const T = $("teamrows"); T.innerHTML = "";
    for (const r of p.reviewers) {
      const d = document.createElement("div");
      d.className = "trow" + (r.you ? " me" : "");
      const pct = p.cases ? (100 * r.answered) / p.cases : 0;
      d.innerHTML = "<b></b><span></span><div class='pbar'><i></i></div>";
      d.querySelector("b").textContent = r.name || "Annotator " + r.annotator;
      d.querySelector("span").textContent = r.answered + " / " + p.cases;
      d.querySelector("i").style.width = pct + "%";
      T.appendChild(d);
    }
    if (!p.reviewers.length) T.textContent = "No annotations yet.";
    $("team").hidden = false;
  } catch (e) { /* progress is a nicety; answers are what matters */ }
}
setInterval(() => { if (me && !document.hidden) team(); }, 15000);

function showWho() {
  $("dl").classList.toggle("primary", !me);
  const w = $("who");
  w.hidden = !me;
  if (!me) return;
  w.textContent = "Reviewer: " + me.name;
  const b = document.createElement("button");
  b.textContent = "Switch"; b.title = "Review under another name";
  b.onclick = () => enter();
  w.appendChild(b);
}
// the answers of this session on the lab's server, merged with this browser's (the later answer wins)
async function sync() {
  restore();
  try {
    const got = (await api("GET", "/labels?set=" + encodeURIComponent(active()) + "&session=" + me.id)).labels;
    const mine = [];
    for (const f of files) {
      const a = lab[f], b = got[f];
      if (b && (!a || (b.time || "") > (a.time || ""))) lab[f] = b;
      else if (a && a.time && (!b || (a.time || "") > (b.time || ""))) mine.push(f);
    }
    localStorage.setItem(key(), JSON.stringify({ set: active(), labels: lab }));
    if (mine.length) queue(mine); else flush();
  } catch (e) {
    if (e.status === 403) return false;
    save("No connection — your annotations are kept on this computer and saved when the connection is back", true);
  }
  const k = nextTodo(0);
  i = k < 0 ? 0 : k;
  show();
  if (k < 0) finished();
  return true;
}
async function join(s) {
  me = s;
  try { localStorage.setItem("retify.session", JSON.stringify(me)); } catch (e) { /* this tab only */ }
  // the private sets come only with a session: when the page opened without one, open it again to show them
  if (!sets.some((x) => x.private) && (await privateSets()).length) return location.reload();
  mode = "annotate"; files = set.cases; reviewList = [];
  showWho();
  showModes();
  $("setname").textContent = set.title;
  if (!(await sync())) return enter("Please type your name again.");
  team();
  welcome();
  // a reviewer named in guidelines.json also gets Disagreement
  try {
    reviewList = (await api("GET", "/review?set=" + encodeURIComponent(set.id) + "&session=" + me.id)).cases || [];
  } catch (e) { reviewList = []; }
  showModes();
}
function showModes() {
  $("modes").hidden = !reviewList.length;
  $("modeann").classList.toggle("on", mode === "annotate");
  $("modedis").classList.toggle("on", mode === "disagreement");
  $("modeann").innerHTML = "Annotating<small>" + set.cases.length + " cases</small>";
  $("modedis").innerHTML = "Disagreement<small>" + reviewList.length + " cases</small>";
}
async function setMode(m) {
  if (m === mode || (m === "disagreement" && !reviewList.length)) return;
  mode = m;
  files = m === "disagreement" ? reviewList : set.cases;
  filt = "all";
  document.querySelectorAll("#filter button").forEach((x) => x.classList.toggle("on", x.dataset.f === "all"));
  $("setname").textContent = set.title + (m === "disagreement" ? " · Disagreement" : "");
  showModes();
  await sync();
}
$("modeann").onclick = () => setMode("annotate");
$("modedis").onclick = () => setMode("disagreement");
let asked;
function ask(why) {
  $("sessbox").hidden = false;
  $("sessres").innerHTML = "";
  if (why) { const p = document.createElement("p"); p.textContent = why; $("sessres").appendChild(p); }
  $("sessname").value = me ? me.name : "";
  $("sessfind").classList.add("primary");
  $("sessname").focus();
  return new Promise((done) => (asked = done));
}
// the first visit in this browser: a short welcome, before anything else
// The welcome, for someone new: once the session is known (the owner's choice), if it has no answers yet
// (a new reviewer, or one who never answered), once per session in this browser. Without a session, when
// this browser has no answers.
function welcome() {
  const k = "retify.welcomed" + (me ? "." + me.id : "");
  let seen = false;
  try { seen = localStorage.getItem(k) === "1"; } catch (e) { /* show it */ }
  if (seen || files.some((f) => st(f) !== "p")) return Promise.resolve();
  $("welcome").hidden = false;
  return new Promise((done) => ($("welcomeok").onclick = () => {
    $("welcome").hidden = true;
    try { localStorage.setItem(k, "1"); } catch (e) { /* once per page then */ }
    done();
  }));
}
// ask for the name, then work in that session; without one, in this browser only (as without a relay)
async function enter(why) {
  const s = await ask(why);
  if (s) return join(s);
  if (!me) { local(); welcome(); }
}
function local() {
  if (set.private) {   // a private set needs a session: go to the first one that does not
    const pub = sets.find((x) => !x.private);
    try { localStorage.removeItem("retify.session"); } catch (e) { /* fine */ }
    if (pub) { params.set("set", pub.id); location.search = params.toString(); }
    else fail("These images are shown only to reviewers who type their name. Please reload the page and type your name.");
    return;
  }
  me = null;
  mode = "annotate"; files = set.cases; reviewList = [];
  showModes();
  showWho();
  $("setname").textContent = set.title;
  restore();
  const k = nextTodo(0);
  i = k < 0 ? 0 : k;
  show();
  if (k < 0) finished();
}
function closeAsk(s) { $("sessbox").hidden = true; if (asked) { asked(s); asked = null; } }
function choice(label, sub, onclick, primary) {
  const b = document.createElement("button");
  b.className = "sess" + (primary ? " primary" : "");
  b.innerHTML = "<span></span><small></small>";
  b.querySelector("span").textContent = label;
  b.querySelector("small").textContent = sub;
  b.onclick = onclick;
  $("sessres").appendChild(b);
}
async function findSession(e) {
  if (e) e.preventDefault();
  const name = $("sessname").value.trim();
  const R = $("sessres"); R.innerHTML = "";
  $("sessfind").classList.add("primary");
  if (!name) return $("sessname").focus();
  const say = (t) => { const p = document.createElement("p"); p.textContent = t; R.appendChild(p); };
  try {
    const { matches } = await api("POST", "/sessions/find", { name });
    if (matches.length) {
      say("We found these sessions for “" + name + "”. Is one of them yours?");
      for (const m of matches) {
        choice(m.name, m.answered + " annotated", async () => { try { closeAsk(await api("POST", "/sessions/enter", { id: m.id })); } catch (x) { say("That did not work. Please try again."); } }, true);
      }
      choice("None of these is me", "start a new session", () => newSession(name));
    } else {
      newSession(name, "No session was found for “" + name + "”. Would you like to start a new session?");
    }
  } catch (x) {
    say("No connection right now. Please try again, or choose Continue Without Saving and download your annotations when you finish.");
  }
}
// a new session needs the full name, so that a reviewer finds it again and is not confused with another
function newSession(typed, why) {
  const R = $("sessres"); R.innerHTML = "";
  $("sessfind").classList.remove("primary");   // one main button at a time: here, Start a new session
  const p = document.createElement("p");
  p.textContent = (why ? why + " " : "") + "Please enter your full name, first and last.";
  const f = document.createElement("form");
  f.innerHTML = "<input class='field' id='fullname' autocomplete='name' placeholder='e.g., Tina Vascullensky' maxlength='80'>" +
    "<div class='row'><button type='submit' class='primary'>Start a new session</button></div>";
  R.append(p, f);
  const input = f.querySelector("input");
  input.value = typed.trim().split(/\s+/).length >= 2 ? typed.trim() : "";
  input.focus();
  f.onsubmit = async (e) => {
    e.preventDefault();
    const full = input.value.trim().replace(/\s+/g, " ");
    if (full.split(/[\s,]+/).filter(Boolean).length < 2) { p.textContent = "Please enter your full name, first and last (e.g., Tina Vascullensky)."; return input.focus(); }
    try { closeAsk(await api("POST", "/sessions", { name: full })); } catch (x) { p.textContent = "That did not work. Please try again."; }
  };
}
$("sessform").onsubmit = findSession;
$("sessfind").onclick = findSession;
$("sesslocal").onclick = () => { $("sessbox").hidden = true; if (asked) { asked(null); asked = null; } };

// ---------- wiring ----------
$("prev").onclick = () => go(i - 1);
$("next").onclick = () => go(i + 1);
$("nextp").onclick = () => { const k = nextTodo(i + 1); if (k >= 0) go(k); };
let nt;
$("note").oninput = () => {
  clearTimeout(nt);
  nt = setTimeout(() => {
    const f = files[i];
    lab[f] = { hallucination: null, ...(lab[f] || {}), note: $("note").value.slice(0, 500), time: new Date().toISOString().slice(0, 19) };
    store([f]);
  }, 500);
};
// the filter: All, To do, and one per option
function filters() {
  const F = $("filter"); F.replaceChildren();
  [["all", "All"], ["p", "To do"], ...opts().map((o, v) => ["v" + v, o.short])].forEach(([f, t]) => {
    const b = document.createElement("button");
    b.dataset.f = f; b.textContent = t; b.classList.toggle("on", f === filt);
    b.onclick = () => { filt = f; F.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); list(); };
    F.append(b);
  });
  F.style.gridTemplateColumns = "repeat(" + Math.min(4, F.children.length) + ",1fr)";
}
$("go").onkeydown = (e) => {
  if (e.key !== "Enter") return;
  const v = $("go").value.trim();
  if (!v) return;
  // a number is a case number when it is in range; otherwise (EyePACS names are numbers too) part of a file name
  const byName = (s) => { const a = files.findIndex((f) => f.toLowerCase().startsWith(s + "_")); return a >= 0 ? a : files.findIndex((f) => f.toLowerCase().includes(s)); };
  const k = /^\d+$/.test(v) && +v >= 1 && +v <= files.length ? +v - 1 : byName(v.toLowerCase());
  if (k >= 0 && k < files.length) { go(k); $("go").value = ""; $("go").blur(); }
  else { $("go").style.borderColor = "var(--no)"; setTimeout(() => ($("go").style.borderColor = ""), 900); }
};
// ---------- the picture: scroll to zoom at the pointer, drag to move; never smaller than it fits ----------
// view.s is the zoom over the fitted picture (1 = it fits the frame); view.x, view.y its top left corner in the frame
let view = { s: 1, x: 0, y: 0 }, fit = { w: 0, h: 0 };
function applyView() {
  const st = $("stage"), W = st.clientWidth, H = st.clientHeight, im = $("img");
  if (!im.naturalWidth || !W || !H) return;
  const k = Math.min(W / im.naturalWidth, H / im.naturalHeight);
  fit = { w: im.naturalWidth * k, h: im.naturalHeight * k };
  im.style.width = fit.w + "px"; im.style.height = fit.h + "px";
  view.s = Math.min(8, Math.max(1, view.s));
  // along each side: centred while the picture is narrower than the frame, else no empty space at its edges
  const place = (v, size, frame) => (size <= frame ? (frame - size) / 2 : Math.min(0, Math.max(frame - size, v)));
  view.x = place(view.x, fit.w * view.s, W);
  view.y = place(view.y, fit.h * view.s, H);
  im.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.s})`;
  $("resetview").disabled = view.s === 1;
  // a task whose buttons sit under the picture's columns: the buttons take the width of the whole picture
  // (each at least 120 px: on a small picture they widen about its middle, still one per column, left to right)
  if ($("caseview").classList.contains("cols") && innerWidth <= 900) {   // narrow screens: the buttons fill the width
    for (const el of [$("opts"), $("note")]) { el.style.width = ""; el.style.marginLeft = ""; }
  } else if ($("caseview").classList.contains("cols")) {
    const box = document.querySelector(".answer").getBoundingClientRect();
    const w = Math.min(box.width, Math.max(fit.w, 120 * opts().length));
    const mid = st.getBoundingClientRect().left - box.left + W / 2;
    const left = Math.min(box.width - w, Math.max(0, mid - w / 2));
    for (const el of [$("opts"), $("note")]) { el.style.width = w + "px"; el.style.marginLeft = left + "px"; }
  }
}
function resetView() { view = { s: 1, x: 0, y: 0 }; applyView(); }
$("stage").addEventListener("wheel", (e) => {
  e.preventDefault();
  const r = $("stage").getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
  const s = Math.min(8, Math.max(1, view.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))));   // ctrlKey: a trackpad pinch
  view.x = px - ((px - view.x) * s) / view.s;
  view.y = py - ((py - view.y) * s) / view.s;
  view.s = s;
  applyView();
}, { passive: false });
let drag = null;
$("stage").onpointerdown = (e) => {
  if (e.button !== 0) return;
  drag = { x: e.clientX - view.x, y: e.clientY - view.y };
  $("stage").setPointerCapture(e.pointerId);
  $("stage").classList.add("drag");
};
$("stage").onpointermove = (e) => { if (drag) { view.x = e.clientX - drag.x; view.y = e.clientY - drag.y; applyView(); } };
$("stage").onpointerup = $("stage").onpointercancel = () => { drag = null; $("stage").classList.remove("drag"); };
$("stage").ondblclick = resetView;
addEventListener("resize", applyView);
$("resetview").onclick = resetView;
const fullSize = () => { $("vimg").src = $("img").src; $("viewer").hidden = false; };
$("fullsize").onclick = fullSize;
$("viewer").onclick = () => ($("viewer").hidden = true);
$("help").onclick = () => {
  if (me) $("helpstore").innerHTML = "Your annotations are saved automatically under your name (<b>" + me.name.replace(/[<&]/g, "") +
    "</b>). To continue on another computer, open this page there and type the same name. Others see only how many cases you have annotated, never your annotations. <b>Download annotations</b> gives you a copy.";
  $("helpbox").hidden = false;
};
$("helpok").onclick = () => ($("helpbox").hidden = true);
$("rules").onclick = $("rulesbtn").onclick = () => $("help").click();

// ---------- bright or dark: bright by default; the eye at the top left switches, and the choice is kept per browser ----------
const ICONS = {
  moon: '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>',
  sun: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
};
const darkNow = () => document.documentElement.dataset.theme === "dark";
function themeButton() {
  // the eye says what it switches to, not what the page is
  const to = darkNow() ? "bright" : "dark";
  $("themecap").textContent = "Switch to " + to;
  $("themebadge").innerHTML = to === "dark" ? ICONS.moon : ICONS.sun;
  $("theme").title = "Switch to " + to;
  $("theme").setAttribute("aria-label", $("theme").title);
}
$("theme").onclick = () => {
  const t = darkNow() ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem("retify.theme", t); } catch (e) { /* this page only */ }
  themeButton();
};
themeButton();

// ---------- the task's words and the guidelines: web/guidelines.json, which the owner edits (on GitHub, say) ----------
// Its texts are plain; **two stars** make words bold.
function rich(el, text) {
  el.replaceChildren();
  String(text).split(/\*\*/).forEach((part, k) => {
    if (!part) return;
    if (k % 2) { const b = document.createElement("b"); b.textContent = part; el.append(b); } else el.append(part);
  });
  return el;
}
function guideItem(cls, label, text) {
  const li = document.createElement("li");
  if (cls) li.className = cls;
  if (label) { const b = document.createElement("b"); b.textContent = label; li.append(b, " "); }
  li.append(rich(document.createElement("span"), text));
  return li;
}
// the task of the current set, from guidelines.json: the words, the answer buttons, the legend, the guidelines
const DEFAULT_OPTIONS = [{ label: "Yes", short: "Yes", key: "y", tone: "yes" }, { label: "No", short: "No", key: "n", tone: "no" }];
function taskOf(id) {
  const t = (G.tasks || {})[id || "hallucination"];
  const ok = t && typeof t === "object";
  const options = ok && Array.isArray(t.options) ? t.options.filter((o) => o && typeof o.label === "string") : [];
  return { ...(ok ? t : {}), options: options.length >= 2 ? options.map((o) => ({ short: o.label, ...o })) : DEFAULT_OPTIONS, found: ok };
}
function kbd(k) { const e = document.createElement("kbd"); e.textContent = String(k).toUpperCase(); return e; }
function applyTask() {
  task = taskOf(set.task);
  const t = task;
  const text = (k) => (typeof t[k] === "string" ? t[k] : "");
  // the answer buttons, left to right
  const O = $("opts"); O.replaceChildren();
  t.options.forEach((o, v) => {
    const b = document.createElement("button");
    b.className = "t-" + (o.tone || "no"); b.dataset.v = v;
    const l = document.createElement("span"); l.textContent = o.label;
    const k = document.createElement("small"); k.textContent = o.key ? "press " + String(o.key).toUpperCase() : "";
    b.append(l, k); b.onclick = () => answer(v);
    O.append(b);
  });
  $("caseview").classList.toggle("cols", t.align === "columns");
  // the counts' legend in the queue, the filter, the keys in How to
  $("lg").replaceChildren(Object.assign(document.createElement("span"), { className: "lg-p", textContent: "To do" }),
    ...t.options.map((o) => Object.assign(document.createElement("span"), { className: "t-" + (o.tone || "no"), textContent: o.short })));
  filters();
  $("keys").replaceChildren(...t.options.flatMap((o, v) => (o.key ? [...(v ? [" · "] : []), kbd(o.key), " " + o.short.toLowerCase()] : [])));
  // the vessel map's colors, on the picture
  const L = $("vlegend"), hint = L.querySelector("small");
  L.replaceChildren(...(Array.isArray(t.legend) ? t.legend : []).filter((x) => x && x.text).map((x) => {
    const sp = document.createElement("span"), i = document.createElement("i");
    i.style.background = x.color || "#888"; sp.append(i, x.text); return sp;
  }), hint);
  if (!t.found) {
    const msg = "The task's words could not be loaded. Please reload the page.";
    $("question").textContent = "The task could not be loaded"; $("task").textContent = msg;
    $("rules").replaceChildren(Object.assign(document.createElement("div"), { textContent: msg }));
    $("guide").replaceChildren(guideItem("", "", msg)); $("welcomerules").textContent = msg;
    return;
  }
  const items = (k) => (Array.isArray(t[k]) ? t[k] : []).filter((x) => x && typeof (x.short || x.full) === "string");
  const fine = items("fine"), bad = items("not_fine");
  const notes = (Array.isArray(t.notes) ? t.notes : []).filter((x) => typeof x === "string");
  $("question").textContent = text("question");
  rich($("task"), text("task"));
  document.querySelectorAll(".intro").forEach((el) => rich(el, text("intro")));
  rich($("panels"), text("panels"));
  const short = (list) => list.map((x) => x.short || x.full);
  // the bar above the photo: the short forms
  const line = (cls, label, list) => {
    const d = document.createElement("div");
    d.className = cls;
    const b = document.createElement("b");
    b.textContent = label;
    d.append(b, " " + short(list).join(" · "));
    return d;
  };
  $("rules").replaceChildren(line("ok", "✓ Fine:", fine), line("bad", "✗ Not fine:", bad));
  // How to: the full forms, then the notes
  $("guide").replaceChildren(...fine.map((x) => guideItem("ok", "Fine:", x.full || x.short)),
    ...bad.map((x) => guideItem("bad", "Not fine:", x.full || x.short)), ...notes.map((n) => guideItem("", "", n)));
  // the welcome: the task's steps, the guidelines in short, then how to answer
  const w = Object.assign(document.createElement("li"), { id: "welcomerules" });
  const say = (label, list) => { const b = document.createElement("b"); b.textContent = label; w.append(b, " " + short(list).join(", ") + ". "); };
  if (fine.length) say("Fine:", fine);
  if (bad.length) say("Not fine:", bad);
  const choose = document.createElement("li");
  choose.append("Choose ", ...t.options.flatMap((o, v) => [...(v ? [v === t.options.length - 1 ? " or " : ", "] : []), Object.assign(document.createElement("b"), { textContent: o.label })]),
    t.align === "columns" ? " under its column of the photo" : " under the photo");
  if (t.options.every((o) => o.key)) choose.append(", or press ", ...t.options.flatMap((o, v) => [...(v ? [" / "] : []), kbd(o.key)]));
  choose.append(".");
  $("steps").replaceChildren(...(Array.isArray(t.steps) ? t.steps : []).filter((x) => typeof x === "string").map((x) => rich(document.createElement("li"), x)), w, choose);
}
// the tabs: one per set, the private ones first
function tabs() {
  const T = $("tabs"); T.replaceChildren();
  for (const x of sets) {
    const b = document.createElement("button");
    b.className = "tab" + (x === set ? " on" : "");
    const t = document.createElement("span"); t.textContent = x.title;
    const n = document.createElement("small"); n.textContent = x.cases.length + " cases";
    b.append(t, n);
    b.onclick = () => { if (x !== set) { params.set("set", x.id); location.search = params.toString(); } };
    T.append(b);
  }
  T.hidden = sets.length < 2;   // one set: no tabs, the links stay
}
async function privateSets() {
  if (!RELAY || !me) return [];
  try { return ((await api("GET", "/sets?session=" + me.id)).sets || []).filter((x) => x.cases && x.cases.length); }
  catch (e) { return []; }
}
$("dl").onclick = $("dl2").onclick = openDl;
$("dlxlsx").onclick = dl.xlsx; $("dlcsv").onclick = dl.csv; $("dljson").onclick = dl.json;
$("dlclose").onclick = () => ($("dlbox").hidden = true);
$("loadbtn").onclick = () => $("loadfile").click();
$("loadfile").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) load(f); };
document.onkeydown = (e) => {
  if (!$("viewer").hidden) { $("viewer").hidden = true; return; }
  if (e.target.tagName === "INPUT" || !$("helpbox").hidden || !$("dlbox").hidden || !$("sessbox").hidden || !$("welcome").hidden || !set) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if ($("caseview").hidden && k !== "arrowleft" && k !== "arrowright") return;
  const v = opts().findIndex((o) => String(o.key || "").toLowerCase() === k);
  if (v >= 0) answer(v);
  else if (k === "arrowleft") go(i - 1);
  else if (k === "arrowright") go(i + 1);
  else if (k === "enter") fullSize();
  else if (k === "0") resetView();
};

function fail(msg) {
  $("caseview").hidden = true; $("errview").hidden = false; $("errmsg").textContent = msg;
  $("setname").textContent = "No images"; ["dl", "loadbtn"].forEach((b) => ($(b).disabled = true));
}
$("img").onerror = () => { if ($("img").getAttribute("src")) save("This image did not load — check the connection, then click Next and Previous", true); };
$("img").addEventListener("load", resetView);
$("img").onload = () => {
  ready = true; $("card").classList.remove("loading");
  if ($("save").classList.contains("err") && /image/.test($("save").textContent)) save(me ? "Saved" : "Saved in this browser");
};

(async () => {
  const [g, m] = await Promise.all([
    fetch("guidelines.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
    DATA === "/" ? Promise.resolve(null) : fetch(DATA + "manifest.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  G = g && typeof g === "object" ? g : {};
  let s = null;
  if (RELAY) { try { s = JSON.parse(localStorage.getItem("retify.session") || "null"); } catch (e) { /* ask */ } }
  if (!(s && s.id && s.key)) s = null;
  me = s;   // for the key on the request below; join() sets it again
  const priv = await privateSets();
  me = null;
  const pub = ((m && m.sets) || []).filter((x) => x && x.cases && x.cases.length);
  sets = [...priv, ...pub];
  for (const x of sets) x.dir = x.private ? "" : (x.dir || "").replace(/\/?$/, "/").replace(/^\/$/, "");
  if (!sets.length) {
    if (DATA === "/" && !s) return fail("This copy of the page has no image folder set (config.js or ?data=).");
    return fail("The image list could not be loaded" + (DATA !== "/" ? " from " + DATA : "") + ". Check the internet connection and reload the page.");
  }
  set = sets.find((x) => x.id === params.get("set")) || sets[0];
  files = set.cases;
  applyTask();
  tabs();
  $("setname").textContent = set.title;
  document.title = "Retify · " + set.title;
  if (!RELAY) { local(); return welcome(); }
  if (s) return join(s);
  local();          // the page works behind the question, in this browser, until a session is chosen
  enter();
})();
