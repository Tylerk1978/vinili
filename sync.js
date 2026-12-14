// Sincronizzazione tra dispositivi tramite un repository GitHub privato.
// Usato da "Vinileria" e "La mia libreria". Le foto non vengono MAI cancellate:
// la sincronizzazione aggiunge o aggiorna, non toglie.
(() => {
"use strict";
const SYNC_VERSION = "1.0";
const APPS = {
  vinili:   { name: "Vinileria",        prefix: "vinili.",   idb: "vinili",   meta: "vinili.meta.v1" },
  libreria: { name: "La mia libreria",  prefix: "libreria.", idb: "libreria", meta: "libreria.meta.v1" }
};
// Impostazioni che restano di ogni singolo dispositivo (dimensione testo, promemoria backup…).
const LOCAL_META = ["lastBackupAt", "snoozeUntil", "textScale", "viewMode", "firstSeenAt", "lastChangeAt"];

const APP = (document.currentScript && document.currentScript.dataset.app) || "";
const A = APPS[APP];
if (!A) return;
const CFG_KEY = "sync.cfg", ST_KEY = "sync." + APP + ".state";
const DATA = APP + "/dati.json";
const PACK_MAX = 4 * 1024 * 1024;

const lsGet = Storage.prototype.getItem, lsSet = Storage.prototype.setItem, lsDel = Storage.prototype.removeItem;
const rd = k => { try { return JSON.parse(lsGet.call(localStorage, k)); } catch(e){ return null; } };
const wr = (k, v) => { try { lsSet.call(localStorage, k, JSON.stringify(v)); } catch(e){} };
const cfg = () => rd(CFG_KEY) || {};
let st = Object.assign(freshState(), rd(ST_KEY) || {});
function freshState(){ return { setup: false, sha: null, hash: null, seenHash: null, changedAt: null, foto: {}, have: {}, pend: [], mine: {}, fotoDirty: false, lastOk: null, notice: null }; }
const save = () => wr(ST_KEY, st);
const ready = () => !!(st.setup && cfg().token && cfg().repo);
let applying = false, busy = false, again = false, timer = null, chkTimer = null;

/* ---------- Dati dell'app (localStorage) ---------- */
function appKeys(){ const out = []; for (let i = 0; i < localStorage.length; i++){ const k = localStorage.key(i); if (k && k.startsWith(A.prefix)) out.push(k); } return out.sort(); }
function collect(){
  const o = {};
  for (const k of appKeys()){
    let v = lsGet.call(localStorage, k);
    if (k === A.meta){ try { const m = JSON.parse(v) || {}; LOCAL_META.forEach(f => delete m[f]); v = JSON.stringify(m); } catch(e){} }
    o[k] = v;
  }
  return o;
}
function hashStr(s){ let h = 2166136261; for (let i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36) + ":" + s.length; }
const curHash = () => hashStr(JSON.stringify(collect()));
function writeLocal(ls){
  applying = true;
  try {
    const keep = rd(A.meta) || {};
    for (const k of appKeys()) if (!(k in ls)) lsDel.call(localStorage, k);
    for (const [k, v] of Object.entries(ls)){
      let val = v;
      if (k === A.meta){ try { const m = JSON.parse(v) || {}; LOCAL_META.forEach(f => { if (f in keep) m[f] = keep[f]; else delete m[f]; }); val = JSON.stringify(m); } catch(e){} }
      lsSet.call(localStorage, k, val);
    }
  } finally { applying = false; }
}

/* ---------- Foto (IndexedDB "covers", la stessa dell'app) ---------- */
let dbp = null;
function db(){ return dbp || (dbp = new Promise((res, rej) => { const r = indexedDB.open(A.idb, 1); r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains("covers")) r.result.createObjectStore("covers"); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); })); }
async function idbRun(mode, fn){ const d = await db(); return new Promise((res, rej) => { const t = d.transaction("covers", mode); const q = fn(t.objectStore("covers")); t.oncomplete = () => res(q ? q.result : undefined); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); }
const idbGet = k => idbRun("readonly", s => s.get(k));
const idbKeys = () => idbRun("readonly", s => s.getAllKeys());
const idbPut = (k, v) => idbRun("readwrite", s => { applying = true; try { return s.put(v, k); } finally { applying = false; } });

/* ---------- Ganci: si accorgono delle modifiche fatte dall'app ---------- */
Storage.prototype.setItem = function(k, v){ lsSet.call(this, k, v); if (this === localStorage && !applying && String(k).startsWith(A.prefix)) changed(); };
Storage.prototype.removeItem = function(k){ lsDel.call(this, k); if (this === localStorage && !applying && String(k).startsWith(A.prefix)) changed(); };
const idbPutOrig = IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put = function(v, k){
  const r = idbPutOrig.apply(this, arguments);
  try { if (!applying && k != null && this.name === "covers" && this.transaction.db.name === A.idb && ready()){ const key = String(k); if (!st.pend.includes(key)){ st.pend.push(key); save(); } schedule(3000); } } catch(e){}
  return r;
};
function changed(){ if (!ready()) return; clearTimeout(chkTimer); chkTimer = setTimeout(checkChange, 1200); }
function checkChange(){
  const h = curHash();
  if (h !== st.hash && h !== st.seenHash){ st.seenHash = h; st.changedAt = new Date().toISOString(); save(); }
  if (h !== st.hash) schedule(2500);
}
function schedule(ms){ if (!ready()) return; clearTimeout(timer); timer = setTimeout(() => sync(), ms); }

/* ---------- GitHub ---------- */
function ghErr(status){
  if (status === 401) return "Il codice (token) di GitHub non è valido o è scaduto.";
  if (status === 403) return "Il token non ha il permesso di scrivere nel repository (serve Contents: Read and write).";
  if (status === 404) return "Non trovo il repository: controlla il nome e che il token possa accedervi.";
  if (status === 409 || status === 422) return "conflict";
  return "GitHub ha risposto con errore " + status + ".";
}
async function gh(path, opt = {}){
  const c = cfg();
  const url = path.startsWith("/") ? "https://api.github.com" + path : `https://api.github.com/repos/${c.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
  const headers = { Authorization: "Bearer " + c.token, Accept: opt.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (opt.body) headers["Content-Type"] = "application/json";
  let r;
  try { r = await fetch(url, { method: opt.method || "GET", headers, body: opt.body, cache: "no-store" }); }
  catch(e){ throw { offline: true, message: "Nessuna connessione a internet." }; }
  return r;
}
async function ghMeta(path){ const r = await gh(path); if (r.status === 404) return null; if (!r.ok) throw { status: r.status, message: ghErr(r.status) }; return r.json(); }
async function ghText(path){ const r = await gh(path, { raw: true }); if (!r.ok) throw { status: r.status, message: ghErr(r.status) }; return r.text(); }
async function ghPut(path, b64, sha, msg){
  const r = await gh(path, { method: "PUT", body: JSON.stringify({ message: msg, content: b64, ...(sha ? { sha } : {}) }) });
  if (!r.ok) throw { status: r.status, message: ghErr(r.status) };
  return r.json();
}
const toB64 = blob => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(",")[1] || ""); fr.onerror = rej; fr.readAsDataURL(blob); });
const toDataURL = blob => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob); });
const strB64 = s => toB64(new Blob([s], { type: "application/json" }));
async function readData(meta){
  let text;
  if (meta.encoding === "base64" && meta.content){ const bin = atob(meta.content.replace(/\s/g, "")); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); text = new TextDecoder().decode(u); }
  else text = await ghText(DATA);
  const d = JSON.parse(text);
  if (!d || typeof d.ls !== "object") throw { message: "Il file online non è leggibile." };
  return d;
}
const device = () => /iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) ? "iPad" : /iPhone/.test(navigator.userAgent) ? "iPhone" : "computer";

/* ---------- Sincronizzazione ---------- */
async function uploadPhotos(){
  const keys = [...new Set(st.pend)]; if (!keys.length) return;
  let pack = {}, size = 0, done = 0;
  const flush = async () => {
    const ks = Object.keys(pack); if (!ks.length) return;
    const name = `${APP}/foto/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}.json`;
    await ghPut(name, await strB64(JSON.stringify(pack)), null, `${A.name}: ${ks.length} foto da ${device()}`);
    for (const k of ks){ st.foto[k] = name; st.have[k] = name; st.mine[k] = name; }
    st.pend = st.pend.filter(k => !(k in pack)); st.fotoDirty = true; save();
    pack = {}; size = 0;
  };
  for (const k of keys){
    let b = null; try { b = await idbGet(k); } catch(e){}
    if (!b || !(b instanceof Blob)){ st.pend = st.pend.filter(x => x !== k); save(); continue; }
    const d = await toDataURL(b); pack[k] = d; size += d.length;
    pill(`Invio foto ${++done}/${keys.length}…`);
    if (size >= PACK_MAX) await flush();
  }
  await flush();
}
async function uploadData(){
  const ls = collect(), h = hashStr(JSON.stringify(ls)), now = new Date().toISOString();
  const body = JSON.stringify({ app: APP, savedAt: now, device: device(), ls, foto: st.foto });
  const r = await ghPut(DATA, await strB64(body), st.sha, `${A.name}: aggiornamento da ${device()}`);
  st.sha = r.content.sha; st.hash = h; st.seenHash = h; st.fotoDirty = false; st.mine = {}; st.lastOk = now; save();
}
async function downloadPhotos(map, progress){
  const need = {};
  for (const [k, p] of Object.entries(map || {})) if (st.have[k] !== p && !st.pend.includes(k)) (need[p] = need[p] || []).push(k);
  const packs = Object.keys(need); let n = 0;
  for (const p of packs){
    progress && progress(`Scarico le foto… ${Math.round(++n / packs.length * 100)}%`);
    let obj; try { obj = JSON.parse(await ghText(p)); } catch(e){ if (e && e.offline) throw e; continue; }
    for (const k of need[p]){
      const d = obj[k]; if (typeof d !== "string" || !/^data:image\//.test(d)) continue;
      try { await idbPut(k, await (await fetch(d)).blob()); st.have[k] = p; } catch(e){}
    }
    save();
  }
}
async function applyRemote(remote, sha, lostLocal){
  overlay("Aggiorno con le modifiche dell'altro dispositivo…");
  const map = { ...(remote.foto || {}), ...st.mine };
  await downloadPhotos(map, overlay);
  writeLocal(remote.ls);
  st.foto = map; st.sha = sha; st.hash = curHash(); st.seenHash = st.hash; st.lastOk = new Date().toISOString();
  if (Object.keys(st.mine).length) st.fotoDirty = true;
  st.notice = lostLocal ? `Ho tenuto le modifiche più recenti, fatte su ${remote.device || "un altro dispositivo"}.` : `Aggiornata con le modifiche fatte su ${remote.device || "un altro dispositivo"}.`;
  save();
  location.reload();
}
async function sync(manual){
  if (!ready()) return false;
  if (busy){ again = true; return false; }
  busy = true; clearTimeout(timer);
  try {
    if (manual) pill("Sincronizzo…");
    const localChanged = curHash() !== st.hash;
    const meta = await ghMeta(DATA);
    if (meta && meta.sha !== st.sha){
      const remote = await readData(meta);
      if (!localChanged || !(st.changedAt && st.changedAt > (remote.savedAt || ""))){ await applyRemote(remote, meta.sha, localChanged); return true; }
      // Le modifiche fatte qui sono più recenti: restano queste, ma tengo le foto dell'altro dispositivo.
      st.foto = { ...(remote.foto || {}), ...st.mine }; st.sha = meta.sha; save();
    }
    if (st.pend.length) await uploadPhotos();
    if (localChanged || st.fotoDirty || !meta) await uploadData();
    st.lastOk = new Date().toISOString(); save();
    pill(manual ? "Sincronizzata ✓" : "", manual ? 2000 : 0);
    return true;
  } catch(e){
    if (e && e.message === "conflict"){ again = true; }
    else pill(e && e.offline ? "" : "Sincronizzazione non riuscita: " + ((e && e.message) || e), 5000);
    if (manual && e && e.offline) pill("Sei offline: sincronizzo appena torna la rete.", 3000);
    return false;
  } finally {
    busy = false;
    if (again){ again = false; schedule(1500); }
  }
}

/* ---------- Primo collegamento ---------- */
async function connect(token, repo, el){
  const msg = t => { el.querySelector("#syOk").textContent = t; }, err = t => { el.querySelector("#syErr").textContent = t; };
  err(""); msg("Controllo il collegamento…");
  wr(CFG_KEY, { token, repo });
  try {
    const r = await gh("/repos/" + repo);
    if (!r.ok) throw { message: ghErr(r.status) };
    const info = await r.json();
    if (!info.private){ throw { message: "Il repository \"" + repo + "\" è pubblico: per tenere privati i tuoi dati rendilo privato (Settings → Change visibility) e riprova." }; }
    const meta = await ghMeta(DATA);
    const localKeys = (await idbKeys().catch(() => [])).map(String);
    if (!meta){
      st = freshState(); st.setup = true; st.pend = localKeys; st.changedAt = new Date().toISOString(); save();
      msg("Carico i dati di questo dispositivo online…");
      overlay("Primo caricamento online: può volerci qualche minuto se ci sono tante foto…");
      const ok = await sync(true); overlay(null);
      if (ok){ st.notice = "Sincronizzazione attiva. Ora collega anche l'altro dispositivo."; save(); location.reload(); }
      else err("Il caricamento non è finito: riprova con “Sincronizza ora”.");
      return;
    }
    const remote = await readData(meta);
    const when = remote.savedAt ? new Date(remote.savedAt).toLocaleString("it-IT", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }) : "";
    msg("");
    el.querySelector("#syBody").innerHTML = `
      <p>Online ci sono già i dati salvati da <b>${esc(remote.device || "un altro dispositivo")}</b>${when ? " il " + esc(when) : ""}. Quali vuoi tenere?</p>
      <button class="item" id="syUseRemote">Usa i dati online<small>Consigliato se questo è il secondo dispositivo: sostituiscono quelli di qui. Le foto di questo dispositivo restano tutte.</small></button>
      <button class="item" id="syUseLocal">Usa i dati di questo dispositivo<small>Sostituiscono quelli online</small></button>`;
    el.querySelector("#syUseRemote").onclick = async () => {
      st = freshState(); st.setup = true;
      st.pend = localKeys.filter(k => !(remote.foto || {})[k]); save();
      try { await applyRemote(remote, meta.sha, false); } catch(e){ overlay(null); err((e && e.message) || String(e)); }
    };
    el.querySelector("#syUseLocal").onclick = async () => {
      st = freshState(); st.setup = true; st.sha = meta.sha; st.foto = remote.foto || {}; st.pend = localKeys; st.changedAt = new Date().toISOString(); st.fotoDirty = true; save();
      overlay("Carico i dati di questo dispositivo online…");
      const ok = await sync(true); overlay(null);
      if (ok){ st.notice = "Sincronizzazione attiva."; save(); location.reload(); }
      else err("Il caricamento non è finito: riprova con “Sincronizza ora”.");
    };
  } catch(e){ msg(""); err((e && e.message) || String(e)); }
}

/* ---------- Interfaccia ---------- */
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function ago(iso){
  if (!iso) return "mai";
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return "adesso"; if (m < 60) return m + " min fa";
  const h = Math.round(m / 60); if (h < 24) return h + (h === 1 ? " ora fa" : " ore fa");
  const d = Math.round(h / 24); return d === 1 ? "ieri" : d + " giorni fa";
}
function statusText(){ return ready() ? `Attiva · ultima sincronizzazione: ${ago(st.lastOk)}` : "Tieni allineati iPhone e iPad"; }
function open(el, back){
  const c = cfg();
  const head = `<button class="btn ghost small" id="syBack" style="margin-bottom:6px">‹ Impostazioni</button><h3 style="margin-top:6px">☁️ Sincronizzazione</h3>`;
  const foot = `<div class="ok" id="syOk"></div><div class="err" id="syErr"></div><p style="text-align:center;font-size:12px;margin-top:14px;opacity:.7">Sincronizzazione ${SYNC_VERSION}</p>`;
  if (ready()){
    const nPend = st.pend.length;
    el.innerHTML = head + `<div id="syBody">
      <p>I dati di ${esc(A.name)} si salvano nel repository privato <b>${esc(c.repo)}</b> e arrivano da soli sugli altri dispositivi collegati: quando apri l'app scarica le novità, quando modifichi qualcosa le invia.</p>
      <p style="color:var(--muted);font-size:13px">Ultima sincronizzazione: ${esc(ago(st.lastOk))}${nPend ? ` · ${nPend} foto da inviare` : ""}</p>
      <button class="item" id="syNow">Sincronizza ora<small>Scarica le novità e invia le modifiche fatte qui</small></button>
      <button class="item" id="syOff">Scollega questo dispositivo<small>I dati restano qui e online; questo dispositivo smette di sincronizzarsi</small></button></div>` + foot;
    el.querySelector("#syNow").onclick = async () => { el.querySelector("#syErr").textContent = ""; el.querySelector("#syOk").textContent = "Sincronizzo…"; const ok = await sync(true); if (ok) open(el, back); else el.querySelector("#syOk").textContent = ""; };
    el.querySelector("#syOff").onclick = () => { st = freshState(); save(); open(el, back); };
  } else {
    el.innerHTML = head + `<div id="syBody">
      <p>Collega l'app a un repository <b>privato</b> del tuo GitHub: così iPhone e iPad hanno sempre gli stessi dati e le stesse foto.</p>
      <label style="display:block;font-size:13px;color:var(--muted);margin:12px 0 4px">Repository privato</label>
      <input class="field" id="syRepo" value="${esc(c.repo || "Tylerk1978/dati")}" autocapitalize="off" autocorrect="off" spellcheck="false">
      <label style="display:block;font-size:13px;color:var(--muted);margin:12px 0 4px">Token di GitHub</label>
      <input class="field" id="syTok" type="password" value="${esc(c.token || "")}" placeholder="github_pat_…" autocapitalize="off" autocorrect="off" spellcheck="false">
      <div class="actions"><button class="btn" id="syGo">Collega</button></div></div>` + foot;
    el.querySelector("#syGo").onclick = () => {
      const repo = el.querySelector("#syRepo").value.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\/+$/, "");
      const tok = el.querySelector("#syTok").value.trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)){ el.querySelector("#syErr").textContent = "Scrivi il repository come Utente/nome, per esempio Tylerk1978/dati."; return; }
      if (!tok){ el.querySelector("#syErr").textContent = "Incolla il token di GitHub."; return; }
      connect(tok, repo, el);
    };
  }
  el.querySelector("#syBack").onclick = back;
}
let pillEl = null, pillT = null;
function pill(text, ms){
  if (!pillEl){ pillEl = document.createElement("div"); pillEl.style.cssText = "position:fixed;left:50%;bottom:calc(14px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:9999;background:rgba(20,16,12,.92);color:#f3ead8;border:1px solid #5d4c39;border-radius:999px;padding:8px 14px;font:13px Inter,system-ui,sans-serif;max-width:90vw;text-align:center;pointer-events:none;transition:opacity .3s"; document.body.appendChild(pillEl); }
  clearTimeout(pillT);
  if (!text){ pillEl.style.opacity = "0"; return; }
  pillEl.textContent = text; pillEl.style.opacity = "1";
  if (ms) pillT = setTimeout(() => { pillEl.style.opacity = "0"; }, ms);
}
let ovEl = null;
function overlay(text){
  if (!text){ if (ovEl){ ovEl.remove(); ovEl = null; } return; }
  if (!ovEl){ ovEl = document.createElement("div"); ovEl.style.cssText = "position:fixed;inset:0;z-index:10000;background:rgba(12,10,8,.88);color:#f3ead8;display:flex;align-items:center;justify-content:center;padding:30px;text-align:center;font:15px Inter,system-ui,sans-serif"; document.body.appendChild(ovEl); }
  ovEl.textContent = "☁️ " + text;
}

window.AppSync = { open, statusText, sync: () => sync(true), version: SYNC_VERSION };

/* ---------- Avvio ---------- */
window.addEventListener("load", () => {
  if (st.notice){ const n = st.notice; st.notice = null; save(); setTimeout(() => pill(n, 3500), 300); }
  if (ready()) setTimeout(() => sync(), 800);
});
document.addEventListener("visibilitychange", () => {
  if (!ready()) return;
  if (document.visibilityState === "visible") schedule(500);
  else if (curHash() !== st.hash || st.pend.length || st.fotoDirty){ sync(); }
});
window.addEventListener("online", () => schedule(1000));
})();
