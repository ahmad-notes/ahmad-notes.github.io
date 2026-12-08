"use strict";
/* Notes app. Part 1: saving and syncing. Part 2 (below): the screens.
   Every change is saved on the device first, then sent to Supabase when there is internet. */

if (top !== self) document.documentElement.remove();   // never run inside another site's frame

const cfg = window.NOTES_CONFIG || {};
const sb = cfg.url ? supabase.createClient(cfg.url, cfg.key) : null; // null: not set up, device only
let uid = sb ? null : "local";
let recovering = false;    // true only when Supabase itself says: this page was opened from a "forgot password" email
let onRecovery = () => {}, onSignedOut = () => {};   // the screen code replaces these
if (sb) sb.auth.onAuthStateChange((event) => {       // only set flags here; never call Supabase from inside this
  if (event === "PASSWORD_RECOVERY") { recovering = true; setTimeout(() => onRecovery(), 0); }
  if (event === "SIGNED_OUT" && uid) setTimeout(() => onSignedOut(), 0);
});
const notes = new Map();   // id -> note row
const files = new Map();   // id -> attachment row
const destroyed = new Set();   // deleted for good here, in this session: a fetch must not bring them back
let stuck = new Set();     // notes the cloud refused; they stay on this device and are never removed by a fetch
let syncState = sb ? "wait" : "off"; // wait | ok | offline | error | off
let onChange = () => {};   // the screen code replaces this
let onProblem = () => {};  // (message) something the person should know

const now = () => new Date().toISOString();
const safeName = (s) => (s || "file").replace(/[^\w.\-]+/g, "_").slice(-80);
const CACHE_FILE_MAX = 5 * 1024 * 1024;   // files up to this size are also kept on the device, so they open with no internet

/* ---------- on the device (IndexedDB) ---------- */
let dbp;
function idb() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open("notes-app-" + uid, 1);   // one database per person: accounts never mix
    r.onupgradeneeded = () => {
      for (const s of ["notes", "attachments", "blobs"]) r.result.createObjectStore(s);
      r.result.createObjectStore("queue", { autoIncrement: true });
    };
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => { db.close(); dbp = null; };
      db.onclose = () => { dbp = null; };
      res(db);
    };
    r.onerror = () => { dbp = null; rej(r.error); };
  });
}
async function store(name, mode, fn) {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction(name, mode);
    const req = fn(t.objectStore(name));
    t.oncomplete = () => res(req && "result" in req ? req.result : undefined);
    t.onerror = t.onabort = () => rej(t.error);
  });
}
const lput = (s, key, val) => store(s, "readwrite", (o) => o.put(val, key));
const ldel = (s, key) => store(s, "readwrite", (o) => o.delete(key));
const lget = (s, key) => store(s, "readonly", (o) => o.get(key));
const lall = (s) => store(s, "readonly", (o) => o.getAll());
const enqueue = (job) => store("queue", "readwrite", (o) => o.add(job)).then(flushSoon);
async function pending() {                  // the changes that still wait to be sent, oldest first
  const db = await idb();
  return new Promise((res, rej) => {
    const out = [], c = db.transaction("queue").objectStore("queue").openCursor();
    c.onsuccess = () => { const cur = c.result; if (cur) { out.push([cur.key, cur.value]); cur.continue(); } else res(out); };
    c.onerror = () => rej(c.error);
  });
}

// The same account open in two windows: each tells the other when it changed something on the device.
const bc = "BroadcastChannel" in self ? new BroadcastChannel("notes-app") : null;
const tellTabs = () => { if (bc && uid) bc.postMessage(uid); };
if (bc) bc.onmessage = async (e) => { if (e.data === uid) { await loadLocal(); onChange(); } };

const touched = new Map();                  // id -> when this window last changed it
const touch = (id) => touched.set(id, Date.now());
const saveStuck = () => localStorage.setItem("notes-stuck-" + uid, JSON.stringify([...stuck]));
async function loadLocal() {                // bring memory in line with what is stored on the device
  try { stuck = new Set(JSON.parse(localStorage.getItem("notes-stuck-" + uid) || "[]")); } catch { stuck = new Set(); }
  for (const [name, map] of [["notes", notes], ["attachments", files]]) {
    const began = Date.now();
    const rows = await lall(name), ids = new Set(rows.map((r) => r.id));
    // what this window changed in the last moments is newer than the copy just read: it is never undone here
    const fresh = (id) => (touched.get(id) || 0) > began - 3000;
    for (const id of [...map.keys()]) if (!ids.has(id) && !unsaved.has(id) && !fresh(id)) map.delete(id);
    for (const r of rows) { const old = map.get(r.id); if (!old || (r.updated_at || "") > (old.updated_at || "")) map.set(r.id, r); }
  }
}

/* ---------- changes ---------- */
function newNote(extra = {}) {
  return { id: crypto.randomUUID(), type: "text", title: "", body: "", items: [], folder: "", tags: [],
    color: "", pinned: false, deleted_at: null, created_at: now(), updated_at: now(), ...extra };
}
async function saveNote(n) {
  n.updated_at = new Date(Math.max(Date.now(), n.updated_at ? Date.parse(n.updated_at) + 1 : 0)).toISOString();
  touch(n.id);
  notes.set(n.id, n);
  await lput("notes", n.id, n);
  await enqueue({ kind: "note", id: n.id });
  tellTabs();
}
async function addFile(noteId, blob, name) {
  const id = crypto.randomUUID();
  const row = { id, note_id: noteId, name, mime: blob.type || "", size: blob.size,
    path: `${uid}/${id}/${safeName(name)}`, created_at: now() };
  touch(id);
  await lput("blobs", id, blob);            // waits here until it is uploaded
  await lput("attachments", id, row);
  files.set(id, row);
  await enqueue({ kind: "upload", id, note: noteId });
  tellTabs();
  return row;
}
async function dropFile(row) {              // forget a file on this device
  const shown = urls.get(row.id);
  if (shown) { if (shown.url.startsWith("blob:")) URL.revokeObjectURL(shown.url); urls.delete(row.id); }
  if (stuck.delete(row.id)) saveStuck();
  files.delete(row.id);
  await ldel("attachments", row.id);
  await ldel("blobs", row.id);
  await ldel("blobs", "c:" + row.id);
}
async function removeFile(id) {
  const row = files.get(id);
  if (!row) return;
  destroyed.add(id); touch(id);
  await dropFile(row);
  await enqueue({ kind: "rmfile", id, path: row.path, note: row.note_id });
  tellTabs();
}
async function destroyNote(id) {            // delete forever, with its files
  for (const f of [...files.values()].filter((f) => f.note_id === id)) await removeFile(f.id);
  destroyed.add(id); touch(id);
  if (stuck.delete(id)) saveStuck();
  notes.delete(id);
  await ldel("notes", id);
  await enqueue({ kind: "rmnote", id });
  tellTabs();
}
const urls = new Map();                     // id -> { url, until }
async function fileUrl(row) {
  const hit = urls.get(row.id);
  if (hit && hit.until > Date.now()) return hit.url;
  let blob = (await lget("blobs", row.id)) || (await lget("blobs", "c:" + row.id));
  let url = null, until = Infinity;
  if (!blob && sb && navigator.onLine) {
    if (row.size <= CACHE_FILE_MAX) {       // small file: fetch it once, then keep it on the device
      let got = {};
      try { got = await sb.storage.from("files").download(row.path); } catch (e) { console.warn("file", e); }
      if (got.data) { blob = got.data; await lput("blobs", "c:" + row.id, blob).catch((e) => console.warn("file cache", e)); }
      else if (got.error) console.warn("file", got.error);
    } else {
      const { data } = await sb.storage.from("files").createSignedUrl(row.path, 3600);
      if (data) { url = data.signedUrl; until = Date.now() + 50 * 60 * 1000; }
    }
  }
  if (blob) url = URL.createObjectURL(blob);
  if (url) urls.set(row.id, { url, until });
  return url;
}

/* ---------- sync ---------- */
const ok = (r) => { if (r.error) throw r.error; return r.data; };
const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
let needPull = false;
const JOBS = {                              // each job reads the device's stored copy, the one truth all windows share
  async note(j) {
    const n = await lget("notes", j.id);
    if (!n) return;                         // deleted again before it was sent
    // Newest change wins, but nothing is thrown away: if the cloud copy is newer than this edit and says
    // something else, this edit is kept as a second note instead of overwriting or vanishing.
    const says = (x) => JSON.stringify([x.type, x.title, x.body, (x.items || []).map((i) => [i.text, !!i.done]), x.folder, x.tags, x.color, !!x.pinned, !!x.deleted_at]);
    const cloud = ok(await sb.from("notes").select("updated_at,type,title,body,items,folder,tags,color,pinned,deleted_at").eq("id", n.id).maybeSingle());
    if (cloud && Date.parse(cloud.updated_at) > Date.parse(n.updated_at)) {
      if (says(cloud) !== says(n))
        await saveNote({ ...n, id: crypto.randomUUID(), title: (n.title || "Note") + " (other version)", pinned: false, created_at: now() });
      needPull = true;
      return;
    }
    ok(await sb.from("notes").upsert(n));
    if (stuck.delete(n.id)) saveStuck();
  },
  async upload(j) {
    const row = await lget("attachments", j.id), blob = await lget("blobs", j.id);
    if (!row) return;                       // removed again before it was sent
    if (!(await lget("notes", row.note_id))) return dropFile(row);   // its note is gone
    if (blob) ok(await sb.storage.from("files").upload(row.path, blob, { upsert: true, contentType: row.mime || undefined }));
    ok(await sb.from("attachments").upsert(row));
    await ldel("blobs", j.id);
    if (blob && blob.size <= CACHE_FILE_MAX && (await lget("attachments", j.id))) await lput("blobs", "c:" + j.id, blob);   // keep small files for offline
  },
  async rmfile(j) {
    ok(await sb.storage.from("files").remove([j.path]));
    ok(await sb.from("attachments").delete().eq("id", j.id));
  },
  async rmnote(j) { ok(await sb.from("notes").delete().eq("id", j.id)); },
};
let timer, retryTimer, chain = Promise.resolve(), flushQueued = false, pullQueued = false;
// Sending and fetching never run at the same time, not even in two windows of the same account.
const locked = (fn) => {
  const run = () => navigator.locks ? navigator.locks.request("notes-sync-" + uid, fn) : fn();
  return (chain = chain.then(run, run));
};
function flushSoon() { clearTimeout(timer); timer = setTimeout(flush, 600); }
let retryMs = 8000;                         // after a failed try: wait, and wait longer each time (up to 5 minutes)
function retrySoon() { clearTimeout(retryTimer); retryTimer = setTimeout(sync, retryMs); retryMs = Math.min(retryMs * 2, 300000); }
function flush() {                          // send waiting changes, oldest first
  if (!sb || !uid) return Promise.resolve();
  if (flushQueued) return chain;
  flushQueued = true;
  return locked(async () => {
    flushQueued = false;
    if (!navigator.onLine) { syncState = "offline"; return onChange(); }
    let failed = false;
    needPull = false;
    const sent = new Set(), blocked = new Set();
    try {
      const all = await pending();          // text first, file uploads last: one big file never holds up the notes
      for (const [key, job] of [...all.filter(([, j]) => j.kind !== "upload"), ...all.filter(([, j]) => j.kind === "upload")]) {
        const noteId = job.note || job.id;  // the changes of one note keep their order
        if (blocked.has(noteId) || (stuck.has(noteId) && job.kind === "upload")) continue;   // a refused note keeps its files waiting
        if (job.kind === "note" && sent.has(job.id)) { await ldel("queue", key); continue; }   // newest content already sent in this pass
        try {
          await timeout(JOBS[job.kind](job), job.kind === "upload" ? 15 * 60000 : 45000);
          if (job.kind === "note") sent.add(job.id);
          await ldel("queue", key);
        } catch (e) {
          console.warn("sync", job.kind, e);
          const code = String(e.code || ""), status = Number(e.status || e.statusCode || 0);
          if (job.kind === "upload" && (status === 413 || code === "23503" || code === "42501")) {   // too big for the storage, or its note is gone
            const row = await lget("attachments", job.id);
            if (row) { await dropFile(row); onProblem(`"${row.name}" could not be saved to the cloud, so it was removed.`); }
            await ldel("queue", key);
          } else if (job.kind === "note" && /^(22|23)/.test(code)) {            // the cloud refuses this note as it is
            stuck.add(job.id); saveStuck();
            await ldel("queue", key);
            onProblem("One note could not be saved to the cloud. It stays on this device. Change it to try again.");
          } else {                          // try again later; the other notes are not held up by this one
            failed = true;
            blocked.add(noteId);
            if (!navigator.onLine || /fetch|network|timeout/i.test(e.message || "")) break;
            const tries = (job.tries || 0) + 1;   // the cloud answered, and said no: count it
            if (tries < 25) await lput("queue", key, { ...job, tries });
            else {                          // it will never go through as it is: stop trying, keep the note or file here
              if (job.kind === "note" || job.kind === "upload") {
                stuck.add(job.id); saveStuck();
                onProblem("One " + (job.kind === "note" ? "note" : "file") + " could not be saved to the cloud. It stays on this device.");
              }
              await ldel("queue", key);
            }
          }
        }
      }
    } catch (e) { console.warn("sync", e); failed = true; }
    syncState = failed ? (navigator.onLine ? "error" : "offline") : "ok";
    if (failed) retrySoon(); else retryMs = 8000;
    onChange();
    if (needPull) pull(true);
  });
}
async function fetchAll(table) {            // the cloud hands out a limited number of rows per request
  const rows = [];
  for (;;) {
    const r = await timeout(sb.from(table).select("*", { count: "exact" }).order("id").range(rows.length, rows.length + 999), 45000);
    if (r.error) throw r.error;
    rows.push(...r.data);
    if (!r.data.length || rows.length >= r.count) return rows;
  }
}
// A tiny question to the cloud: how many rows, and when was the newest change? "touched_at" is written by the
// cloud itself on every change, so the answer does not depend on any device's clock.
async function cloudMark() {
  const one = async (table, col) => {
    const r = await timeout(sb.from(table).select(col, { count: "exact" }).order(col, { ascending: false }).limit(1), 45000);
    if (r.error) throw r.error;
    return r.count + "/" + (r.data[0] ? r.data[0][col] : "");
  };
  return (await one("notes", "touched_at")) + "|" + (await one("attachments", "touched_at"));
}
// ponytail: when something changed, every note is fetched again, and each device's clock is trusted
// (newest change wins). Fine for one person; fetch only "changed since" if it ever gets slow.
let lastMark = "", lastFull = 0;            // what the cloud looked like at the last full fetch, and when that was
function pull(force) {
  if (!sb || !uid || !navigator.onLine) return Promise.resolve(false);
  if (pullQueued) return chain.then(() => false);
  pullQueued = true;
  return locked(async () => {
    pullQueued = false;
    const started = now();
    let good = false;
    try {
      const mark = await cloudMark();
      if (force === true || mark !== lastMark || Date.now() - lastFull > 600000) {   // also every 10 minutes, to be safe
        const remoteNotes = await fetchAll("notes"), remoteFiles = await fetchAll("attachments");
        const dirty = new Set((await pending()).map(([, j]) => j.id));   // read after the fetch, not before
        const changed = (await merge("notes", notes, remoteNotes, dirty, started)) + (await merge("attachments", files, remoteFiles, dirty, started));
        lastMark = mark; lastFull = Date.now();
        if (changed) tellTabs();
      }
      syncState = "ok";
      good = true;
    } catch (e) { console.warn("pull", e); syncState = navigator.onLine ? "error" : "offline"; retrySoon(); }
    onChange();
    return good;
  });
}
async function merge(table, map, rows, dirty, started) {
  let changed = 0;
  const seen = new Set();
  for (const r of rows) {
    seen.add(r.id);
    if (dirty.has(r.id) || destroyed.has(r.id)) continue;
    for (const k of ["created_at", "updated_at", "deleted_at"]) if (r[k]) r[k] = new Date(r[k]).toISOString();  // one time format everywhere
    const mine = map.get(r.id);
    if (mine && (!r.updated_at || mine.updated_at >= r.updated_at)) continue;   // file rows never change; a newer local note stays
    delete r.user_id; delete r.touched_at;
    map.set(r.id, r);
    await lput(table, r.id, r);
    changed++;
  }
  // A row that exists only on this device is removed only when it is certainly old news:
  // not waiting to be sent, not refused by the cloud, not a new note being written, not changed since this fetch began.
  for (const [id, mine] of [...map]) {
    if (seen.has(id) || dirty.has(id) || stuck.has(id) || unsaved.has(id) || (mine.updated_at || mine.created_at) > started) continue;
    map.delete(id);
    await ldel(table, id);
    if (table === "attachments") { await ldel("blobs", id); await ldel("blobs", "c:" + id); }
    changed++;
  }
  return changed;
}
let lastSync = 0;
async function sync() {
  lastSync = Date.now();
  await flush();
  if (!(await pull())) return;              // the trash is emptied only right after a good, fresh look at the cloud
  const old = Date.now() - 30 * 86400000, dirty = new Set((await pending()).map(([, j]) => j.id));
  for (const n of [...notes.values()]) {
    if (!n.deleted_at || Date.parse(n.deleted_at) >= old || dirty.has(n.id)) continue;
    const r = await sb.from("notes").select("deleted_at").eq("id", n.id).maybeSingle();   // ask about this one note first
    if (r.error) return;
    if (r.data && (!r.data.deleted_at || Date.parse(r.data.deleted_at) >= old)) continue;   // restored elsewhere: the next fetch brings that here
    await destroyNote(n.id);
  }
}
async function wipeDevice() {               // take this account's notes off this device (they stay in the cloud)
  for (const s of ["notes", "attachments", "blobs", "queue"]) await store(s, "readwrite", (o) => o.clear());
  localStorage.removeItem("notes-lock-" + uid);
  localStorage.removeItem("notes-stuck-" + uid);
  localStorage.removeItem("notes-left");
}

/* ================= Part 2: the screens =================
   Text people typed is only ever placed with textContent or .value, never as HTML. */

const APP_VERSION = "1.4.2";               // keep the same number in sw.js
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const COLORS = ["", "#FFF3BF", "#D9F2E1", "#DCEAFE", "#FFE0EA", "#EAE2FF"];
// icons are drawn once in index.html and reused here by name
const icon = (name) => {
  const NS = "http://www.w3.org/2000/svg", s = document.createElementNS(NS, "svg"), u = document.createElementNS(NS, "use");
  s.setAttribute("class", "i"); s.setAttribute("aria-hidden", "true"); u.setAttribute("href", "#i-" + name);
  s.append(u);
  return s;
};
const setLabel = (btn, name, text) => btn.replaceChildren(icon(name), el("span", { textContent: text }));
const COLOR_NAMES = ["No colour", "Yellow", "Green", "Blue", "Pink", "Purple"];
const MAX_FILE = 50 * 1024 * 1024;
const fmtSize = (b) => b < 1024 ? b + " B" : b < 1048576 ? Math.round(b / 1024) + " KB" : (b / 1048576).toFixed(1) + " MB";
const fmtDate = (iso) => new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const isArabic = (s) => /[؀-ۿ]/.test(s);
// Search ignores capital letters, Arabic marks, the common spellings of alef, yaa and taa marbuta, and Arabic digits.
const norm = (s) => s.toLowerCase().replace(/[ً-ْٰـ]/g, "").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
  .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
const phone = matchMedia("(max-width: 899px)");
let filter = "all";            // all | pinned | trash | folder:<name>
let open = null;               // the note shown in the editor
let userEmail = "";
let started = false;
const unsaved = new Set();     // new notes that are still empty
const drafts = new Set();      // text that arrived from a link or a share: saved only when the person says so
let saveTimer, toastTimer, searchTimer, typing = false;
let listSig = "", chipSig = "", lastQ = "";
const fileTries = new Map();   // note id -> how many times we re-tried its files
let waitingShown = new Set();  // files of the open note that are shown as "waiting to upload"

function toast(msg, action, fn) {           // a short message, with an optional button such as "Undo"
  $("toastMsg").textContent = msg;
  $("say").textContent = msg;               // read aloud by screen readers
  $("toastAct").hidden = !action;
  if (action) { $("toastAct").textContent = action; $("toastAct").onclick = () => { $("toast").hidden = true; fn(); }; }
  $("toast").hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $("toast").hidden = true; }, action ? 7000 : 2600);
}
const filesOf = (id) => [...files.values()].filter((f) => f.note_id === id).sort((a, b) => a.created_at.localeCompare(b.created_at));
const isEmpty = (n) => !n.title.trim() && !n.body.trim() && !n.items.some((i) => i.text.trim()) && !filesOf(n.id).length;
const listText = (n) => n.items.map((i) => (i.done ? "☑ " : "☐ ") + i.text).join("\n");
const setSaved = (t) => { if ($("saved").textContent !== t) $("saved").textContent = t; };

/* ---------- what the Back button closes: a photo or the menu first, then the note ---------- */
const layers = [];
function pushLayer(close) { layers.push(close); history.pushState({ layer: layers.length }, ""); syncInert(); }
function syncInert() {                      // what sits behind an open layer cannot be reached by keyboard or screen reader
  const over = !$("menu").hidden || !$("viewer").hidden;
  $("editor").inert = over;
  $("app").inert = over || (!!open && phone.matches);
}
phone.onchange = syncInert;
let ui = Promise.resolve();                 // opening and closing a note happen one after the other, never mixed
const queueUi = (fn) => (ui = ui.then(fn, fn));

/* ---------- list ---------- */
function renderList() {
  const live = [...notes.values()].filter((n) => !n.deleted_at && !unsaved.has(n.id));
  const folders = [...new Set(live.map((n) => n.folder).filter(Boolean))].sort();
  const chips = [["all", "All"], ["pinned", "Pinned"], ...folders.map((f) => ["folder:" + f, f]), ["trash", "Trash"]];
  if (!chips.some(([k]) => k === filter)) filter = "all";
  const cs = JSON.stringify(chips);
  if (cs !== chipSig) {                     // rebuilt only when the folders change, so a tap is never lost
    chipSig = cs;
    $("chips").replaceChildren(...chips.map(([key, label]) => {
      const b = el("button", { textContent: label, dir: "auto" });
      b.dataset.key = key;
      b.onclick = () => { filter = key; renderList(); };
      return b;
    }));
    $("folders").replaceChildren(...folders.map((f) => el("option", { value: f })));
  }
  for (const b of $("chips").children) b.setAttribute("aria-pressed", String(b.dataset.key === filter));

  const byNote = new Map();                 // note id -> its files, counted once for the whole list
  for (const f of files.values()) (byNote.get(f.note_id) || byNote.set(f.note_id, []).get(f.note_id)).push(f);
  const q = norm($("search").value.trim());
  const shown = [...notes.values()].filter((n) => {
    if (unsaved.has(n.id)) return false;    // a new note that is still empty
    if (filter === "trash" ? !n.deleted_at : n.deleted_at) return false;
    if (filter === "pinned" && !n.pinned) return false;
    if (filter.startsWith("folder:") && n.folder !== filter.slice(7)) return false;
    if (!q) return true;
    const hay = [n.title, n.body, n.folder, ...n.tags, ...n.items.map((i) => i.text), ...(byNote.get(n.id) || []).map((f) => f.name)];
    return norm(hay.join("\n")).includes(q);
  }).sort((a, b) => (b.pinned - a.pinned) || b.updated_at.localeCompare(a.updated_at));

  const sig = shown.map((n) => n.id + n.updated_at + (open && open.id === n.id ? "*" : "") + (byNote.get(n.id) || []).length).join();
  if (sig !== listSig) {                    // the cards are rebuilt only when something they show has changed
    listSig = sig;
    $("list").replaceChildren(...shown.map((n) => {
      const text = n.type === "checklist" ? listText(n) : n.body;
      const nFiles = (byNote.get(n.id) || []).length;
      const card = el("button", { className: "card" },
        el("b", { textContent: n.title || text.split("\n")[0] || "Untitled", dir: "auto" }),
        el("p", { className: "text", textContent: n.title ? text : text.split("\n").slice(1).join("\n"), dir: "auto" }));
      const foot = [];
      if (n.pinned) foot.push(el("span", { className: "pinned" }, icon("pin")));
      if (n.folder) foot.push(el("span", { textContent: n.folder, dir: "auto" }));
      for (const t of n.tags) foot.push(el("span", { textContent: "#" + t, dir: "auto" }));
      if (nFiles) foot.push(el("span", {}, icon("clip"), String(nFiles)));
      if (foot.length) card.append(el("p", { className: "foot" }, ...foot));
      card.dataset.files = nFiles;
      card.dataset.id = n.id;
      if (COLORS.includes(n.color) && n.color) card.style.background = n.color;
      if (open && open.id === n.id) card.setAttribute("aria-current", "true");
      card.onclick = () => openNote(n);
      return card;
    }));
  }
  const inTrash = filter === "trash";
  $("empty").hidden = shown.length > 0 && !inTrash;
  $("empty").textContent = q && !shown.length ? "Nothing found." :
    inTrash ? (shown.length ? "Notes in the trash are deleted for good after 30 days." : "The trash is empty.") :
    filter === "pinned" ? "Nothing is pinned yet. Open a note and tap the pin." : "No notes here yet. Tap + to write one.";
  if (q !== lastQ) { lastQ = q; if (q) $("say").textContent = shown.length + " notes found"; }
  if (!$("menu").hidden) renderStatus();
}
async function afterChange() {              // runs after every send or fetch
  renderList();
  if (!open || unsaved.has(open.id)) return;
  const fresh = notes.get(open.id);
  if (!fresh) {                             // it was deleted for good somewhere else
    if (typing) return;                     // still being written here: the next save keeps it
    for (const close of layers.splice(0).reverse()) close();
    const steps = history.state && history.state.layer ? history.state.layer + 1 : 1;
    open = null; $("editor").hidden = true; document.body.classList.remove("noting"); syncInert();
    history.go(-steps);
    return toast("This note was deleted.");
  }
  if (fresh !== open && !typing) { open = fresh; fillFields(); renderEditor(); return; }   // changed on another device
  for (const id of waitingShown) if (!(await lget("blobs", id))) { renderFiles(); break; }  // an upload finished
}

/* ---------- one note ---------- */
function fillFields() {
  $("title").value = open.title;
  $("body").value = open.body;
  $("folder").value = open.folder;
  $("tags").value = open.tags.join(", ");
}
async function leave(n) {                   // save and let go of the note that is open
  if (!n.deleted_at) await commit();        // a note in the trash is read-only, nothing to save
  const recording = recorder && recNote === n;   // its voice recording is still being written: keep the note
  if (drafts.delete(n.id) && !isEmpty(n)) {      // shared text nobody saved: offer one last chance
    unsaved.delete(n.id); notes.delete(n.id);
    toast("The shared text was not saved.", "Save note", async () => { await saveNote(n); renderList(); });
  } else if (!recording && unsaved.delete(n.id)) notes.delete(n.id);   // an empty new note is thrown away
  if (recording) recorder.stop();
}
const openNote = (n) => queueUi(async () => {
  const hadOpen = !!open;
  if (open && open !== n) await leave(open);   // laptop: another note was open
  open = n; typing = false;
  $("details").hidden = true; $("detailsBtn").setAttribute("aria-expanded", "false");
  fillFields();
  setSaved(unsaved.has(n.id) ? "" : "Edited " + fmtDate(n.updated_at));
  $("editor").hidden = false;
  $("page").scrollTop = 0; $("editor").classList.remove("scrolled");
  document.body.classList.add("noting");
  renderEditor();
  if (!hadOpen) history.pushState({ note: n.id }, "");  // so the phone's Back button closes the note
  syncInert();
  renderList();
  if (unsaved.has(n.id) && !drafts.has(n.id)) $("body").focus();
  else $("editor").focus({ preventScroll: true });
});
function renderEditor(skipFiles) {
  const n = open, inTrash = !!n.deleted_at, list = n.type === "checklist";
  $("body").hidden = list; $("items").hidden = !list; $("addItem").hidden = !list || inTrash;
  setLabel($("toList"), list ? "text" : "list", list ? "Text" : "List");
  $("pin").setAttribute("aria-pressed", String(n.pinned));
  $("trash").hidden = inTrash; $("pin").hidden = inTrash;
  $("trashTools").hidden = !inTrash; $("editTools").hidden = inTrash;
  $("keep").hidden = !drafts.has(n.id);
  for (const id of ["title", "body", "folder", "tags"]) $(id).readOnly = inTrash;
  $("destroy").textContent = "Delete forever";
  $("colors").hidden = inTrash;
  const color = COLORS.includes(n.color) ? n.color : "";
  $("colors").replaceChildren(...COLORS.map((c, i) => {
    const b = el("button");
    b.style.background = c || "#fff";
    b.setAttribute("aria-label", COLOR_NAMES[i]); b.title = COLOR_NAMES[i];
    b.setAttribute("aria-pressed", String(color === c));
    b.onclick = () => {                     // no rebuild: photos and a playing recording stay as they are
      n.color = c;
      for (const s of $("colors").children) s.setAttribute("aria-pressed", String(s === b));
      $("editor").style.background = c;
      commit();
    };
    return b;
  }));
  $("editor").style.background = color;
  $("detailsBtn").classList.toggle("has", !!(n.folder || n.tags.length || color));
  if (list) renderItems();
  renderLinks();
  if (skipFiles !== true) renderFiles();
}
function renderItems(focusAt = -1) {
  const inTrash = !!open.deleted_at;
  $("items").replaceChildren(...open.items.map((it, i) => {
    const box = el("input", { type: "checkbox", checked: it.done, disabled: inTrash });
    const text = el("input", { type: "text", value: it.text, dir: "auto", placeholder: "Item", readOnly: inTrash });
    const li = el("li", { className: it.done ? "done" : "" }, el("label", { className: "chk" }, box), text);
    const name = () => { box.setAttribute("aria-label", "Done: " + (it.text || "item " + (i + 1))); li.dir = isArabic(it.text) ? "rtl" : "ltr"; };
    name();
    text.setAttribute("aria-label", "Item " + (i + 1));
    if (!inTrash) {
      const x = el("button", { className: "icon", textContent: "×", onclick: () => { open.items.splice(i, 1); renderItems(Math.min(i, open.items.length - 1)); commit(); } });
      x.setAttribute("aria-label", "Remove item " + (i + 1));
      li.append(x);
    }
    box.onchange = () => { it.done = box.checked; li.className = it.done ? "done" : ""; commit(); };
    text.oninput = () => { it.text = text.value; name(); scheduleSave(); };
    text.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing) { open.items.splice(i + 1, 0, { text: "", done: false }); renderItems(i + 1); }
      else if (e.key === "Backspace" && !text.value && open.items.length > 1) { e.preventDefault(); open.items.splice(i, 1); renderItems(Math.max(0, i - 1)); commit(); }
    };
    return li;
  }));
  if (focusAt >= 0) $("items").children[focusAt]?.querySelector('input[type="text"]').focus();
}
function renderLinks() {                    // web addresses inside the note become buttons you can tap
  const text = [$("title").value, $("body").value, ...open.items.map((i) => i.text)].join("\n");
  const found = [...new Set(text.match(/https?:\/\/[^\s<>"']+/g) || [])].slice(0, 10);
  if (found.join("\n") === $("links").dataset.shown) return;
  $("links").dataset.shown = found.join("\n");
  $("links").replaceChildren(...found.map((u) => {
    let label;
    try { const x = new URL(u); label = x.hostname + (x.pathname.length > 1 ? x.pathname : ""); } catch { return null; }
    return el("a", { href: u, target: "_blank", rel: "noopener noreferrer", dir: "ltr" }, icon("link"), el("span", { textContent: label.length > 40 ? label.slice(0, 40) + "…" : label }));
  }).filter(Boolean));
}
async function renderFiles() {
  const n = open, inTrash = !!n.deleted_at, waitingNow = new Set();
  let missing = false;
  const tiles = await Promise.all(filesOf(n.id).map(async (f) => {
    const url = await fileUrl(f).catch(() => null);
    const waiting = !!sb && !!(await lget("blobs", f.id));
    if (!url) missing = true;
    if (waiting) waitingNow.add(f.id);
    const tile = el("div", { className: "file" });
    if (url && f.mime.startsWith("image/")) {
      const img = el("img", { src: url, alt: f.name, tabIndex: 0, decoding: "async" });
      img.setAttribute("role", "button");
      img.setAttribute("aria-label", "Open photo: " + f.name);
      img.onclick = () => showPhoto(url, f.name);
      img.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showPhoto(url, f.name); } };
      tile.append(img);
    }
    else if (url && f.mime.startsWith("audio/")) { tile.classList.add("wide"); tile.append(el("audio", { src: url, controls: true })); }
    else tile.append(el("div", { className: "ico" }, icon("file")));
    if (url) tile.append(el("a", { href: url, target: "_blank", rel: "noopener", download: f.name, textContent: `${f.name} (${fmtSize(f.size)})`, dir: "auto" }));
    else tile.append(el("span", { textContent: `${f.name} (needs internet)`, dir: "auto" }));
    if (waiting) tile.append(el("small", {}, icon("clock"), "Waiting to upload"));
    if (!inTrash) {                         // two taps to remove a file, so a slip of the thumb does not delete it
      const x = el("button", { className: "x", textContent: "×" });
      x.setAttribute("aria-label", "Remove " + f.name);
      x.onclick = async () => {
        if (x.classList.contains("armed")) { await removeFile(f.id); renderFiles(); return toast("File removed."); }
        x.classList.add("armed"); x.textContent = "Remove?";
        setTimeout(() => { x.classList.remove("armed"); x.textContent = "×"; }, 3000);
      };
      tile.append(x);
    }
    return tile;
  }));
  if (open !== n) return;
  $("files").replaceChildren(...tiles);
  waitingShown = waitingNow;
  // a file that could not be fetched (weak internet) is tried again a few times
  const tries = missing && navigator.onLine ? (fileTries.get(n.id) || 0) + 1 : 0;
  fileTries.set(n.id, tries);
  if (tries && tries <= 5) setTimeout(() => { if (open === n) renderFiles(); }, 3000);
}
let photoOpener = null;
function showPhoto(url, name) {
  photoOpener = document.activeElement;
  $("viewerImg").src = url; $("viewerImg").alt = name; $("viewer").hidden = false;
  pushLayer(() => {
    $("viewer").hidden = true; $("viewerImg").removeAttribute("src");
    (photoOpener && photoOpener.isConnected ? photoOpener : $("files").querySelector("img"))?.focus();
  });
  $("viewerClose").focus();
}

function readFields() {
  open.title = $("title").value;
  open.body = $("body").value;
  open.folder = $("folder").value.trim();
  open.tags = [...new Set($("tags").value.split(/[,،#]/).map((t) => t.trim()).filter(Boolean))];
}
function scheduleSave() {
  typing = true;
  setSaved("Saving…");
  clearTimeout(saveTimer); saveTimer = setTimeout(commit, 500);
}
async function commit() {                   // save the open note now
  clearTimeout(saveTimer);
  typing = false;
  const n = open;
  if (!n || n.deleted_at) return;           // a note in the trash is read-only
  readFields();
  renderLinks();
  if (drafts.has(n.id)) return setSaved("Not saved yet");
  if (unsaved.has(n.id) && isEmpty(n)) return setSaved("");
  unsaved.delete(n.id);
  try {
    await saveNote(n);
    if (open === n) setSaved("Saved");
  } catch (e) {
    console.warn("save", e);
    if (open === n) setSaved("Not saved");
    toast("Could not save on this device. Free some space, then change the note again.");
  }
}
const closeEditor = () => queueUi(async () => {
  if (!open) return;
  const n = open;
  await leave(n);
  open = null; typing = false; waitingShown = new Set();
  $("editor").hidden = true;
  document.body.classList.remove("noting");
  syncInert();
  renderList();
  $("list").querySelector('[data-id="' + n.id + '"]')?.focus({ preventScroll: true });
});
async function attach(list) {
  const n = open;
  if (!n || n.deleted_at || !list.length) return;
  let added = 0;
  for (const f of list) {
    if (f.size > MAX_FILE) { toast(`"${f.name}" is too big. The limit is 50 MB.`); continue; }
    try {
      drafts.delete(n.id);
      if (unsaved.delete(n.id) || !notes.has(n.id)) await saveNote(n);   // the note must exist before its file
      await addFile(n.id, f, f.name || "file");
      added++;
    } catch (e) { console.warn("attach", e); toast(`Could not add "${f.name}". This device may be out of space.`); }
  }
  if (open !== n) return renderList();
  $("keep").hidden = true;
  await renderFiles();
  if (added) { toast(added > 1 ? added + " files added." : "Added."); $("files").scrollIntoView({ block: "nearest" }); }
}
let recorder = null, recNote = null;
async function toggleRecord() {
  if (recorder) return recorder.stop();
  if (!navigator.mediaDevices || !window.MediaRecorder) return toast("This browser cannot record sound.");
  let stream;
  trip();                                   // the phone may show its own "allow microphone" screen
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { return toast("The microphone is not allowed. Turn it on in the app's settings."); }
  finally { tripOver(); }
  const parts = [], note = open;
  if (!note) return stream.getTracks().forEach((t) => t.stop());
  recorder = new MediaRecorder(stream); recNote = note;
  recorder.ondataavailable = (e) => parts.push(e.data);
  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    const type = recorder.mimeType || "audio/webm";
    recorder = null; recNote = null;
    $("record").classList.remove("on"); setLabel($("record"), "mic", "Record");
    const blob = new Blob(parts, { type });
    if (!blob.size) {
      if (open !== note && unsaved.delete(note.id)) notes.delete(note.id);
      return toast("Nothing was recorded.");
    }
    const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
    const stamp = new Date().toLocaleString("en-GB").replace(/[/:]/g, "-").replace(", ", " ");
    try {                                   // the note is always stored before its recording, even if it was closed meanwhile
      drafts.delete(note.id);
      if (unsaved.delete(note.id) || !notes.has(note.id) || !(await lget("notes", note.id))) await saveNote(note);
      await addFile(note.id, blob, `Voice ${stamp}.${ext}`);
    } catch (e) { console.warn("record", e); toast("Could not save the recording on this device."); }
    if (open === note) { $("keep").hidden = true; renderFiles(); } else renderList();
  };
  recorder.start();
  $("record").classList.add("on"); setLabel($("record"), "stop", "Stop");
}
async function shareNote() {                // phone: the share sheet; laptop: copy the text
  readFields();
  const text = [open.title, open.type === "checklist" ? listText(open) : open.body].filter((t) => t.trim()).join("\n\n");
  if (!text) return toast("This note is empty.");
  trip();
  try {
    if (navigator.share) await navigator.share({ title: open.title || "Note", text });
    else { await navigator.clipboard.writeText(text); toast("Copied."); }
  } catch (e) { if (e.name !== "AbortError") toast("Could not share this note."); }
  finally { tripOver(); }
}

/* ---------- fingerprint lock (for this device) ----------
   The phone or laptop checks the finger itself; the app only learns "yes, this is the owner".
   It keeps other people out of the app on an unlocked phone. It is a cover, not a safe:
   the account password stays the real key, and the phone's own screen lock protects what is stored on it. */
const AWAY_MS = 15000;                      // away from the app this long -> ask for the finger again
const TRIP_MS = 5 * 60000;                  // ...unless the app itself opened the camera, a file picker or the share sheet
const IDLE_MS = 5 * 60000;                  // open but untouched this long -> lock
const lockKey = () => "notes-lock-" + uid;
const lockOn = () => !!localStorage.getItem(lockKey());
const isLocked = () => document.body.classList.contains("locked");
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
let canLock = false, hiddenAt = 0, awayUntil = 0, lastActive = Date.now();
const trip = () => { awayUntil = Date.now() + TRIP_MS; };
const tripOver = () => setTimeout(() => { awayUntil = 0; }, 1500);   // a moment later, so coming back from the camera does not lock
const canFingerprint = async () => !!(window.PublicKeyCredential && navigator.credentials &&
  await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false));

async function lockTurnOn() {
  try {
    const cred = await navigator.credentials.create({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: "Notes" },
      user: { id: new TextEncoder().encode(uid), name: userEmail || "me", displayName: "Notes" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
      timeout: 60000 } });
    localStorage.setItem(lockKey(), b64(cred.rawId));
    $("lockAsk").hidden = true;
    toast("Fingerprint lock is on.");
  } catch (e) { toast(e.name === "NotAllowedError" ? "Cancelled. The lock is still off." : "This device could not set up the lock."); }
  renderStatus();
}
const askFinger = () => navigator.credentials.get({ publicKey: {
  challenge: crypto.getRandomValues(new Uint8Array(32)),
  allowCredentials: [{ type: "public-key", id: unb64(localStorage.getItem(lockKey())), transports: ["internal"] }],
  userVerification: "required", timeout: 60000 } });
async function fingerOk() {                 // before the lock is switched off, a backup is made, or the account logs out
  if (!lockOn()) return true;
  try { await askFinger(); return true; } catch { toast("Your fingerprint is needed for this."); return false; }
}
function lockNow() {
  if (!lockOn() || isLocked()) return;
  document.body.classList.add("locked");
  $("lock").hidden = false; $("lockMsg").textContent = "";
  $("lockPassForm").hidden = true; $("lockUsePass").hidden = !sb;
  $("unlock").focus();
}
function unlocked() {
  document.body.classList.remove("locked");
  $("lock").hidden = true; $("lockPassword").value = "";
  hiddenAt = 0; lastActive = Date.now();
}
async function unlock(quiet) {
  try { await askFinger(); unlocked(); }
  catch { if (quiet !== true) $("lockMsg").textContent = "That did not work. Try again, or use your password."; }
}

/* ---------- menu ---------- */
async function renderStatus() {
  const waiting = (await pending()).length;
  const words = {
    off: "Storage is not set up yet. Notes stay on this device only.",
    wait: "Checking…", ok: "All notes are saved.",
    offline: "No internet. Changes are kept on this device and sent later.",
    error: "Could not save to the cloud. It will try again.",
  }[syncState];
  const count = [...notes.values()].filter((n) => !n.deleted_at && !unsaved.has(n.id)).length;
  $("status").textContent = `${words} ${count} notes.` + (waiting && syncState !== "off" ? ` ${waiting} changes waiting.` : "") +
    (stuck.size ? ` ${stuck.size} could not be saved to the cloud.` : "");
  $("version").textContent = "Version " + APP_VERSION + (userEmail ? " · " + userEmail : "");
  $("lockToggle").hidden = !canLock && !lockOn();
  setLabel($("lockToggle"), "lock", lockOn() ? "Turn off fingerprint lock" : "Turn on fingerprint lock");
  $("logout").hidden = !sb; $("syncNow").hidden = !sb;
  setLabel($("logout"), "logout", "Log out");
}
function backup() {
  const data = { exported_at: now(), notes: [...notes.values()].filter((n) => !unsaved.has(n.id)), attachments: [...files.values()] };
  const a = el("a", { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" })),
    download: `notes-backup-${now().slice(0, 10)}.json` });
  a.click();
  toast("Backup downloaded. Files are not inside it, only their names.");
}
let forceWipe = false;                      // the person chose to log out and delete what was never sent
async function logout() {
  if (open) await commit();
  await flush();                            // try to send what is still waiting
  const unsent = (await pending()).length || stuck.size;
  if (unsent) {                             // never wiped silently; deleting them is a clear, two-step choice
    return toast("Some notes are not saved to the cloud yet. Go online and wait, or download a backup.", "Log out anyway", () =>
      toast("This deletes the unsent notes from this device.", "Delete and log out", async () => {
        forceWipe = true;
        const first = await sb.auth.signOut();
        if (first.error) await sb.auth.signOut({ scope: "local" });   // no internet: at least sign this device out
      }));
  }
  const { error } = await sb.auth.signOut();   // when it works, the "signed out" handler clears this device and reloads
  if (error) toast("Could not log out. Check the internet, then try again.");
}

/* ---------- start ---------- */
function show(id) { for (const v of ["login", "app"]) $(v).hidden = v !== id; }
function showLogin() {
  show("login");
  $("loginForm").hidden = false; $("newPassForm").hidden = true;
  $("leftover").hidden = !localStorage.getItem("notes-left");
  // "Create my account" is offered only while the storage still lets new people in
  fetch(cfg.url + "/auth/v1/settings", { headers: { apikey: cfg.key } }).then((r) => r.json())
    .then((d) => { $("signup").hidden = !!d.disable_signup; }).catch(() => {});
}
async function showNewPass() {              // only after Supabase confirmed a real "forgot password" link
  const { data } = await sb.auth.getSession();
  if (!data.session) return showLogin();
  uid = data.session.user.id; userEmail = data.session.user.email || "";
  document.body.classList.remove("in");
  show("login");
  $("loginForm").hidden = true; $("newPassForm").hidden = false;
  if (lockOn()) { lockNow(); unlock(true); } else $("newPassword").focus();
}
async function enter(user) {
  uid = user.id; userEmail = user.email || "";
  if (localStorage.getItem("notes-left") === uid) localStorage.removeItem("notes-left");   // the owner is back: they get sent now
  await loadLocal();                       // only this person's notes
  document.body.classList.add("in");
  show("app");
  renderList();
  if (lockOn()) { lockNow(); unlock(true); }
  canLock = await canFingerprint();
  $("lockAsk").hidden = !canLock || lockOn() || !!localStorage.getItem("notes-lock-ask-" + uid);
  const p = new URLSearchParams(location.search);     // text shared to the app from another app
  const shared = [p.get("text"), p.get("url")].filter(Boolean).join("\n");
  if (shared || p.get("title")) {
    history.replaceState(null, "", location.pathname);
    const n = newNote({ title: (p.get("title") || "").slice(0, 300), body: shared.slice(0, 20000) });
    notes.set(n.id, n); unsaved.add(n.id); drafts.add(n.id);   // shown, not saved
    openNote(n);
  }
  sync();
}
const loginError = (e) => /invalid/i.test(e.message) ? "Wrong email or password." :
  /signups? not allowed|signup.*disabled/i.test(e.message) ? "This app is private. Only its owner can log in." :
  /rate limit|too many/i.test(e.message) ? "Too many tries. Wait a minute, then try again." :
  /confirm/i.test(e.message) ? "Open the email we sent you and confirm, then log in." :
  /should be different/i.test(e.message) ? "Choose a password you have not used before." :
  /reauth|recent/i.test(e.message) ? "For safety, log in again first, then change the password." :
  /fetch|network/i.test(e.message) ? "No internet. Try again when you are online." : e.message;

async function start() {
  onChange = afterChange;
  onProblem = (m) => toast(m, "OK", () => {});
  onSignedOut = async () => {               // signed out here or elsewhere: clear this device if nothing is waiting, then show the login
    // Signed out here or from somewhere else. Notes that were sent are cleared from this device.
    // Notes that were never sent are the only copy, so they stay (behind the login) until the owner logs in
    // again or chooses "Remove them from this device" on the login screen.
    try {
      if (forceWipe || (!(await pending()).length && !stuck.size)) await wipeDevice();
      else localStorage.setItem("notes-left", uid);
    } catch (e) { console.warn(e); }
    location.reload();
  };
  onRecovery = () => { if (started) showNewPass(); };

  $("search").oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderList, 150); };
  $("new").onclick = () => {                // a new note always lands where it can be seen afterwards
    if (filter === "trash") filter = "all";
    $("search").value = "";
    const n = newNote({ folder: filter.startsWith("folder:") ? filter.slice(7) : "", pinned: filter === "pinned" });
    notes.set(n.id, n); unsaved.add(n.id);
    openNote(n);
  };
  $("back").onclick = () => history.back();
  addEventListener("popstate", () => { if (layers.length) { layers.pop()(); syncInert(); } else closeEditor(); });
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.isComposing || isLocked() || e.target.id === "search") return;
    if (layers.length || open) history.back();
  });
  for (const id of ["title", "body", "folder", "tags"]) $(id).oninput = scheduleSave;
  $("pin").onclick = () => { open.pinned = !open.pinned; $("pin").setAttribute("aria-pressed", String(open.pinned)); commit(); };
  $("share").onclick = shareNote;
  $("trash").onclick = async () => {
    const n = open;
    if (drafts.has(n.id) || unsaved.has(n.id) && (readFields(), isEmpty(n))) return history.back();
    readFields(); n.deleted_at = now(); unsaved.delete(n.id);
    await saveNote(n); history.back();
    toast("Moved to trash.", "Undo", async () => { const cur = notes.get(n.id) || n; cur.deleted_at = null; await saveNote(cur); renderList(); });
  };
  $("restore").onclick = async () => { open.deleted_at = null; await saveNote(open); history.back(); toast("Note restored."); };
  $("destroy").onclick = async () => {                  // two taps, so one slip does not delete
    if ($("destroy").textContent !== "Tap again to delete") {
      $("destroy").textContent = "Tap again to delete";
      return setTimeout(() => { $("destroy").textContent = "Delete forever"; }, 4000);
    }
    const id = open.id; open = null; $("editor").hidden = true; document.body.classList.remove("noting");
    await destroyNote(id); history.back(); syncInert(); renderList(); toast("Deleted forever.");
  };
  $("toList").onclick = () => {             // ticked lines keep their tick when a list becomes text and back
    readFields();
    if (open.type === "text") {
      open.items = open.body.split("\n").filter((l) => l.trim()).map((l) => ({ text: l.replace(/^[☑☐]\s?/, ""), done: l.startsWith("☑") }));
      if (!open.items.length) open.items.push({ text: "", done: false });
      open.body = ""; open.type = "checklist";
    } else { open.body = open.items.map((i) => (i.done ? "☑ " : "") + i.text).join("\n"); open.items = []; open.type = "text"; }
    $("body").value = open.body; renderEditor(true); commit();
  };
  $("addItem").onclick = () => { open.items.push({ text: "", done: false }); renderItems(open.items.length - 1); };
  $("attach").onclick = () => { trip(); $("pickFile").click(); };
  $("photo").onclick = () => { trip(); $("pickPhoto").click(); };
  for (const id of ["pickFile", "pickPhoto"]) {
    $(id).onchange = (e) => { tripOver(); attach([...e.target.files]); e.target.value = ""; };
    $(id).addEventListener("cancel", tripOver);
  }
  $("record").onclick = toggleRecord;
  // laptop: paste a picture, or drop files onto the note
  $("editor").addEventListener("paste", (e) => { const f = [...(e.clipboardData?.files || [])]; if (f.length) { e.preventDefault(); attach(f); } });
  $("editor").addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); });
  $("editor").addEventListener("drop", (e) => { const f = [...(e.dataTransfer?.files || [])]; if (f.length) { e.preventDefault(); attach(f); } });
  // Any real action by the person inside the note turns a draft into a normal note.
  const userEdit = () => { if (open && drafts.delete(open.id)) $("keep").hidden = true; };
  $("editor").addEventListener("input", userEdit, true);
  $("editor").addEventListener("click", (e) => { if (e.target.closest("#editTools, #colors, #pin, #keep, #addItem, #items")) userEdit(); }, true);
  $("keep").onclick = async () => { await commit(); toast("Saved."); };
  $("viewer").onclick = () => history.back();
  $("page").addEventListener("scroll", () => $("editor").classList.toggle("scrolled", $("page").scrollTop > 4), { passive: true });
  // phone keyboard: a small box (folder, tags, a list item) is kept in view; the big text box is left to the browser,
  // which keeps the typing line in view without pushing the title away
  $("page").addEventListener("focusin", (e) => { if (e.target.matches("input")) setTimeout(() => e.target.scrollIntoView({ block: "nearest" }), 300); });
  $("detailsBtn").onclick = () => {
    const show = $("details").hidden;
    $("details").hidden = !show;
    $("detailsBtn").setAttribute("aria-expanded", String(show));
    if (show) setTimeout(() => $("details").scrollIntoView({ block: "nearest", behavior: "smooth" }), 50);
  };

  $("menuBtn").onclick = () => {
    $("menu").hidden = false; $("status").textContent = "Checking…"; renderStatus();
    pushLayer(() => { $("menu").hidden = true; $("menuBtn").focus(); });
    $("closeMenu").focus();
  };
  $("closeMenu").onclick = () => history.back();
  $("menu").onclick = (e) => { if (e.target === $("menu")) history.back(); };
  $("backup").onclick = async () => { if (await fingerOk()) backup(); };
  $("logout").onclick = async () => {       // two taps: it sits close to "Close"
    if ($("logout").textContent !== "Tap again to log out") {
      setLabel($("logout"), "logout", "Tap again to log out");
      return setTimeout(() => setLabel($("logout"), "logout", "Log out"), 4000);
    }
    if (await fingerOk()) logout();
  };
  $("syncNow").onclick = async () => { $("status").textContent = "Checking…"; await flush(); await pull(true); renderStatus(); };
  $("lockToggle").onclick = async () => {
    if (!lockOn()) return lockTurnOn();
    if (!(await fingerOk())) return;
    localStorage.removeItem(lockKey()); toast("Fingerprint lock is off."); renderStatus();
  };
  $("lockYes").onclick = lockTurnOn;
  $("lockNo").onclick = () => { localStorage.setItem("notes-lock-ask-" + uid, "no"); $("lockAsk").hidden = true; };
  $("unlock").onclick = unlock;
  $("lockUsePass").onclick = () => { $("lockPassForm").hidden = false; $("lockPassword").focus(); };
  $("lockPassForm").onsubmit = async (e) => {
    e.preventDefault();
    $("lockMsg").textContent = "One moment…";
    const { error } = await sb.auth.signInWithPassword({ email: userEmail, password: $("lockPassword").value });
    if (error) $("lockMsg").textContent = loginError(error); else unlocked();
  };
  let installEvent = null;                  // Chrome offers "install" through this event
  const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  $("install").hidden = installed;          // always offered until the app is installed
  addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; });
  addEventListener("appinstalled", () => { installEvent = null; $("install").hidden = true; });
  $("install").onclick = () => {
    if (installEvent) return installEvent.prompt();
    history.back();                         // close the menu, then say how
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    setTimeout(() => toast(ios ? "In Safari: tap the Share button, then “Add to Home Screen”."
      : "Tap the browser's ⋮ menu at the top, then “Add to Home screen” or “Install app”.", "OK", () => {}), 300);
  };

  $("loginForm").onsubmit = async (e) => {
    e.preventDefault();
    $("loginMsg").textContent = "One moment…";
    const { data, error } = await sb.auth.signInWithPassword({ email: $("email").value.trim(), password: $("password").value });
    if (error) $("loginMsg").textContent = loginError(error); else { $("password").value = ""; $("loginMsg").textContent = ""; enter(data.user); }
  };
  $("signup").onclick = async () => {
    if (!$("loginForm").reportValidity()) return;
    $("loginMsg").textContent = "One moment…";
    const { data, error } = await sb.auth.signUp({ email: $("email").value.trim(), password: $("password").value });
    if (error) $("loginMsg").textContent = loginError(error);
    else if (data.session) { $("password").value = ""; $("loginMsg").textContent = ""; enter(data.user); }
    else $("loginMsg").textContent = "Open the email we sent you and confirm, then log in.";
  };
  $("leftoverRemove").onclick = () => {     // two taps: this deletes the only copy of notes that were never sent
    if ($("leftoverRemove").textContent !== "Tap again to remove") {
      $("leftoverRemove").textContent = "Tap again to remove";
      return setTimeout(() => { $("leftoverRemove").textContent = "Remove them from this device"; }, 4000);
    }
    const left = localStorage.getItem("notes-left");
    indexedDB.deleteDatabase("notes-app-" + left);
    for (const k of ["notes-lock-", "notes-stuck-", "notes-lock-ask-"]) localStorage.removeItem(k + left);
    localStorage.removeItem("notes-left");
    $("leftover").hidden = true;
    $("loginMsg").textContent = "Removed from this device.";
  };
  $("forgot").onclick = async () => {
    const email = $("email").value.trim();
    if (!email) { $("loginMsg").textContent = "Type your email first."; return $("email").focus(); }
    $("loginMsg").textContent = "One moment…";
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
    $("loginMsg").textContent = error ? loginError(error) : "If this email has an account, a link is on its way. Open it on this device.";
  };
  $("newPassForm").onsubmit = async (e) => {            // after the link from the "forgot password" email
    e.preventDefault();
    $("newPassMsg").textContent = "One moment…";
    const { data, error } = await sb.auth.updateUser({ password: $("newPassword").value });
    if (error) { $("newPassMsg").textContent = loginError(error); return; }
    $("newPassword").value = ""; $("newPassMsg").textContent = ""; recovering = false;
    enter(data.user);
  };

  addEventListener("online", sync);
  addEventListener("offline", () => { syncState = "offline"; onChange(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = hiddenAt || Date.now();
      if (lockOn()) document.body.classList.add("covered");   // nothing to read in the phone's app switcher
      if (open && !open.deleted_at) commit();
      return;
    }
    document.body.classList.remove("covered");
    if (lockOn() && !isLocked() && hiddenAt && Date.now() > Math.max(hiddenAt + AWAY_MS, awayUntil)) { lockNow(); unlock(true); }
    awayUntil = 0;
    if (!isLocked()) hiddenAt = 0;
    lastActive = Date.now();
    sync();
  });
  for (const ev of ["pointerdown", "keydown", "input", "scroll"]) addEventListener(ev, () => { lastActive = Date.now(); }, { capture: true, passive: true });
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    if (lockOn() && !isLocked() && !recorder && Date.now() - lastActive > IDLE_MS) return lockNow();
    if (Date.now() - lastSync > 60000) sync();
  }, 15000);
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    const hadOne = !!navigator.serviceWorker.controller;   // false on the very first visit
    navigator.serviceWorker.register("sw.js").then((reg) => {
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
    }).catch(() => {});
    navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadOne) toast("The app was updated.", "Reload", () => location.reload()); });
  }

  if (!sb) { started = true; return enter({ id: "local", email: "" }); }
  const { data } = await sb.auth.getSession();
  started = true;
  if (!data.session) return showLogin();
  if (recovering) return showNewPass();
  enter(data.session.user);
}
start();
