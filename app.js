'use strict';
/* Ngome Pocket: Kimina's notes on the phone, straight from the private GitHub repo (no git on the phone).
 * Reads: one branch request; the file tree only when the branch moved; note texts only for files that changed
 * (GraphQL, 40 per request), cached on the phone (IndexedDB), so it opens and reads offline.
 * Writes: queued (survive offline and restarts), each a small change re-applied to the newest copy of the file
 * (capture, tick, today's journal). A full edit whose note changed elsewhere meanwhile is saved as
 * "Name (phone copy YYYY-MM-DD HHMM).md" with a merge to-do in Inbox, exactly like the Mac's notes-sync.
 * File rules are ported from Ngome (NotesFeatures.swift / Notes.swift) and Kilele (Inbox, journal Log). */

const CFG = { owner: 'Kimina-Santuri', repo: 'kimina-notes', branch: 'main' };
const API = 'https://api.github.com';

// ---------- small storage helpers (every access guarded: private mode etc.) ----------
const LS = {
  get(k, d) { try { const v = localStorage.getItem('pocket.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('pocket.' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('pocket.' + k); } catch {} },
};
const DB = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    if (this.broken) return Promise.resolve(null);
    if (this.opening) return this.opening;
    return this.opening = new Promise((res) => {
      const giveUp = setTimeout(() => { this.broken = true; res(null); }, 3000);
      const done = (v) => { clearTimeout(giveUp); res(v); };
      try {
        const r = indexedDB.open('ngome-pocket', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('blobs');
        r.onsuccess = () => { this.db = r.result; done(this.db); };
        r.onerror = () => { this.broken = true; done(null); };
      } catch { this.broken = true; done(null); }
    });
  },
  broken: false,
  guard(work, fallback) {   // iOS Home Screen apps sometimes never answer: give up after 2 s and use memory
    return new Promise((res) => {
      const t = setTimeout(() => { this.broken = true; res(fallback()); }, 2000);
      try { work((v) => { clearTimeout(t); res(v); }); } catch { clearTimeout(t); this.broken = true; res(fallback()); }
    });
  },
  async get(key) {
    if (mem.has(key)) return mem.get(key);
    const db = this.broken ? null : await this.open(); if (!db) return mem.get(key);
    return this.guard((ok) => { const q = db.transaction('blobs').objectStore('blobs').get(key); q.onsuccess = () => ok(q.result); q.onerror = () => ok(undefined); }, () => mem.get(key));
  },
  async put(key, val) {
    mem.set(key, val);
    const db = this.broken ? null : await this.open(); if (!db) return;
    return this.guard((ok) => { const t = db.transaction('blobs', 'readwrite'); t.objectStore('blobs').put(val, key); t.oncomplete = () => ok(); t.onerror = () => ok(); }, () => {});
  },
  async clear() { mem.clear(); const db = await this.open(); if (!db) return; db.transaction('blobs', 'readwrite').objectStore('blobs').clear(); },
};
const mem = new Map();

// ---------- dates (local time, like the Mac) ----------
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const sod = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const parseYmd = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s); if (!m) return null; const d = new Date(+m[1], +m[2] - 1, +m[3]); return d.getMonth() === +m[2] - 1 ? d : null; };
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dayDiff = (a, b) => Math.round((sod(b) - sod(a)) / 86400000);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const stamp = (d = new Date()) => `${ymd(d)} ${pad(d.getHours())}${pad(d.getMinutes())}`;
const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

// Ngome dueLabel: (label, urgency)
function dueLabel(due, now = new Date()) {
  const days = dayDiff(now, due);
  if (days < -1) return [`${-days} days late`, 'overdue'];
  if (days === -1) return ['yesterday', 'overdue'];
  if (days === 0) return ['today', 'today'];
  if (days === 1) return ['tomorrow', 'soon'];
  if (days < 7) return [WEEKDAYS[due.getDay()].slice(0, 3), 'soon'];
  return [due.getFullYear() !== now.getFullYear() ? `${MONTHS[due.getMonth()]} ${due.getDate()} ${due.getFullYear()}` : `${MONTHS[due.getMonth()]} ${due.getDate()}`, 'later'];
}
const withoutDue = (t) => t.replace(/(^|\s)@\d{4}-\d{2}-\d{2}\b/g, ' ').split(' ').filter(Boolean).join(' ');
const dueIn = (line) => { const m = /@(\d{4}-\d{2}-\d{2})/.exec(line); return m ? parseYmd(m[1]) : null; };

function parseSetTime(s) {
  const t = s.toLowerCase().trim();
  if (!/^(\d{1,2})(?::?(\d{2}))?\s*(am|pm|h)?$/.test(t)) return null;
  const digits = (t.match(/^[\d:]+/) || [''])[0].replace(/:/g, '');
  let h = 0, m = 0;
  if (digits.length <= 2) h = +digits || 0; else { h = +digits.slice(0, -2) || 0; m = +digits.slice(-2) || 0; }
  if (t.endsWith('pm') && h < 12) h += 12;
  if (t.endsWith('am') && h === 12) h = 0;
  return h < 24 && m < 60 ? [h, m] : null;
}

// ---------- the notebook (same rules as Ngome's Notebook) ----------
let NB = { notes: [], byName: new Map() };

function buildNotebook(entries) {
  const notes = entries.map(({ path, sha, text }) => {
    const parts = path.split('/');
    const name = parts[parts.length - 1].replace(/\.md$/, '');
    return { path, sha, text: text ?? '', name, area: parts.length > 1 ? parts[0] : 'Home', folder: parts.length > 1 ? parts[parts.length - 2] : '' };
  });
  notes.sort((a, b) => a.name.localeCompare(b.name));
  const byName = new Map(notes.map((n) => [n.name.toLowerCase(), n]));
  NB = { notes, byName };
}
const note = (name) => NB.byName.get(String(name).toLowerCase());

function todosIn(n) {
  const out = []; let inBoard = false, inFence = false, column = null;
  n.text.split('\n').forEach((line, i) => {
    if (line.startsWith('```board')) { inBoard = true; return; }
    if (line.startsWith('```') || line.startsWith('~~~')) { if (inBoard) inBoard = false; else if (!line.startsWith('~~~columns')) inFence = !inFence; return; }
    if (inFence) return;
    if (inBoard) {
      if (line.startsWith('## ')) column = line.slice(3);
      else if (line.startsWith('- ') && column && column.toLowerCase() !== 'done') out.push({ text: line.slice(2), note: n.name, path: n.path, line: i + 1, due: dueIn(line), column });
      return;
    }
    const t = line.trim();
    if (t.startsWith('- [ ] ') || t.startsWith('* [ ] ')) out.push({ text: t.slice(6), note: n.name, path: n.path, line: i + 1, due: dueIn(t), column: null });
  });
  return out;
}
const allTodos = () => NB.notes.filter((n) => n.area !== 'Private').flatMap(todosIn);
const openTodosByDue = () => allTodos().filter((t) => note(t.note)?.area !== 'Templates')
  .map((t, i) => [t, i]).sort((a, b) => ((a[0].due ?? Infinity) - (b[0].due ?? Infinity)) || a[1] - b[1]).map((x) => x[0]);

function gigs() {
  const out = [];
  for (const n of NB.notes) {
    if (n.area !== 'Gigs' || n.folder !== 'Gigs' || n.name.length <= 10) continue;
    const day0 = parseYmd(n.name.slice(0, 10)); if (!day0) continue;
    const g = { title: n.name, venue: n.name.slice(10).trim(), day: day0, hasTime: false };
    for (const line of n.text.split('\n')) {
      const cells = line.trim().replace(/^\|+|\|+$/g, '').split('|').map((c) => c.trim());
      if (cells.length < 2) continue;
      const key = cells[0].toLowerCase(), val = cells[1];
      if (key.startsWith('date')) {
        const parts = val.split(' ').filter(Boolean);
        const hm = parts.length > 1 ? parseSetTime(parts.slice(1).join('')) : null;
        if (hm) { g.day = new Date(day0.getFullYear(), day0.getMonth(), day0.getDate(), hm[0], hm[1]); g.hasTime = true; }
      } else if (key.startsWith('venue') && val) g.venue = val;
    }
    out.push(g);
  }
  return out.sort((a, b) => a.day - b.day);
}

function agenda(day = new Date()) {
  const today = sod(day), soon = addDays(today, 3);
  const now = [], later = [];
  for (const g of gigs()) {
    if (sod(g.day) < today || g.day >= soon) continue;
    const at = g.hasTime ? ' · ' + clock(g.day) : '';
    if (dayDiff(g.day, today) === 0) now.push(`- Gig today: [[${g.title}]]${at}`);
    else later.push(`- Gig ${dueLabel(g.day, day)[0]}: [[${g.title}]]${at}`);
  }
  for (const t of openTodosByDue()) {
    if (!t.due || t.due >= soon || note(t.note)?.area === 'Journal') continue;
    const [label, u] = dueLabel(t.due, day);
    const line = `${withoutDue(t.text)} · [[${t.note}]]`;
    if (u === 'overdue') now.push(`- Late (${label}): ${line}`);
    else if (u === 'today') now.push(`- Due today: ${line}`);
    else later.push(`- Due ${label}: ${line}`);
  }
  return now.concat(later);
}

function carryOver(before) {
  const names = NB.notes.filter((n) => /^Journal\/\d{4}-\d{2}-\d{2}\.md$/.test(n.path) && n.name < before).map((n) => n.name);
  if (!names.length) return [];
  const latest = names.sort().pop();
  const seen = new Set(), out = [];
  for (const line of note(latest).text.split('\n')) {
    const t = line.trim();
    for (const p of ['- [ ] ', '* [ ] ', '+ [ ] ']) {
      if (!t.startsWith(p)) continue;
      const item = '- [ ] ' + t.slice(p.length).trim();
      if (item.length > 6 && !seen.has(item)) { seen.add(item); out.push(item); }
    }
  }
  return out;
}

const DEFAULT_DAILY = '# {{date}}\n\n{{weekday}} · Part of [[Journal]]\n\n## Today\n{{agenda}}\n\n## Carried over\n{{carried}}\n\n## Log\n- \n';
function dailyBody(day) {
  const name = ymd(day), items = carryOver(name), ag = agenda(day);
  const tpl = note('Daily Template')?.path === 'Templates/Daily Template.md' ? note('Daily Template').text : DEFAULT_DAILY;
  return tpl.split('{{date}}').join(name).split('{{weekday}}').join(WEEKDAYS[day.getDay()])
    .split('{{carried}}').join(items.length ? items.join('\n') : '- ')
    .split('{{agenda}}').join(ag.length ? ag.join('\n') : 'Nothing due and no gigs in the next few days.');
}

// ---------- text edits (pure: the same function runs on the phone's copy and on GitHub's newest copy) ----------
const trimNl = (s) => s.replace(/^\n+|\n+$/g, '');
function addToJournalList(text, name) {
  const item = `- [[${name}]]`;
  const lines = trimNl(text ?? '# Journal\n').split('\n');
  if (lines.some((l) => l.trim() === item)) return null;           // already listed: no write
  const pos = lines.findIndex((l) => /^- \[\[\d{4}-\d{2}-\d{2}\]\]/.test(l));
  if (pos < 0) lines.push(item); else lines.splice(pos, 0, item);
  return lines.join('\n') + '\n';
}
function addToInbox(text, item) {                                   // Kilele: fill the empty "- " bullet, else after the last item
  const lines = (text ?? '# Inbox\n\n- \n').split('\n');
  let i = -1; lines.forEach((l, k) => { if (l.startsWith('- ') || l === '-') i = k; });
  if (i >= 0) { if (lines[i].trim() === '-') lines[i] = item; else lines.splice(i + 1, 0, item); }
  else { while (lines.length && lines[lines.length - 1] === '') lines.pop(); lines.push(item, ''); }
  return lines.join('\n');
}
function addToLog(text, item) {                                     // Kilele: end of "## Log", filling its empty bullet
  const lines = text.split('\n');
  const log = lines.findIndex((l) => l.trim().toLowerCase() === '## log');
  if (log >= 0) {
    let end = lines.length; for (let k = log + 1; k < lines.length; k++) if (lines[k].startsWith('#')) { end = k; break; }
    let last = -1; for (let k = log + 1; k < end; k++) if (lines[k].startsWith('- ') || lines[k] === '-') last = k;
    if (last >= 0) { if (lines[last].trim() === '-') lines[last] = item; else lines.splice(last + 1, 0, item); }
    else lines.splice(log + 1, 0, item);
  } else { while (lines.length && lines[lines.length - 1] === '') lines.pop(); lines.push('', '## Log', item, ''); }
  return lines.join('\n');
}
function tickLine(text, todoText) {                                 // finds the same unticked to-do even if it moved
  const lines = text.split('\n');
  const k = lines.findIndex((l) => { const t = l.trim(); return (t.startsWith('- [ ] ') || t.startsWith('* [ ] ')) && t.slice(6) === todoText; });
  if (k < 0) return null;
  lines[k] = lines[k].replace('[ ]', '[x]');
  return lines.join('\n');
}

// ---------- GitHub ----------
const token = () => LS.get('token', '');
const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
async function gh(path, opts = {}) {
  const headers = { Authorization: 'Bearer ' + token(), Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (opts.body) headers['Content-Type'] = 'application/json';
  let r;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 30000);
  try { r = await fetch(API + path, { ...opts, headers, cache: 'no-store', signal: ctl.signal }); }
  catch (x) { const e = new Error(ctl.signal.aborted ? 'GitHub didn\'t answer within 30 s' : 'offline'); e.offline = !ctl.signal.aborted; throw e; }
  finally { clearTimeout(timer); }
  if (!r.ok) { const e = new Error(`${r.status}: ${(await r.text()).slice(0, 160)}`); e.status = r.status; throw e; }
  return r.status === 204 ? null : r.json();
}
function b64encode(str) {
  const bytes = new TextEncoder().encode(str); let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
const repoPath = `/repos/${CFG.owner}/${CFG.repo}`;

async function getFile(path) {
  try { const j = await gh(`${repoPath}/contents/${encPath(path)}?ref=${CFG.branch}`); return { sha: j.sha, text: b64decode(j.content) }; }
  catch (e) { if (e.status === 404) return null; throw e; }
}
async function putFile(path, text, sha, what) {
  const j = await gh(`${repoPath}/contents/${encPath(path)}`, { method: 'PUT',
    body: JSON.stringify({ message: `Phone ${stamp()}: ${what}`, content: b64encode(text), branch: CFG.branch, ...(sha ? { sha } : {}) }) });
  await DB.put(j.content.sha, text);
  setLocal(path, j.content.sha, text);
  return j;
}

// ---------- the queue ----------
// Ops: {type:'capture', target:'inbox'|'today', item, day} · {type:'daily', day} · {type:'tick', path, text}
//      {type:'save', path, base, text}
const queue = () => LS.get('queue', []);
function enqueue(op) { const q = queue(); q.push({ ...op, at: Date.now() }); LS.set('queue', q); applyLocal(op); render(); flushSoon(); }

function setLocal(path, sha, text) {
  const files = LS.get('files', []);
  const f = files.find((x) => x.path === path);
  if (f) f.sha = sha; else files.push({ path, sha });
  LS.set('files', files);
  const n = NB.notes.find((x) => x.path === path);
  if (n) { n.text = text; n.sha = sha; } else { buildNotebook(NB.notes.concat([{ path, sha, text }])); }
}

// Shows a queued change on the phone before GitHub has it.
function applyLocal(op) {
  const n = (p) => NB.notes.find((x) => x.path === p);
  const upd = (p, t) => { if (t == null) return; const x = n(p); if (x) x.text = t; else buildNotebook(NB.notes.concat([{ path: p, sha: '', text: t }])); };
  if (op.type === 'daily') {
    const day = parseYmd(op.day), p = `Journal/${op.day}.md`;
    if (!n(p)) upd(p, dailyBody(day));
    upd('Journal/Journal.md', addToJournalList(n('Journal/Journal.md')?.text, op.day));
  } else if (op.type === 'capture') {
    if (op.target === 'inbox') upd('Inbox.md', addToInbox(n('Inbox.md')?.text, op.item));
    else { const p = `Journal/${op.day}.md`; if (n(p)) upd(p, addToLog(n(p).text, op.item)); }
  } else if (op.type === 'tick') { const x = n(op.path); if (x) upd(op.path, tickLine(x.text, op.text)); }
  else if (op.type === 'save') upd(op.path, op.text);
}

async function runOp(op) {
  if (op.type === 'daily') {
    const p = `Journal/${op.day}.md`;
    if (!(await getFile(p))) await putFile(p, dailyBody(parseYmd(op.day)), null, `today's journal ${op.day}`);
    const list = await getFile('Journal/Journal.md');
    const next = addToJournalList(list?.text, op.day);
    if (next != null) await putFile('Journal/Journal.md', next, list?.sha, `list ${op.day} in Journal`);
  } else if (op.type === 'capture') {
    const p = op.target === 'inbox' ? 'Inbox.md' : `Journal/${op.day}.md`;
    const f = await getFile(p);
    if (!f && op.target !== 'inbox') { await runOp({ type: 'daily', day: op.day }); return runOp(op); }
    const next = op.target === 'inbox' ? addToInbox(f?.text, op.item) : addToLog(f.text, op.item);
    await putFile(p, next, f?.sha, op.target === 'inbox' ? 'capture to Inbox' : `log in ${op.day}`);
  } else if (op.type === 'tick') {
    const f = await getFile(op.path); if (!f) return;
    const next = tickLine(f.text, op.text);
    if (next != null) await putFile(op.path, next, f.sha, `tick in ${op.path.replace(/\.md$/, '')}`);
  } else if (op.type === 'save') {
    const f = await getFile(op.path);
    if (!f || f.sha === op.base || f.text === op.text) {
      if (!f || f.text !== op.text) await putFile(op.path, op.text, f?.sha, `edit ${op.path.replace(/\.md$/, '')}`);
    } else {
      // Changed elsewhere since it was opened: keep both, like notes-sync.
      const base = op.path.replace(/\.md$/, ''), name = base.split('/').pop(), day = stamp();
      await putFile(`${base} (phone copy ${day}).md`, op.text, null, `phone copy of ${name}`);
      const inbox = await getFile('Inbox.md');
      let t = inbox?.text ?? '# Inbox\n';
      if (t && !t.endsWith('\n')) t += '\n';
      await putFile('Inbox.md', t + `- [ ] Merge [[${name} (phone copy ${day})]] into [[${name}]], then delete the copy\n`, inbox?.sha, 'merge to-do');
      toast(`${name} changed on the Mac too: your version is saved as a phone copy (see Inbox).`);
    }
  }
}

let flushing = false, flushTimer = null;
const flushSoon = () => { clearTimeout(flushTimer); flushTimer = setTimeout(() => sync(), 300); };
async function flush() {
  if (flushing) return; flushing = true;
  try {
    let q = queue();
    while (q.length) {
      const op = q[0];
      for (let attempt = 0; ; attempt++) {
        try { await runOp(op); break; }
        catch (e) {
          if (e.offline || e.status === 401 || e.status === 403 && /rate limit/i.test(e.message)) throw e;
          if ((e.status === 409 || e.status === 422) && attempt < 3) continue;   // file moved on meanwhile: redo on the newest copy
          toast('Couldn\'t save one change: ' + e.message); break;               // give up on this one, keep the rest
        }
      }
      q = queue(); q.shift(); LS.set('queue', q);
    }
  } finally { flushing = false; }
}

// ---------- pulling ----------
let state = { syncing: false, error: '', detail: '', step: '', started: 0, last: LS.get('lastSync', 0) };
function step(t) { state.step = t; paintSync(); const e = document.querySelector('#stepText'); if (e) e.textContent = t; }
async function pull() {
  step('asking GitHub for the latest version…');
  const br = await gh(`${repoPath}/branches/${CFG.branch}`);
  const head = br.commit.sha, tree = br.commit.commit.tree.sha;
  let files = LS.get('files', []);
  if (head !== LS.get('head', '')) {
    step('listing your notes…');
    const t = await gh(`${repoPath}/git/trees/${tree}?recursive=1`);
    const sum = t.tree.find((e) => e.path === '.ngome/pocket.json');
    if (sum && sum.sha !== LS.get('summarySha', '')) {
      try { const b = await gh(`${repoPath}/git/blobs/${sum.sha}`); LS.set('summary', JSON.parse(b64decode(b.content))); LS.set('summarySha', sum.sha); }
      catch (e) { if (e.offline) throw e; }
    }
    files = t.tree.filter((e) => e.type === 'blob' && e.path.endsWith('.md') && !e.path.split('/').some((p) => p.startsWith('.')) && !e.path.startsWith('Private/'))
      .map((e) => ({ path: e.path, sha: e.sha }));
    step('checking which notes are new…');
    const missing = [];
    for (const f of files) if ((await DB.get(f.sha)) === undefined) missing.push(f.sha);
    for (let i = 0; i < missing.length; i += 40) {
      step(`downloading notes ${i}/${missing.length}…`);
      const chunk = missing.slice(i, i + 40);
      const q = `{ repository(owner:"${CFG.owner}", name:"${CFG.repo}") { ${chunk.map((s, k) => `b${k}: object(oid:"${s}") { ... on Blob { text } }`).join(' ')} } }`;
      try {
        const j = await gh('/graphql', { method: 'POST', body: JSON.stringify({ query: q }) });
        const repo = j.data?.repository || {};
        await Promise.all(chunk.map((s, k) => DB.put(s, repo['b' + k]?.text ?? '')));
      } catch (e) {
        if (e.offline) throw e;
        for (const s of chunk) { const b = await gh(`${repoPath}/git/blobs/${s}`); await DB.put(s, b64decode(b.content)); }
      }
    }
    LS.set('files', files); LS.set('head', head);
  }
  const entries = await Promise.all(files.map(async (f) => ({ ...f, text: await DB.get(f.sha) })));
  buildNotebook(entries);
  for (const op of queue()) applyLocal(op);   // still-waiting changes stay visible
}

async function loadCache() {
  const files = LS.get('files', []);
  const entries = await Promise.all(files.map(async (f) => ({ ...f, text: await DB.get(f.sha) })));
  if (entries.some((e) => e.text === undefined)) LS.del('head');   // cache lost (storage refused): download again
  buildNotebook(entries.filter((e) => e.text !== undefined));
  for (const op of queue()) applyLocal(op);
}

async function sync() {
  if (!token()) return;
  if (LS.get('tokenProblem', '')) { render(); return; }
  if (state.syncing) {
    if (Date.now() - state.started < 90000) { toast('Still syncing: ' + (state.step || 'starting')); return; }
    state.syncing = false;   // stuck for 90 s: start over
  }
  state.syncing = true; state.started = Date.now(); state.error = ''; state.detail = ''; step('starting…'); render();
  try {
    if (queue().length) step('sending your changes…');
    await flush();
    await pull();
    state.last = Date.now(); LS.set('lastSync', state.last);
  } catch (e) {
    state.error = e.offline ? 'offline' : e.status === 401 ? 'token' : 'error';
    state.detail = e.offline ? 'No connection to GitHub.' : String(e.message || e).slice(0, 200);
    if ([401, 403, 404].includes(e.status)) { LS.set('tokenProblem', accessProblem(e)); if (e.status === 401) toast('GitHub refused the token (expired?). Paste a new one.'); }
    else toast('Sync problem: ' + (e.message || e));
  } finally { state.syncing = false; paintSync(); render(); }
}

// ---------- UI ----------
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let ui = { tab: 'today', target: LS.get('target', 'inbox'), area: 'All', search: '', editing: null };

function paintSync() {
  const q = queue().length, dot = $('#syncDot'), txt = $('#syncText');
  dot.className = 'dot ' + (state.syncing ? 'busy' : state.error ? 'bad' : 'ok');
  txt.textContent = state.syncing ? (state.step ? state.step.replace(/…$/, '') : 'syncing') + '…' : state.error === 'offline' ? (q ? `offline · ${q} waiting` : 'offline')
    : state.error ? 'sync problem' : q ? `${q} waiting` : state.last ? 'synced ' + clock(new Date(state.last)) : 'not synced';
}

let toastTimer;
function toast(msg) {
  let t = $('.toast'); if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), 4200);
}

function route() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith('note/')) return { note: h.slice(5) };
  if (['today', 'overview', 'notes', 'todos', 'settings'].includes(h)) return { tab: h };
  return { tab: ui.tab };
}

function render() {
  paintSync();
  const v = $('#view');
  if (!token() || LS.get('tokenProblem', '')) { v.innerHTML = setupView(); bindSetup(); setTabs(''); return; }
  const r = route();
  if (r.note) { v.innerHTML = noteView(r.note); bindNote(r.note); setTabs('notes'); return; }
  ui.tab = r.tab;
  setTabs(r.tab === 'settings' ? '' : r.tab);
  v.innerHTML = r.tab === 'overview' ? overviewView() : r.tab === 'notes' ? notesView() : r.tab === 'todos' ? todosView() : r.tab === 'settings' ? settingsView() : todayView();
  bindCommon();
  if (r.tab === 'today') bindToday();
  if (r.tab === 'notes') bindNotes();
  if (r.tab === 'settings') bindSettings();
}
function setTabs(tab) { document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab)); }

// Today
function todayView() {
  const now = new Date(), name = ymd(now), journal = note(name);
  const due = openTodosByDue().filter((t) => t.due && sod(t.due) <= sod(now));
  const doing = allTodos().filter((t) => (t.column || '').toLowerCase() === 'in progress');
  const gig = gigs().find((g) => sod(g.day) >= sod(now));
  const inbox = (note('Inbox')?.text || '').split('\n').filter((l) => l.startsWith('- ') && l.trim() !== '-').length;
  if (!NB.notes.length) return `<p class="label amber">${WEEKDAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]}</p><h1>Today</h1><div class="empty">${state.syncing ? `Fetching your notes: <span id="stepText">${esc(state.step)}</span><br><span class="muted">The first time takes up to a minute.</span>` : `No notes on this phone yet.${state.detail ? `<br><br><b>Last sync failed:</b> ${esc(state.detail)}` : ''}<br><br><button class="btn primary" onclick="sync()">Sync now</button>`}</div>`;
  return `
  <p class="label amber">${WEEKDAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]}</p>
  <h1>Today</h1>
  <div class="card">
    <div class="row"><p class="label grow" style="margin:0">Capture</p>
      <div class="seg"><button data-target="inbox" class="${ui.target === 'inbox' ? 'on' : ''}">Inbox</button><button data-target="today" class="${ui.target === 'today' ? 'on' : ''}">Journal</button></div></div>
    <textarea class="capture" id="cap" placeholder="An idea, a to-do ([ ] at the start), a link…" enterkeyhint="send">${esc(LS.get('capDraft', ''))}</textarea>
    <div class="row"><span class="muted grow">${ui.target === 'inbox' ? `Adds to Inbox${inbox ? ` · ${inbox} there` : ''}` : 'Adds to Log in today\'s journal'}</span><button class="btn primary" id="capAdd">Add</button></div>
  </div>
  <div class="card">
    <p class="label">Journal</p>
    ${journal ? `<a class="row" href="#note/${encodeURIComponent(journal.name)}"><span class="grow"><b>${name}</b><br><span class="muted">${words(journal.text)} words · open</span></span>›</a>`
      : `<div class="row"><span class="muted grow">No journal note today yet.</span><button class="btn" id="mkToday">Start today</button></div>`}
  </div>
  ${gig ? `<div class="card"><p class="label amber">Next gig</p><a class="row" href="#note/${encodeURIComponent(gig.title)}"><span class="grow"><b>${esc(gig.venue)}</b><br><span class="muted">${dueLabel(gig.day)[0]}${gig.hasTime ? ' · ' + clock(gig.day) : ''}</span></span>›</a></div>` : ''}
  <div class="card"><p class="label">Due &amp; late</p>${due.length ? due.map(todoRow).join('') : '<p class="muted" style="margin:0">Nothing due today.</p>'}</div>
  ${doing.length ? `<div class="card"><p class="label amber">In progress</p>${doing.map(cardRow).join('')}</div>` : ''}
  <p style="text-align:center"><a href="#settings" class="muted">Settings &amp; themes</a></p>`;
}
const words = (t) => (t.match(/\S+/g) || []).length;
function todoRow(t) {
  const d = t.due ? dueLabel(t.due) : null;
  const cls = d ? (d[1] === 'overdue' ? 'due-late' : d[1] === 'today' ? 'due-today' : '') : '';
  const tick = t.column ? '' : `<button class="box" data-tick="${esc(t.path)}" data-text="${esc(t.text)}" aria-label="Tick"></button>`;
  return `<div class="todo">${tick || '<span class="box" style="border-style:dashed;opacity:.5"></span>'}<div class="grow">
    <div>${inline(withoutDue(t.text))}</div><div class="meta"><span class="${cls}">${d ? d[0] : ''}</span>${d ? ' · ' : ''}<a href="#note/${encodeURIComponent(t.note)}">${esc(t.note)}</a>${t.column ? ' · board: ' + esc(t.column) : ''}</div></div></div>`;
}
function cardRow(t) {
  const n = note(t.note), desc = boardDescription(n, t.line);
  const link = (/\[\[([^\]|#]+)/.exec(desc) || [])[1] || 'Tasks';
  return `<a class="todo" href="#note/${encodeURIComponent(link)}"><span class="box" style="border-color:var(--teal)"></span><div class="grow"><div><b>${inline(t.text)}</b></div><div class="meta">${inline(desc)}</div></div></a>`;
}
function boardDescription(n, line) {
  if (!n) return ''; const lines = n.text.split('\n'), out = [];
  for (let k = line; k < lines.length && /^\s+\S/.test(lines[k]); k++) out.push(lines[k].trim());
  return out.join(' ');
}
function bindToday() {
  const cap = $('#cap');
  const mk0 = $('#mkToday'); if (mk0) mk0.onclick = () => { const day = ymd(new Date()); enqueue({ type: 'daily', day }); location.hash = 'note/' + encodeURIComponent(day); };
  if (!cap) return;   // no notes yet: the capture box isn't drawn
  document.querySelectorAll('[data-target]').forEach((b) => b.onclick = () => { ui.target = b.dataset.target; LS.set('target', ui.target); LS.set('capDraft', cap.value); render(); });
  cap.oninput = () => LS.set('capDraft', cap.value);
  cap.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#capAdd').click(); } };
  $('#capAdd').onclick = () => {
    const text = cap.value.trim().replace(/\s*\n\s*/g, ' ');
    if (!text) return;
    const item = '- ' + text, day = ymd(new Date());
    LS.set('capDraft', ''); cap.value = '';   // clear first: enqueue redraws the screen from the draft
    if (ui.target === 'today' && !note(day)) enqueue({ type: 'daily', day });
    enqueue({ type: 'capture', target: ui.target, item, day });
    toast(ui.target === 'inbox' ? 'Added to Inbox' : 'Added to today\'s journal');
  };
}
function bindCommon() {
  document.querySelectorAll('[data-tick]').forEach((b) => b.onclick = (e) => {
    e.preventDefault(); e.stopPropagation(); b.classList.add('done');
    setTimeout(() => enqueue({ type: 'tick', path: b.dataset.tick, text: b.dataset.text }), 250);
  });
}

// Overview: the phone's version of Ngome's Overview. Notes come from the repo; the studio, requests, code and
// Mac cards from .ngome/pocket.json, which Ngome on the Mac writes into the notes folder when something changes.
function ago(iso) {
  if (!iso) return ''; const d = new Date(iso), m = Math.round((Date.now() - d) / 60000);
  if (m < 2) return 'just now'; if (m < 60) return m + ' min ago'; const h = Math.round(m / 60); if (h < 24) return h + ' h ago';
  const n = Math.round(h / 24); return n === 1 ? 'yesterday' : n < 30 ? n + ' days ago' : `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}
function journalDays() {
  const m = new Map();
  for (const n of NB.notes) if (n.area === 'Journal' && /^\d{4}-\d{2}-\d{2}$/.test(n.name)) m.set(n.name, words(n.text));
  return m;
}
function heatmap(days, weeks = 17) {
  const today = sod(new Date());
  const first = addDays(today, -((today.getDay() + 6) % 7) - (weeks - 1) * 7);   // Monday, `weeks` weeks back
  let cells = '';
  for (let w = 0; w < weeks; w++) for (let d = 0; d < 7; d++) {
    const day = addDays(first, w * 7 + d), key = ymd(day), n = days.get(key);
    const lvl = day > today ? -1 : n == null ? 0 : n < 60 ? 1 : n < 200 ? 2 : n < 500 ? 3 : 4;
    cells += `<i class="h${lvl}" style="grid-column:${w + 1};grid-row:${d + 1}" title="${key}${n != null ? ' · ' + n + ' words' : ''}"></i>`;
  }
  return `<div class="heat" style="grid-template-columns:repeat(${weeks},1fr)">${cells}</div>`;
}
function streak(days) {
  let n = 0, d = sod(new Date()); if (!days.has(ymd(d))) d = addDays(d, -1);
  while (days.has(ymd(d))) { n++; d = addDays(d, -1); }
  return n;
}
const statusLabel = { idea: 'Idea', writing: 'Writing', producing: 'Producing', mixing: 'Mixing', mastering: 'Mastering', done: 'Done', released: 'Released' };
function overviewView() {
  const now = new Date(), S = LS.get('summary', null);
  if (!NB.notes.length) return `<h1>Overview</h1><div class="empty">Sync first: your notes aren't on this phone yet.<br><br><button class="btn primary" onclick="sync()">Sync now</button></div>`;
  const todos = openTodosByDue(), due = todos.filter((t) => t.due && sod(t.due) <= sod(now)), late = due.filter((t) => sod(t.due) < sod(now));
  const inbox = (note('Inbox')?.text || '').split('\n').filter((l) => l.startsWith('- ') && l.trim() !== '-').length;
  const days = journalDays(), st = streak(days);
  const weekWords = [...Array(7)].reduce((a, _, i) => a + (days.get(ymd(addDays(now, -i))) || 0), 0);
  const upcoming = gigs().filter((g) => sod(g.day) >= sod(now)).slice(0, 3);
  const vit = (n, l, cls = '') => `<div class="vital ${cls}"><b>${n}</b><span>${l}</span></div>`;
  const R = S?.requests, St = S?.studio, C = S?.code, M = S?.mac;
  const reqTotal = R ? R.unreadMail + R.bookingsToConfirm + R.gearToConfirm + R.newEnquiries : 0;
  const line = (n, label, href) => n ? `<div class="kv"><span>${label}</span><b class="${href ? 'amber' : ''}">${n}</b></div>` : '';
  const latest = St?.recent?.[0];
  return `
  <p class="label amber">${WEEKDAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]}</p>
  <h1>Overview</h1>
  <div class="vitals">
    ${vit(due.length, late.length ? `due · ${late.length} late` : 'due today', late.length ? 'warn' : '')}
    ${vit(todos.length, 'to-dos')}
    ${vit(inbox, 'in Inbox')}
    ${vit(st, 'day streak', st ? 'good' : '')}
  </div>
  ${S ? `
  <div class="card">
    <div class="row"><p class="label amber grow" style="margin:0">Studio</p><span class="muted small">${St ? `${St.projects} projects · ${St.savedThisWeek} saved this week` : ''}</span></div>
    ${latest ? `<div class="latest">
      <div class="disc"></div>
      <div class="grow"><b>${esc(latest.title)}</b><div class="muted small">${[latest.status && statusLabel[latest.status] || latest.status, latest.bpm && latest.bpm + ' BPM', latest.key].filter(Boolean).map(esc).join(' · ')}</div>
      <div class="muted small">saved ${ago(latest.saved)}</div>${latest.note ? `<a class="small" href="#note/${encodeURIComponent(latest.note)}">${esc(latest.note)} ›</a>` : ''}</div></div>` : '<p class="muted">No sets read yet.</p>'}
    ${(St?.recent || []).slice(1, 5).map((p) => `<div class="kv"><span>${p.note ? `<a href="#note/${encodeURIComponent(p.note)}">${esc(p.title)}</a>` : esc(p.title)}${p.status ? ` <span class="pill">${esc(statusLabel[p.status] || p.status)}</span>` : ''}</span><span class="muted small">${ago(p.saved)}</span></div>`).join('')}
  </div>
  <div class="card">
    <div class="row"><p class="label ${reqTotal ? 'amber' : ''} grow" style="margin:0">New for you</p><span class="muted small">${R ? (reqTotal ? reqTotal + ' waiting' : 'all clear') : ''}</span></div>
    ${R ? (reqTotal || R.upcomingBookings ? `
      ${line(R.unreadMail, 'Unread emails', 1)}${line(R.bookingsToConfirm, 'Bookings to confirm', 1)}${line(R.gearToConfirm, 'Gear requests to confirm', 1)}${line(R.newEnquiries, 'New enquiries', 1)}
      ${R.upcomingBookings ? `<div class="kv"><span>Upcoming bookings</span><b>${R.upcomingBookings}${R.nextBookingDay ? ` <span class="muted small">next ${dueLabel(parseYmd(R.nextBookingDay))[0]}</span>` : ''}</b></div>` : ''}
      <p class="muted small" style="margin:8px 0 0">Answer them in Ngome on the Mac.</p>` : '<p class="muted" style="margin:0">Nothing waiting: inbox and bookings are clear.</p>') : '<p class="muted" style="margin:0">Not connected in Ngome yet.</p>'}
  </div>` : `<div class="card"><p class="label">Studio &amp; requests</p><p class="muted" style="margin:0">These come from Ngome on your Mac. They appear after Ngome's next notes sync (it writes a small summary into your notes).</p></div>`}
  <div class="card">
    <div class="row"><p class="label grow" style="margin:0">Journal</p><span class="muted small">${days.size} entries · ${weekWords} words this week</span></div>
    ${heatmap(days)}
    <div class="row muted small" style="margin-top:6px"><span class="grow">17 weeks</span>less <i class="hk h1"></i><i class="hk h2"></i><i class="hk h3"></i><i class="hk h4"></i> more</div>
  </div>
  ${upcoming.length ? `<div class="card"><p class="label amber">Gigs</p>${upcoming.map((g) => `<a class="kv" href="#note/${encodeURIComponent(g.title)}"><span><b>${esc(g.venue)}</b></span><span class="muted small">${dueLabel(g.day)[0]}${g.hasTime ? ' · ' + clock(g.day) : ''} ›</span></a>`).join('')}</div>` : ''}
  ${due.length ? `<div class="card"><p class="label ${late.length ? 'amber' : ''}">Due &amp; late</p>${due.slice(0, 6).map(todoRow).join('')}${due.length > 6 ? `<a class="muted small" href="#todos">${due.length - 6} more ›</a>` : ''}</div>` : ''}
  ${S && (C || M) ? `<div class="card"><p class="label">Mac</p>
    ${M ? `<div class="kv"><span>Free space</span><b class="${M.freeGB < 40 ? 'amber' : ''}">${M.freeGB} GB <span class="muted small">of ${M.totalGB}</span></b></div><div class="bar"><i style="width:${Math.max(2, Math.min(100, 100 - M.freeGB / M.totalGB * 100)).toFixed(0)}%"></i></div>` : ''}
    ${C ? `<div class="kv"><span>Code projects needing attention</span><b class="${C.needAttention ? 'amber' : ''}">${C.needAttention} <span class="muted small">of ${C.projects}</span></b></div>${C.names?.length ? `<p class="muted small" style="margin:4px 0 0">${C.names.map(esc).join(', ')}</p>` : ''}` : ''}
  </div>` : ''}
  <p class="muted small" style="text-align:center">${S?.asOf ? `Mac summary from ${ago(S.asOf)} · ` : ''}<a href="#settings" class="muted">Settings &amp; themes</a></p>`;
}

// To-dos
function todosView() {
  const now = new Date(), groups = { Late: [], Today: [], 'This week': [], Later: [], 'No date': [] }, board = {};
  for (const t of openTodosByDue()) {
    if (t.column) { (board[t.column] = board[t.column] || []).push(t); continue; }
    if (!t.due) { groups['No date'].push(t); continue; }
    const d = dayDiff(now, t.due);
    groups[d < 0 ? 'Late' : d === 0 ? 'Today' : d < 7 ? 'This week' : 'Later'].push(t);
  }
  const total = Object.values(groups).reduce((a, g) => a + g.length, 0);
  return `<p class="label amber">${total} open</p><h1>To-dos</h1>` +
    Object.entries(groups).filter(([, g]) => g.length).map(([k, g]) => `<div class="card"><p class="label ${k === 'Late' ? 'amber' : ''}">${k}</p>${g.map(todoRow).join('')}</div>`).join('') +
    Object.entries(board).map(([k, g]) => `<div class="card"><p class="label">Board · ${esc(k)}</p>${g.map(cardRow).join('')}</div>`).join('') +
    (total ? '' : '<div class="empty">Nothing open. Nice.</div>');
}

// Notes
const AREA_COLORS = { Home: '#d08a2c', Work: '#3fa86b', Gigs: '#e0703a', Studio: '#8a6fd6', Writing: '#3aa0c8', Artist: '#d0569a', Journal: '#2f9e8f', Personal: '#6c8ad6', Templates: '#8a8f98' };
function notesView() {
  const areas = ['All', ...new Set(NB.notes.map((n) => n.area))];
  const q = ui.search.trim().toLowerCase();
  let list = NB.notes.filter((n) => ui.area === 'All' || n.area === ui.area);
  if (q) list = list.map((n) => [n, n.name.toLowerCase().includes(q) ? 2 : n.text.toLowerCase().includes(q) ? 1 : 0]).filter((x) => x[1]).sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  else { const pin = ['Inbox', 'Tasks', 'Home']; list.sort((a, b) => ((pin.indexOf(a.name) + 1 || 99) - (pin.indexOf(b.name) + 1 || 99)) || a.area.localeCompare(b.area) || a.name.localeCompare(b.name)); }
  const snippet = (n) => {
    if (!q) return `${esc(n.area)} · ${words(n.text)} words`;
    const i = n.text.toLowerCase().indexOf(q); if (i < 0) return esc(n.area);
    return '…' + esc(n.text.slice(Math.max(0, i - 30), i + 50).replace(/\s+/g, ' ')) + '…';
  };
  return `<p class="label amber">${NB.notes.length} notes</p><h1>Notes</h1>
  <input class="search" id="search" type="search" placeholder="Search all text" value="${esc(ui.search)}" autocomplete="off">
  <div class="areas">${areas.map((a) => `<button data-area="${esc(a)}" class="${a === ui.area ? 'on' : ''}">${esc(a)}</button>`).join('')}</div>
  <div class="notelist">${list.slice(0, 200).map((n) => `<button data-open="${esc(n.name)}"><span class="bar" style="background:${AREA_COLORS[n.area] || 'var(--dim)'}"></span><span class="grow"><span class="name">${esc(n.name)}</span><div class="sub">${snippet(n)}</div></span></button>`).join('') || '<div class="empty">Nothing matches.</div>'}</div>`;
}
function bindNotes() {
  const s = $('#search');
  s.oninput = () => { ui.search = s.value; const pos = s.selectionStart; render(); const n = $('#search'); n.focus(); n.setSelectionRange(pos, pos); };
  document.querySelectorAll('[data-area]').forEach((b) => b.onclick = () => { ui.area = b.dataset.area; render(); });
  document.querySelectorAll('[data-open]').forEach((b) => b.onclick = () => { location.hash = 'note/' + encodeURIComponent(b.dataset.open); });
}

function noteView(name) {
  const n = note(name);
  currentPath = n?.path || '';
  if (!n) return `<a class="back" href="#notes">‹ Notes</a><h1>${esc(name)}</h1><div class="empty">This note doesn't exist yet${queue().length ? ' (or is still waiting to sync)' : ''}.</div>`;
  if (ui.editing === n.path) {
    const draft = LS.get('draft.' + n.path, null);
    return `<div class="row"><button class="back grow" id="cancelEdit" style="justify-content:flex-start">‹ Cancel</button><button class="btn primary" id="saveEdit">Save</button></div>
      <p class="label">${esc(n.area)} · editing</p><textarea class="editor" id="editor" spellcheck="true">${esc(draft ?? n.text)}</textarea>`;
  }
  const back = NB.notes.filter((m) => m !== n && linksIn(m.text).some((l) => l.toLowerCase() === n.name.toLowerCase()));
  return `<div class="row"><a class="back grow" href="#notes" id="backBtn">‹ Back</a><button class="btn" id="editBtn">Edit</button></div>
    <p class="label" style="margin-top:6px">${esc(n.area)}</p>
    <div class="md">${markdown(n.text)}</div>
    ${back.length ? `<div class="card" style="margin-top:20px"><p class="label">Linked from</p>${back.map((m) => `<a href="#note/${encodeURIComponent(m.name)}">${esc(m.name)}</a>`).join(' · ')}</div>` : ''}`;
}
function bindNote(name) {
  const n = note(name); if (!n) return;
  const bb = $('#backBtn'); if (bb) bb.onclick = (e) => { if (history.length > 1) { e.preventDefault(); history.back(); } };
  const eb = $('#editBtn'); if (eb) eb.onclick = () => { ui.editing = n.path; ui.editBase = n.sha; render(); };
  const ed = $('#editor');
  if (ed) {
    ed.oninput = () => LS.set('draft.' + n.path, ed.value);
    $('#cancelEdit').onclick = () => { LS.del('draft.' + n.path); ui.editing = null; render(); };
    $('#saveEdit').onclick = () => {
      const text = ed.value; LS.del('draft.' + n.path); ui.editing = null;
      if (text !== n.text) { enqueue({ type: 'save', path: n.path, base: ui.editBase || n.sha, text }); toast('Saved'); } else render();
    };
  }
  document.querySelectorAll('.md [data-note]').forEach((a) => a.onclick = (e) => { e.preventDefault(); location.hash = 'note/' + encodeURIComponent(a.dataset.note); });
  bindCommon();
}

function linksIn(text) {
  const out = []; let inFence = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('```') || line.startsWith('~~~')) { if (!line.startsWith('```board') && !line.startsWith('~~~columns')) inFence = !inFence; continue; }
    if (inFence) continue;
    const plain = line.split('`').filter((_, i) => i % 2 === 0).join(' ');
    for (const m of plain.matchAll(/\[\[([^\]]+?)\]\]/g)) { const t = m[1].split('|')[0].split('#')[0]; if (t) out.push(t); }
  }
  return out;
}

// A small Markdown renderer: headings, lists, tasks (tickable), quotes, code, boards, [[links]].
function inline(s) {
  const parts = String(s).split('`');
  return parts.map((p, i) => {
    if (i % 2) return `<code>${esc(p)}</code>`;
    let h = esc(p);
    h = h.replace(/\[\[([^\]]+?)\]\]/g, (_, inner) => {
      const [target, shown] = inner.split('|'); const name = target.split('#')[0];
      return `<a class="wiki${note(name) ? '' : ' missing'}" data-note="${esc(name)}" href="#note/${encodeURIComponent(name)}">${shown || target}</a>`;
    });
    h = h.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt) => `<span class="chip">image</span> ${alt}`);
    h = h.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    h = h.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1');
    h = h.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>').replace(/(^|\W)_([^_\s][^_]*)_(?=\W|$)/g, '$1<i>$2</i>');
    h = h.replace(/(^|\s)(@\d{4}-\d{2}-\d{2})/g, '$1<span class="chip">$2</span>');
    return h;
  }).join('');
}
function markdown(text) {
  const lines = text.split('\n'), out = []; let para = [], list = false, fence = null, board = false, quote = [];
  const flush = () => {
    if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; }
    if (quote.length) { out.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`); quote = []; }
    if (list) { out.push('</ul>'); list = false; }
  };
  lines.forEach((line) => {
    if (fence !== null) {
      if (line.startsWith('```') || line.startsWith('~~~')) { out.push(board ? '</div>' : `<pre>${esc(fence)}</pre>`); fence = null; board = false; return; }
      if (board) {
        if (line.startsWith('## ')) out.push(`<p class="label" style="margin-top:12px">${esc(line.slice(3))}</p>`);
        else if (line.startsWith('- ')) out.push(`<div class="todo" style="padding:6px 0"><span class="box" style="border-color:var(--teal)"></span><div class="grow"><b>${inline(line.slice(2))}</b></div></div>`);
        else if (line.trim()) out.push(`<div class="meta muted" style="margin:-4px 0 6px 34px">${inline(line.trim())}</div>`);
        return;
      }
      fence += (fence ? '\n' : '') + line; return;
    }
    if (line.startsWith('```') || line.startsWith('~~~')) { flush(); fence = ''; board = line.startsWith('```board'); if (board) out.push('<div class="card">'); return; }
    const t = line.trim();
    if (!t) { flush(); return; }
    let m;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(t))) { flush(); const l = Math.min(3, m[1].length); out.push(`<h${l}>${inline(m[2])}</h${l}>`); return; }
    if (/^(-{3,}|\*{3,}|_{3,}|\+{3,}|~{3,})$/.test(t)) { flush(); out.push('<hr>'); return; }
    if (t.startsWith('>')) { if (para.length || list) flush(); quote.push(t.replace(/^>\s?/, '')); return; }
    if ((m = /^[-*+]\s+\[([ xX])\]\s?(.*)$/.exec(t))) {
      if (para.length || quote.length) flush(); if (!list) { out.push('<ul>'); list = true; }
      const done = m[1] !== ' ';
      out.push(`<li class="task">${done ? '<span class="box done"></span>' : `<button class="box" data-tick="${esc(currentPath)}" data-text="${esc(m[2])}" aria-label="Tick"></button>`}<span${done ? ' class="muted"' : ''}>${inline(m[2])}</span></li>`);
      return;
    }
    if ((m = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(t))) {
      if (para.length || quote.length) flush(); if (!list) { out.push('<ul>'); list = true; }
      const indent = line.length - line.trimStart().length;
      out.push(`<li style="margin-left:${Math.min(indent, 12) * 6}px">${inline(m[1])}</li>`); return;
    }
    if (list || quote.length) flush();
    para.push(t);
  });
  if (fence !== null) out.push(board ? '</div>' : `<pre>${esc(fence)}</pre>`);
  flush();
  return out.join('');
}
let currentPath = '';

// Setup and settings
function setupView() {
  return `<div class="setup"><p class="label amber">One-time setup</p><h1>Connect your notes</h1>
  <div class="card"><p style="margin-top:0">Pocket reads and writes <b>${CFG.owner}/${CFG.repo}</b> with a GitHub token that stays on this phone.</p>
  <ol>
    <li>Open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">GitHub › New fine-grained token</a> (sign in if asked).</li>
    <li>Name it <b>Ngome Pocket</b>, expiry up to a year.</li>
    <li>Repository access: <b>Only select repositories</b> › <b>${CFG.repo}</b>.</li>
    <li>Permissions › Repository › <b>Contents: Read and write</b>.</li>
    <li>Generate, copy, and paste it here.</li>
  </ol>
  <input id="tok" type="password" value="${esc(token())}" placeholder="github_pat_…" autocomplete="off" autocapitalize="off" spellcheck="false">
  <button class="btn primary" id="saveTok" style="width:100%">Connect</button>
  <p class="muted" id="tokMsg">${LS.get('tokenProblem', '')}</p></div>
  <p class="muted">Tip: in Safari, Share › Add to Home Screen makes Pocket open like an app.</p></div>`;
}
function accessProblem(e) {
  const body = String(e.message || '');
  let why;
  if (e.status === 401) why = 'GitHub doesn\'t recognise this token. Copy it again (the whole <code>github_pat_…</code> line) and paste.';
  else if (e.status === 403 && /approv|pending/i.test(body)) why = 'The token is waiting for the organisation\'s approval. Approve it at <a href="https://github.com/organizations/' + CFG.owner + '/settings/personal-access-token-requests" target="_blank" rel="noopener">' + CFG.owner + ' › Pending requests</a>, then tap Connect again.';
  else if (e.status === 403) why = 'The ' + CFG.owner + ' organisation blocks this token. Check <a href="https://github.com/organizations/' + CFG.owner + '/settings/personal-access-tokens" target="_blank" rel="noopener">its token settings</a> (allow fine-grained tokens), or the token\'s approval.';
  else if (e.status === 404) why = 'The token can\'t see <b>' + CFG.owner + '/' + CFG.repo + '</b>. When making it, <b>Resource owner</b> must be <b>' + CFG.owner + '</b> (not your own account), with ' + CFG.repo + ' selected and <b>Contents: Read and write</b>. If the org needs approval, it may also be pending: <a href="https://github.com/organizations/' + CFG.owner + '/settings/personal-access-token-requests" target="_blank" rel="noopener">check requests</a>.';
  else why = 'GitHub said ' + (e.status || '') + '.';
  return why + '<br><span class="muted" style="font-size:12px">GitHub: ' + esc(body.slice(0, 140)) + '</span>';
}
function bindSetup() {
  $('#saveTok').onclick = async () => {
    const t = $('#tok').value.trim().replace(/\s/g, ''); if (!t) return;
    const msg = $('#tokMsg');
    msg.innerHTML = 'Checking…';
    LS.set('token', t);
    if (LS.get('token', '') !== t) {   // storage refused: Private Browsing or an in-app browser
      msg.innerHTML = '<b>This browser won\'t save anything.</b> Private Browsing is on, or this is a browser inside another app. Open the link in Safari (normal tab), then connect again.';
      return;
    }
    let ok = false;
    try { await gh(repoPath); ok = true; } catch (e) { var fail = e; }
    if (ok) { LS.del('tokenProblem'); location.hash = 'today'; render(); sync(); return; }
    { const e = fail;
      if (e.offline) { msg.textContent = 'No connection to GitHub. Try again when online.'; LS.del('token'); return; }
      msg.innerHTML = accessProblem(e);
      LS.set('tokenProblem', msg.innerHTML);
      if (e.status === 401) { LS.del('token'); LS.del('tokenProblem'); }   // others keep it: a fix on GitHub's side needs no re-paste
    }
  };
}
function settingsView() {
  const q = queue().length, theme = LS.get('theme', 'system');
  return `<a class="back" href="#today">‹ Today</a><h1>Settings</h1>
  <div class="card"><p class="label">Theme</p>
    <div class="palettes">${Object.entries(PALETTES).map(([k, p]) => { const c = (theme === 'dark' || (theme === 'system' && darkMQ?.matches)) ? p.dark : p.light;
      return `<button class="pal ${k === LS.get('palette', 'ngome') ? 'on' : ''}" data-palette="${k}" style="background:${c[1]};color:${c[4]};border-color:${k === LS.get('palette', 'ngome') ? c[6] : c[3]}">
        <span class="sw"><i style="background:${c[0]}"></i><i style="background:${c[6]}"></i><i style="background:${c[7]}"></i></span>${p.name}</button>`; }).join('')}</div>
    <p class="label" style="margin-top:14px">Light or dark</p>
    <div class="seg">${[['system', 'Follow phone'], ['light', 'Light'], ['dark', 'Dark']].map(([t, l]) => `<button data-theme="${t}" class="${t === theme ? 'on' : ''}">${l}</button>`).join('')}</div></div>
  <div class="card"><p class="label">Sync</p><p class="muted" style="margin-top:0">${NB.notes.length} notes on this phone · ${q} change${q === 1 ? '' : 's'} waiting · last synced ${state.last ? new Date(state.last).toLocaleString() : 'never'}.</p>
    <button class="btn" id="resync">Download everything again</button></div>
  <div class="card"><p class="label">Token</p><p class="muted" style="margin-top:0">Stored only in this browser. Replace it when GitHub's expiry date comes.</p>
    <button class="btn" id="forget">Forget token${q ? ' (keeps waiting changes)' : ''}</button></div>
  <p class="muted" style="text-align:center">Ngome Pocket · ${CFG.owner}/${CFG.repo}</p>`;
}
function bindSettings() {
  document.querySelectorAll('button[data-theme]').forEach((b) => b.onclick = () => { LS.set('theme', b.dataset.theme); applyTheme(); render(); });
  document.querySelectorAll('[data-palette]').forEach((b) => b.onclick = () => { LS.set('palette', b.dataset.palette); applyTheme(); render(); });
  $('#resync').onclick = async () => { LS.del('head'); LS.del('files'); await DB.clear(); location.hash = 'today'; sync(); };
  $('#forget').onclick = () => { LS.del('token'); render(); };
}
// Themes: each palette has a light and a dark side; the mode (Follow phone / Light / Dark) picks one.
// Keys: base panel raised line text dim amber (accent) teal (fine/second) red.
const PALETTES = {
  ngome:   { name: 'Ngome',   light: ['#f4f1ea', '#fcfbf8', '#ece8df', '#dad4c8', '#1c1f24', '#6b6f76', '#b86e00', '#0e8f80', '#c83a3a'],
                              dark:  ['#0b0e13', '#12171e', '#191f28', '#252e39', '#e2e7ed', '#8692a2', '#f5a524', '#2dd4bf', '#ef5757'] },
  savanna: { name: 'Savanna', light: ['#f6efe4', '#fffaf2', '#ede2d0', '#dccbb0', '#2a1f14', '#7a6a58', '#c0562b', '#5f7d2e', '#b8322a'],
                              dark:  ['#16110c', '#1f1812', '#2a2118', '#3a2e22', '#f0e6d8', '#a8977f', '#e8834f', '#a3c25a', '#ef6a5a'] },
  ocean:   { name: 'Ocean',   light: ['#eef4f6', '#fafdfe', '#dfe9ee', '#c8d8e0', '#10222b', '#5b707b', '#0a6e9e', '#0f8f7e', '#c43d4b'],
                              dark:  ['#071219', '#0d1b24', '#13252f', '#1d3441', '#dcebf2', '#7f9aa8', '#3fb4e8', '#34d3b6', '#f0606e'] },
  forest:  { name: 'Forest',  light: ['#eff3ec', '#fbfdf9', '#e1e8db', '#cbd6c2', '#17221a', '#5e6b60', '#2f7d32', '#a86b00', '#c0392b'],
                              dark:  ['#0b120d', '#111a13', '#18241a', '#243326', '#e1ebe2', '#84978a', '#6cc36f', '#e2b84a', '#ef6a5a'] },
  kanga:   { name: 'Kanga',   light: ['#faf3f5', '#fffbfc', '#f1e3e8', '#e3cdd5', '#24141b', '#76606a', '#c2185b', '#b37400', '#c62828'],
                              dark:  ['#140a0f', '#1d1016', '#28161f', '#3a2230', '#f3e4ea', '#ab8f9b', '#ff5c9a', '#ffc247', '#ff6b6b'] },
  mono:    { name: 'Mono',    light: ['#f2f2f2', '#ffffff', '#e6e6e6', '#d0d0d0', '#151515', '#6a6a6a', '#151515', '#4a4a4a', '#b3261e'],
                              dark:  ['#0c0c0c', '#151515', '#1e1e1e', '#2c2c2c', '#ececec', '#8f8f8f', '#f2f2f2', '#b8b8b8', '#ff6b6b'] },
};
const VARS = ['base', 'panel', 'raised', 'line', 'text', 'dim', 'amber', 'teal', 'red'];
const darkMQ = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
function applyTheme() {
  const mode = LS.get('theme', 'system'), pal = PALETTES[LS.get('palette', 'ngome')] || PALETTES.ngome;
  const dark = mode === 'dark' || (mode === 'system' && !!darkMQ?.matches);
  const c = dark ? pal.dark : pal.light, root = document.documentElement;
  VARS.forEach((v, i) => root.style.setProperty('--' + v, c[i]));
  root.style.setProperty('--on-amber', dark ? c[0] : '#fff');
  root.style.colorScheme = dark ? 'dark' : 'light';
  root.setAttribute('data-theme', dark ? 'dark' : 'light');
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => { m.setAttribute('content', c[0]); m.removeAttribute('media'); });
}
darkMQ?.addEventListener?.('change', () => applyTheme());

// ---------- start ----------
const showCrash = (m) => { state.detail = String(m).slice(0, 200); toast('Pocket hit an error: ' + state.detail); };
window.addEventListener('error', (e) => showCrash(e.message));
window.addEventListener('unhandledrejection', (e) => showCrash(e.reason?.message || e.reason));
document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => { ui.editing = null; location.hash = b.dataset.tab; });
$('#syncBtn').onclick = () => sync();
window.addEventListener('hashchange', () => { ui.editing = null; render(); window.scrollTo(0, 0); });
window.addEventListener('online', () => sync());
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - state.last > 30000) sync(); });
setInterval(() => { if (!document.hidden) sync(); }, 120000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
applyTheme();
loadCache().then(() => { render(); sync(); });

// Exposed for the test harness only.
if (typeof window !== 'undefined') window.__pocket = { pull, getNB: () => NB, dailyBody, agenda, carryOver, addToInbox, addToLog, addToJournalList, tickLine, buildNotebook, todosIn, gigs, dueLabel, withoutDue, markdown };
