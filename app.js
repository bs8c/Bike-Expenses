import * as DB from './db.js';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const today = () => new Date().toISOString().slice(0, 10);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';
const S = { vehicles: [], expenses: [], categories: [], reminders: [], shops: [], settings: {}, config: {}, shared: [] };
// Feature switches set on the admin page, e.g. feature('tires')
const feature = k => !!((S.config.features || {})[k]);
let current = localStorage.getItem('veh') || 'all', stop = null, loaded = {}, pending = false, cached = false;
const filling = new Set();

// ---------- Units & display (everything is saved in km, liters and the paid currency) ----------
const U = () => ({ dist: 'km', cons: 'l100', currency: '', theme: 'auto', ...(S.settings.units || {}) });
const MI = 1.609344, GAL = { mpgus: 3.785411784, mpguk: 4.54609 }, MPG = { mpgus: 235.214583, mpguk: 282.480936 };
const mi = () => U().dist === 'mi';
const dU = () => mi() ? 'mi' : 'km';
const toD = km => mi() ? km / MI : km;                     // saved km -> shown distance
const fromD = d => d === '' || d == null || !+d ? null : Math.round(mi() ? +d * MI : +d);   // typed distance -> km
const dNum = km => Math.round(toD(km)).toLocaleString();
const dTxt = km => dNum(km) + ' ' + dU();
const galF = () => GAL[U().cons] || 1;                     // liters in one shown volume unit
const vU = () => ({ mpgus: 'gal (US)', mpguk: 'gal (UK)' })[U().cons] || 'L';
const consLabel = () => ({ l100: 'L/100 km', kml: 'km/L', mpgus: 'mpg (US)', mpguk: 'mpg (UK)' })[U().cons] || 'L/100 km';
const consNum = l100 => { if (!l100) return '–'; const c = U().cons;
  return c === 'kml' ? (100 / l100).toFixed(1) : MPG[c] ? (MPG[c] / l100).toFixed(1) : l100.toFixed(2); };
const consTxt = l100 => l100 ? consNum(l100) + ' ' + consLabel() : '–';
// Display currency: each expense keeps a locked converted value (dispCur/dispAmt) at the rate of its own date
const dispCur = () => U().currency || 'MKD';
const valOf = e => { const c = dispCur();
  if (e.currency === c) return +e.amount || 0;
  if (c === 'MKD') return e.amountMkd ?? null;
  return e.dispCur === c && e.dispAmt != null ? e.dispAmt : null; };
const money = (n, dec = 0) => (dec ? (+n || 0).toFixed(dec) : Math.round(n || 0).toLocaleString()) + ' ' + dispCur();
const sumOf = list => list.reduce((s, e) => s + (valOf(e) || 0), 0);
const pendingOf = list => list.filter(e => valOf(e) == null).length;
function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('theme', t || 'auto'); } catch (e) {}
}

// ---------- Modals ----------
let modalLocked = false;
function modal(html, locked = false) { $('#mbox').innerHTML = html; $('#modal').hidden = false; modalLocked = locked; }
const closeModal = () => $('#modal').hidden = true;
// Tapping outside a pop-up (or Esc) closes it, the same as its Cancel / Close button
function dismissModal() {
  if ($('#modal').hidden || modalLocked) return;
  const cancel = $('#mbox #mno') || $('#mbox #mclose');
  if (cancel) cancel.click(); else closeModal();
}
$('#modal').onclick = e => { if (e.target === $('#modal')) dismissModal(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape') dismissModal(); });
function confirmBox(msg, ok = 'Save', danger = false) {
  return new Promise(res => {
    modal(`<p>${msg}</p><div class="row"><button class="ghost" id="mno">Cancel</button><button id="myes" class="${danger ? 'danger' : ''}">${ok}</button></div>`);
    $('#mno').onclick = () => { closeModal(); res(false); };
    $('#myes').onclick = () => { closeModal(); res(true); };
  });
}
function typedConfirm(name) {
  return new Promise(res => {
    modal(`<p><b>Delete "${esc(name)}"?</b></p><p>This also deletes all its expenses and reminders. It can't be undone.</p>
      <label>Type the vehicle name to confirm<input id="mtype" autocomplete="off"></label>
      <div class="row"><button class="ghost" id="mno">Cancel</button><button class="danger" id="myes" disabled>Delete</button></div>`);
    $('#mtype').oninput = e => $('#myes').disabled = e.target.value !== name;
    $('#mno').onclick = () => { closeModal(); res(false); };
    $('#myes').onclick = () => { closeModal(); res(true); };
  });
}

// ---------- Sign in ----------
$('#signin').onclick = () => DB.signIn().catch(e => alert('Sign-in failed: ' + e.message));
// Delete my account and data: erases everything for good after typing DELETE
$('#delacct').onclick = async () => {
  const ok = await new Promise(res => {
    modal(`<p><b>Delete your account and all your data?</b></p>
      <p>All your vehicles, expenses, reminders and settings are erased for good, together with your shared stats.
      Use "Export all data" first if you want a copy. This can't be undone.</p>
      <label>Type DELETE to confirm<input id="mtype" autocomplete="off"></label>
      <div class="row"><button class="ghost" id="mno">Cancel</button><button class="danger" id="myes" disabled>Delete everything</button></div>`);
    $('#mtype').oninput = e => $('#myes').disabled = e.target.value.trim() !== 'DELETE';
    $('#mno').onclick = () => { closeModal(); res(false); };
    $('#myes').onclick = () => { closeModal(); res(true); };
  });
  if (!ok) return;
  if (!navigator.onLine) return alert('Deleting your data needs internet.');
  const u = DB.auth.currentUser;
  let prev = {}; try { prev = JSON.parse(localStorage.getItem('contrib:' + u.uid)) || {}; } catch (e) {}
  const keys = new Set([...S.vehicles.map(modelKey).filter(Boolean), ...Object.keys(prev).map(k => k.replace(/^d:/, ''))]);
  modal('<p>Deleting your data… please keep the app open.</p>', true);
  try {
    if (stop) { stop(); stop = null; }
    await DB.deleteAllMyData([...keys]);
    ['contrib:', 'sharedModels:'].forEach(p => { try { localStorage.removeItem(p + u.uid); } catch (e) {} });
    closeModal(); alert('Your account and all your data were deleted.'); location.reload();
  } catch (e) { closeModal(); alert('Deleting did not finish: ' + e.message + '\nSome data may already be gone. Please try again.'); location.reload(); }
};
$('#signout').onclick = async () => { if (await confirmBox('Sign out of this phone?', 'Sign out')) DB.logOut(); };
$('#resync').onclick = async () => {
  if (await confirmBox('Download all your data again on this phone? Only needed if something looks missing.', 'Re-sync')) { DB.clearLocal(); location.reload(); }
};
DB.onUser(user => {
  if (stop) { stop(); stop = null; }
  $('#login').hidden = !!user; $('#app').hidden = !user;
  if (!user) return;
  $('#who').textContent = 'Signed in as ' + user.email;
  loaded = {};
  DB.loadSharedNames().then(l => { S.shared = l; });
  const stopConfig = DB.watchConfig(c => { S.config = c; S.configLoaded = true; refresh(); scheduleContrib(); });
  const stopData = DB.watch((name, data, fromCache, hasPending) => {
    S[name] = data; loaded[name] = !fromCache || loaded[name];
    cached = fromCache; pending = hasPending;
    if (name === 'categories' && !fromCache && !data.length) seedCategories();
    else if (name === 'categories' && !fromCache) addMissingPresets(data);
    if (name === 'settings' && !data.reminderEmail && user.email) DB.saveSettings({ reminderEmail: user.email });
    if (name === 'expenses') { fillRates(); fillDisp(); }
    if (name === 'settings') { applyTheme(U().theme); fillDisp(); }
    if (name === 'vehicles' && !fromCache) shareCustomModels();
    if (!fromCache && ['vehicles', 'expenses', 'settings'].includes(name)) scheduleContrib();
    refresh();
  });
  stop = () => { stopConfig(); stopData(); };
});

// Send each vehicle's own "Not listed?" model to the shared New names list (once per vehicle and name)
async function shareCustomModels() {
  if (!navigator.onLine || !DB.auth.currentUser) return;
  const key = 'sharedModels:' + DB.auth.currentUser.uid;
  let done = {}; try { done = JSON.parse(localStorage.getItem(key)) || {}; } catch (e) {}
  for (const v of S.vehicles.filter(v => v.model && v.model.custom && v.model.model)) {
    const file = listFor(v.type), tag = (file || '') + '|' + v.model.model;
    if (!file || done[v.id] === tag) continue;
    if (await DB.suggestName(file, v.model.model)) { done[v.id] = tag; try { localStorage.setItem(key, JSON.stringify(done)); } catch (e) {} }
  }
}

// Preset categories added in later versions (e.g. Tools) appear for existing accounts too
let presetsChecked = false;
function addMissingPresets(data) {
  if (presetsChecked) return; presetsChecked = true;
  Object.keys(DB.DEFAULT_CATEGORIES).filter(c => !data.some(x => x.category === c))
    .forEach(c => DB.put('categories', slug(c), { category: c, subcategory: '' }));
}
function seedCategories() {
  Object.entries(DB.DEFAULT_CATEGORIES).forEach(([c, subs]) => {
    DB.put('categories', slug(c), { category: c, subcategory: '' });
    subs.forEach(s => DB.put('categories', slug(c + '-' + s), { category: c, subcategory: s }));
  });
}

// Fill in exchange rates for entries saved offline
async function fillRates() {
  if (!navigator.onLine) return;
  for (const e of S.expenses.filter(x => x.rate == null && !filling.has(x.id))) {
    filling.add(e.id);
    const rate = await DB.rateToMkd(e.currency, e.date);
    if (rate != null) DB.edit('expenses', e.id, { rate, amountMkd: Math.round(e.amount * rate * 100) / 100 });
    else filling.delete(e.id);
  }
}
// Convert entries to the "Show totals in" currency once, in the background (rate of each entry's own date)
let dispRunning = false, dispLeft = 0;
async function fillDisp() {
  if (dispRunning || !navigator.onLine || !loaded.expenses) return;
  dispRunning = true;
  try {
    while (true) {
      const c = dispCur(); if (c === 'MKD') break;
      const todo = S.expenses.filter(e => valOf(e) == null && e.amount != null && !filling.has('d:' + e.id + c));
      dispLeft = todo.length; refreshUnitsNote();
      if (!todo.length) break;
      const batch = [];
      for (const e of todo.slice(0, 40)) {
        filling.add('d:' + e.id + c);
        const r = await DB.rateBetween(e.currency, c, e.date);
        if (dispCur() !== c) break;
        if (r != null) batch.push(['expenses', e.id, { dispCur: c, dispAmt: Math.round(e.amount * r * 100) / 100 }]);
      }
      if (dispCur() !== c) continue;
      if (!batch.length) break;
      // Show the values at once, then save them
      batch.forEach(([, id, d]) => { const e = S.expenses.find(x => x.id === id); if (e) Object.assign(e, d); });
      DB.writeMany(batch); refresh();
    }
  } finally { dispRunning = false; dispLeft = 0; refreshUnitsNote(); }
}
function refreshUnitsNote() {
  const el = $('#convNote'); if (!el) return;
  const n = pendingOf(S.expenses);
  el.textContent = dispCur() === 'MKD' || !n ? '' : navigator.onLine ? `Converting ${n} ${n === 1 ? 'entry' : 'entries'} to ${dispCur()}…` : `${n} ${n === 1 ? 'entry' : 'entries'} will be converted when you are online.`;
}
window.addEventListener('online', () => { filling.clear(); fillRates(); fillDisp(); refresh(); });
window.addEventListener('offline', refresh);

// ---------- Navigation and vehicle switcher ----------
function show(id, sub = '') {
  document.querySelectorAll('main section').forEach(s => s.hidden = s.id !== id);
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.s === id));
  if (id === 'settings') openSub(sub);
}
// Settings: a menu of sub-pages
function openSub(name) {
  $('#smenu').hidden = !!name;
  document.querySelectorAll('.spage').forEach(p => p.hidden = p.id !== 'sp-' + name);
  if (name === 'garage') { showVehList(); if (!S.vehicles.length) openVehAdd(); }
  if (name === 'categories') showCatList();
  window.scrollTo(0, 0);
}
document.querySelectorAll('[data-sp]').forEach(b => b.onclick = () => openSub(b.dataset.sp));
document.querySelectorAll('.spage .back').forEach(b => b.onclick = () => openSub(''));
document.querySelectorAll('nav button').forEach(b => b.onclick = () => { show(b.dataset.s); if (b.dataset.s === 'explore') openExplore(); if (b.dataset.s === 'add') prefetchNearby(); });
$('#veh').onchange = e => {
  current = e.target.value; localStorage.setItem('veh', current); refresh();
  if (vehOpen) { if (current === 'all') showVehList(); else openVeh(current); }   // Garage follows the picker
};

const icon = t => (DB.VEHICLE_TYPES[t] || DB.VEHICLE_TYPES.other).split(' ')[0];
const vName = id => { const v = S.vehicles.find(x => x.id === id); return v ? icon(v.type) + ' ' + v.name : '?'; };
const inView = x => current === 'all' || x.vehicleId === current;
const vOf = vid => S.vehicles.find(v => v.id === vid) || {};
const startOf = vid => +vOf(vid).startKm || 0;   // odometer when the owner got it
const trackOf = vid => +vOf(vid).trackKm || 0;   // odometer when tracking started: distance and cost per km count from here
const kmOf = vid => Math.max(startOf(vid), trackOf(vid), ...S.expenses.filter(e => e.vehicleId === vid).map(e => +e.odometer || 0));

// ---------- Vehicle model list (models.json from Wikidata) ----------
// Motorcycles and scooters search models.json; cars and trucks search cars.json; bicycles and other get no list. Each file loads once, on first use.
const MODELS = {};
const listFor = type => (type === 'car' || type === 'truck') ? 'cars.json' : (type === 'motorcycle' || type === 'scooter') ? 'models.json' : null;
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
async function loadModels(file = 'models.json') {
  if (MODELS[file]) return MODELS[file];
  try {
    const raw = await (await fetch(file)).json();
    MODELS[file] = raw.map(r => {
      const id = String(r.model || '').split('/').pop();
      const label = r.modelLabel || id, brand = /^Q\d+$/.test(r.brandLabel || '') ? '' : (r.brandLabel || '');
      const aliases = r.aliases ? String(r.aliases).split('|') : [];
      return { id, label, brand, year: r.year ? +r.year : null,
        hay: norm(brand + ' ' + label + ' ' + aliases.join(' ')), keys: [label, ...aliases].map(norm) };
    }).filter(m => m.id && !/^Q\d+$/.test(m.label));
  } catch (e) { return []; }
  return MODELS[file];
}
function searchModels(models, q) {
  const tokens = q.split(/\s+/).map(norm).filter(Boolean), qn = norm(q);
  if (!tokens.length || !models || !models.length) return [];
  return models.filter(m => tokens.every(t => m.hay.includes(t)))
    .map(m => ({ m, score: m.keys.some(k => k.startsWith(qn)) ? 0 : norm(m.brand).startsWith(tokens[0]) ? 1 : 2 }))
    .sort((a, b) => a.score - b.score || a.m.label.localeCompare(b.m.label))
    .slice(0, 8).map(x => x.m);
}
// Names riders added that are live: approved by the admin, or (automatic mode) added by enough different riders
function liveShared(file) {
  const auto = (S.config.approvalMode || 'auto') === 'auto', min = +S.config.threshold || 5;
  return S.shared.filter(n => n.list === file && (n.status === 'live' || (auto && n.status === 'pending' && n.riderCount >= min)))
    .map(n => ({ id: 'shared:' + n.id, label: n.text, brand: '', year: null, hay: norm(n.text), keys: [norm(n.text)], shared: true }));
}
const modelText = m => m ? (m.brand && !norm(m.label).startsWith(norm(m.brand)) ? m.brand + ' ' + m.label : m.label) : '';
// Type-to-search model picker for a form with an input named modelSearch and a .mlist div
function modelPicker(form, current, onPick) {
  const input = form.modelSearch, list = form.querySelector('.mlist');
  let picked = current || null;
  input.value = picked ? picked.text : ''; list.innerHTML = '';
  form.getModel = () => picked || (input.value.trim() ? { id: null, brand: '', model: input.value.trim(), text: input.value.trim(), custom: true } : null);
  const run = async () => {
    picked = null;
    const q = input.value.trim(), file = listFor(form.type.value);
    if (q.length < 2) { list.innerHTML = ''; return; }
    let res = [];
    if (file) {
      if (!MODELS[file]) list.innerHTML = '<div class="mopt"><small>Loading list…</small></div>';
      const models = await loadModels(file);
      if (input.value.trim() !== q) return;
      res = searchModels([...models, ...liveShared(file)], q);
    }
    list.innerHTML = res.map((m, i) => `<div class="mopt" data-i="${i}">${esc(modelText(m))}${m.year ? ' <small>(' + m.year + ')</small>' : ''}</div>`).join('')
      + `<div class="mopt custom">Not listed? Use "${esc(q)}"</div>`;
    list.querySelectorAll('.mopt').forEach(el => el.onclick = () => {
      const m = el.classList.contains('custom') ? null : res[+el.dataset.i];
      picked = m ? { id: m.id, brand: m.brand, model: m.label, text: modelText(m) } : { id: null, brand: '', model: q, text: q, custom: true };
      input.value = picked.text; list.innerHTML = '';
      if (form.name && !form.name.value.trim()) form.name.value = picked.text;
      if (onPick) onPick(picked);
    });
  };
  input.oninput = run;
  form.type.onchange = () => { if (input.value.trim().length >= 2) run(); };
}
const vModelText = v => v.model ? modelText({ brand: v.model.brand, label: v.model.model }) : '';

// ---------- Shared stats: anonymous averages per model ----------
// Each vehicle's model gets a stable key: the Wikidata id, or the shared/custom name key
function modelKey(v) {
  const m = v && v.model; if (!m) return null;
  if (m.id && /^Q\d+$/.test(m.id)) return m.id;
  if (m.id && String(m.id).startsWith('shared:')) return String(m.id).slice(7);
  const file = listFor(v.type), k = norm(m.model).slice(0, 80);
  return file && k ? (file === 'cars.json' ? 'car-' : 'moto-') + k : null;
}
// All-time numbers for one vehicle: km logged, fill-ups and average L/100 km (full tank to full tank)
function vehicleStats(vid) {
  const ex = S.expenses.filter(e => e.vehicleId === vid);
  const kms = ex.map(e => +e.odometer).filter(Boolean);
  const fuel = ex.filter(e => e.category === 'Fuel');
  let start = null, lit = 0, L = 0, K = 0;
  fuel.filter(e => +e.odometer).sort((a, b) => a.odometer - b.odometer).forEach(f => {
    if (start === null) { if (f.fullTank) start = +f.odometer; return; }
    lit += +f.liters || 0;
    if (f.fullTank) { L += lit; K += f.odometer - start; start = +f.odometer; lit = 0; }
  });
  const c = K >= 100 ? Math.round(L / K * 10000) / 100 : null;
  const out = { km: kms.length ? Math.max(...kms) - Math.min(...kms) : 0, fillups: fuel.length };
  if (c && c > 0 && c < 50) out.consumption = c;
  return out;
}
const sharing = () => S.settings.shareStats !== false;
let contribTimer = null;
function scheduleContrib() { clearTimeout(contribTimer); contribTimer = setTimeout(syncContributions, 3000); }
// Keeps this rider's anonymous records up to date; writes only when the numbers changed
const NOTICE_V = 2;   // bump when sharing covers something new, so riders see the notice again
const noticeSeen = () => (S.settings.shareNoticeV || (S.settings.shareNoticeSeen ? 1 : 0)) >= NOTICE_V;
async function syncContributions() {
  const u = DB.auth.currentUser;
  const fuelOn = feature('sharedStats'), detOn = feature('tires') || feature('repairs');
  if (!u || !navigator.onLine || !S.configLoaded || !(fuelOn || detOn) || !loaded.vehicles || !loaded.expenses || !loaded.settings) return;
  if (!noticeSeen()) return showShareNotice();
  const lsk = 'contrib:' + u.uid;
  let prev = {}; try { prev = JSON.parse(localStorage.getItem(lsk)) || {}; } catch (e) {}
  // Fuel averages (one record per model: the vehicle with the most km)
  if (fuelOn) {
    const want = {};
    if (sharing()) S.vehicles.forEach(v => {
      const k = modelKey(v); if (!k) return;
      const st = vehicleStats(v.id); if (!st.fillups) return;
      if (!want[k] || st.km > want[k].km) want[k] = st;
    });
    for (const k of Object.keys(prev).filter(k => !k.startsWith('d:'))) if (!want[k] && await DB.removeContribution(k)) delete prev[k];
    for (const [k, st] of Object.entries(want)) {
      const j = JSON.stringify(st);
      if (prev[k] !== j && await DB.saveContribution(k, st)) { prev[k] = j; delete statsMemo[k]; }
    }
  }
  // Tire life and repairs (one record per model, all vehicles of that model together)
  if (detOn) {
    const want = {};
    if (sharing()) S.vehicles.forEach(v => {
      const k = modelKey(v); if (!k) return;
      const d = vehicleDetails(v.id), w = want[k] || (want[k] = { tires: [], repairs: [] });
      w.tires.push(...d.tires); w.repairs.push(...d.repairs);
    });
    Object.entries(want).forEach(([k, w]) => {
      w.tires = w.tires.slice(-40); w.repairs = w.repairs.slice(-60);
      if (!w.tires.length && !w.repairs.length) delete want[k];
    });
    for (const pk of Object.keys(prev).filter(k => k.startsWith('d:'))) {
      const k = pk.slice(2); if (!want[k] && await DB.removeDetails(k)) delete prev[pk];
    }
    for (const [k, w] of Object.entries(want)) {
      const j = JSON.stringify(w);
      if (prev['d:' + k] !== j && await DB.saveDetails(k, w)) prev['d:' + k] = j;
    }
  }
  try { localStorage.setItem(lsk, JSON.stringify(prev)); } catch (e) {}
}
// Tire life (km between two tire changes on the same wheel) and repairs (name + odometer) for one vehicle
function tireHistory(vid) {
  const fits = S.expenses.filter(e => e.vehicleId === vid && e.tirePos && +e.odometer).sort((a, b) => a.odometer - b.odometer);
  const lives = [], cur = {};
  for (const e of fits) for (const p of (e.tirePos === 'both' ? ['front', 'rear'] : [e.tirePos])) {
    const prevFit = cur[p], km = prevFit ? e.odometer - prevFit.odometer : 0;
    if (prevFit && km >= 100 && km < 200000) lives.push({ p, b: prevFit.tireBrand || '', m: prevFit.tireModel || '', km });
    cur[p] = e;
  }
  return { lives, current: cur };
}
function vehicleDetails(vid) {
  const tires = tireHistory(vid).lives;
  const repairs = S.expenses.filter(e => e.vehicleId === vid && e.category === 'Repairs' && e.subcategory && +e.odometer)
    .sort((a, b) => a.odometer - b.odometer).map(e => ({ n: String(e.subcategory).slice(0, 60), km: +e.odometer, g: e.repairGroup || repairGroup(e.subcategory) }));
  return { tires, repairs };
}
let noticeOpen = false;
function showShareNotice() {
  if (noticeOpen || !$('#modal').hidden) return;
  noticeOpen = true;
  modal(`<h3 style="margin-top:0">🌍 Shared stats</h3>
    <p>To show things like <i>"riders with your bike average 4.9 L/100 km"</i>, how long tires last and common repairs,
    the app shares per vehicle model: your <b>fuel averages</b> (L/100 km, km logged, number of fill-ups),
    <b>tire life</b> (brand, model and km lasted) and <b>repairs</b> (repair name and odometer).</p>
    <p><small>Never your name, email, dates, places, prices or notes. You can turn this off any time in Settings → Sharing. <a href="privacy.html" target="_blank">Privacy policy</a></small></p>
    <div class="row"><button class="ghost" id="mno">Turn off sharing</button><button id="myes">OK, share</button></div>`, true);
  const done = on => { closeModal(); noticeOpen = false; DB.saveSettings({ shareNoticeSeen: true, shareNoticeV: NOTICE_V, shareStats: on }); };
  $('#mno').onclick = () => done(false);
  $('#myes').onclick = () => done(true);
}
// Pooled numbers for the selected vehicle's model, shown under the Home cards
const statsMemo = {};
async function renderShared() {
  const box = $('#shared'), v = current !== 'all' && S.vehicles.find(x => x.id === current), key = modelKey(v);
  if (!feature('sharedStats') || !key) { box.hidden = true; return; }
  box.hidden = false;
  const label = esc(vModelText(v) || v.name), min = +S.config.statsMin || 1;
  if (!statsMemo[key]) statsMemo[key] = navigator.onLine ? DB.getModelStats(key) : Promise.resolve(null);
  const st = await statsMemo[key];
  if (current !== v.id) return;
  const mine = vehicleStats(v.id).consumption;
  if (!st || st.error) { box.innerHTML = `<small>🌍 Riders with ${label}</small><span>${st ? `Couldn't load shared stats (${esc(st.error)}).` : 'Shared stats need internet.'}</span>`; delete statsMemo[key]; return; }
  if (st.riders < min) { box.innerHTML = `<small>🌍 Riders with ${label}</small><span>${st.riders ? `Not enough riders yet (${st.riders} of ${min}).` : 'No one has shared stats for this model yet.'}</span>`; return; }
  const avg = st.consRiders >= min && st.consumption ? consTxt(st.consumption) : '–';
  box.innerHTML = `<small>🌍 Riders with ${label}</small><b>${avg}</b>
    <small>average from ${st.consRiders} ${st.consRiders === 1 ? 'rider' : 'riders'} · ${st.riders} ${st.riders === 1 ? 'rider' : 'riders'} sharing · ${st.fillups.toLocaleString()} fill-ups in total${mine ? ` · you: ${consNum(mine)}` : ''}</small>`;
}
$('#shareStats').onchange = async e => {
  const on = e.target.checked;
  const msg = on ? 'Share your fuel, tire and repair stats anonymously again?'
    : 'Stop sharing? Your anonymous fuel, tire and repair stats are removed from the shared stats. You still see other riders\' stats.';
  if (!await confirmBox(msg, on ? 'Share' : 'Stop sharing', !on)) { e.target.checked = !on; return; }
  DB.saveSettings({ shareStats: on, shareNoticeSeen: true, shareNoticeV: NOTICE_V });
  if (!on) { const keys = new Set(S.vehicles.map(modelKey).filter(Boolean)); keys.forEach(k => { DB.removeContribution(k); DB.removeDetails(k); }); }
  S.settings.shareStats = on; scheduleContrib();
};

// ---------- Explore: shared stats for any model ----------
const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
const kmTxt = dTxt;
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
let exploreSeq = 0;
async function showExplore(type, picked) {
  const box = $('#xres'), seq = ++exploreSeq;
  const key = picked && modelKey({ type, model: { id: picked.id, model: picked.model } });
  if (!key) { box.innerHTML = '<p><small>Pick a motorcycle, scooter, car or truck model to see shared stats.</small></p>'; return; }
  if (!navigator.onLine) { box.innerHTML = '<p><small>Explore needs internet.</small></p>'; return; }
  box.innerHTML = '<p><small>Loading…</small></p>';
  const [fuel, det] = await Promise.all([feature('sharedStats') ? DB.getModelStats(key) : null,
    (feature('tires') || feature('repairs')) ? DB.getModelDetails(key) : null]);
  if (seq !== exploreSeq) return;
  const min = +S.config.statsMin || 1, cards = [`<h3 style="margin:14px 0 4px">${esc(picked.text)}</h3>`];
  if (feature('sharedStats')) {
    let body;
    if (!fuel || fuel.error) body = `<small>Couldn't load fuel stats${fuel ? ' (' + esc(fuel.error) + ')' : ''}.</small>`;
    else if (fuel.riders < min) body = '<small>No fuel stats shared for this model yet.</small>';
    else body = `<div class="xrow"><span>Average consumption</span><b>${fuel.consRiders >= min && fuel.consumption ? consTxt(fuel.consumption) : '–'}</b></div>
      <div class="xrow"><span>Riders sharing</span><b>${fuel.riders}</b></div>
      <div class="xrow"><span>Fill-ups in total</span><b>${fuel.fillups.toLocaleString()}</b></div>
      <div class="xrow"><span>Distance logged</span><b>${kmTxt(fuel.km)}</b></div>`;
    cards.push(`<div class="xcard"><h4>⛽ Fuel</h4>${body}</div>`);
  }
  const docs = det && !det.error ? det : [];
  if (feature('tires')) {
    let body;
    const all = docs.flatMap(d => d.tires.map(t => ({ ...t, rider: d })));
    if (det && det.error) body = `<small>Couldn't load tire stats (${esc(det.error)}).</small>`;
    else if (!all.length) body = '<small>No tire life shared for this model yet.</small>';
    else {
      const pos = p => { const l = all.filter(t => t.p === p); return l.length ? `${kmTxt(median(l.map(t => t.km)))} <small>(${plural(new Set(l.map(t => t.rider)).size, 'rider')})</small>` : '–'; };
      const groups = {};
      all.filter(t => t.b || t.m).forEach(t => {
        const k = norm(t.b + ' ' + t.m), g = groups[k] || (groups[k] = { name: (t.b + ' ' + t.m).trim(), kms: [], riders: new Set(), p: new Set() });
        g.kms.push(t.km); g.riders.add(t.rider); g.p.add(t.p);
      });
      const top = Object.values(groups).sort((a, b) => b.riders.size - a.riders.size || b.kms.length - a.kms.length).slice(0, 6);
      body = `<div class="xrow"><span>Front tire lasts</span><b>${pos('front')}</b></div><div class="xrow"><span>Rear tire lasts</span><b>${pos('rear')}</b></div>
        ${top.length ? `<p><small>Tires riders used (typical ${dU()}):</small></p>` + top.map(g =>
          `<div class="xrow"><span>${esc(g.name)} <small>${[...g.p].join(' & ')}</small></span><b>${kmTxt(median(g.kms))} <small>(${plural(g.riders.size, 'rider')})</small></b></div>`).join('') : ''}`;
    }
    cards.push(`<div class="xcard"><h4>🛞 Tires</h4>${body}</div>`);
  }
  if (feature('repairs')) {
    let body;
    if (det && det.error) body = `<small>Couldn't load repairs (${esc(det.error)}).</small>`;
    else {
      const groups = {};
      docs.forEach(d => d.repairs.forEach(r => {
        const k = norm(r.n); if (!k) return;
        const g = groups[k] || (groups[k] = { name: (presetOf(r.n) || {}).n || r.n, grp: r.g || repairGroup(r.n), kms: [], riders: new Set() });
        g.kms.push(r.km); g.riders.add(d);
      }));
      const top = Object.values(groups).sort((a, b) => b.riders.size - a.riders.size || b.kms.length - a.kms.length).slice(0, 30);
      const grps = [...new Set(top.map(g => g.grp))];
      body = top.length ? (grps.length > 1 ? `<div class="chips"><button type="button" class="chip on" data-rg="">All</button>${grps.map(g =>
          `<button type="button" class="chip" data-rg="${esc(g)}">${esc(g)}</button>`).join('')}</div>` : '')
        + top.map(g => `<div class="xrow" data-rgrow="${esc(g.grp)}"><span>${esc(g.name)} <small>${plural(g.riders.size, 'rider')}</small></span><b>~${kmTxt(median(g.kms))}</b></div>`).join('')
        + `<p><small>${dU()} = typical odometer reading when the repair was done.</small></p>` : '<small>No repairs shared for this model yet.</small>';
    }
    cards.push(`<div class="xcard"><h4>🔧 Common repairs</h4>${body}</div>`);
  }
  box.innerHTML = cards.join('');
  box.querySelectorAll('.chip').forEach(c => c.onclick = () => {
    box.querySelectorAll('.chip').forEach(x => x.classList.toggle('on', x === c));
    box.querySelectorAll('[data-rgrow]').forEach(r => r.hidden = !!c.dataset.rg && r.dataset.rgrow !== c.dataset.rg);
  });
}
function initExplore() {
  const f = $('#fx');
  f.type.innerHTML = ['motorcycle', 'scooter', 'car', 'truck'].map(k => `<option value="${k}">${DB.VEHICLE_TYPES[k]}</option>`).join('');
  modelPicker(f, null, p => showExplore(f.type.value, p));
  f.onsubmit = e => { e.preventDefault(); const m = f.getModel(); if (m) showExplore(f.type.value, m); };
}
// Opening Explore clears the search; with a vehicle selected it shows that vehicle's model straight away
function openExplore() {
  const v = current !== 'all' && S.vehicles.find(x => x.id === current), f = $('#fx');
  modelPicker(f, null, p => showExplore(f.type.value, p));   // empty search box every time
  $('#xres').innerHTML = '';
  if (v && v.model && ['motorcycle', 'scooter', 'car', 'truck'].includes(v.type)) {
    f.type.value = v.type;
    showExplore(v.type, { ...v.model, text: vModelText(v) });
  }
}

// ---------- Period filter ----------
let period = localStorage.getItem('period') || 'all';
function periodRange(p) {
  if (p === 'all') return [null, null];
  if (p[0] === 'y') return [p.slice(1) + '-01-01', p.slice(1) + '-12-31'];
  const d = new Date(); d.setMonth(d.getMonth() - +p.slice(1));
  return [d.toISOString().slice(0, 10), null];
}
['#period', '#hperiod'].forEach(s => $(s).onchange = e => { period = e.target.value; localStorage.setItem('period', period); refresh(); });
let hcat = '', hsub = '', hsearch = '';
$('#hsearch').oninput = e => { hsearch = e.target.value; refresh(); };
$('#hcat').onchange = e => { hcat = e.target.value; hsub = ''; refresh(); };
$('#hsub').onchange = e => { hsub = e.target.value; refresh(); };

function reminderStatus(r) {
  const odo = kmOf(r.vehicleId), out = [];
  if (r.everyKm && r.lastKm !== '' && r.lastKm != null) {
    const left = +r.lastKm + +r.everyKm - odo;
    out.push({ txt: left <= 0 ? `overdue by ${dTxt(-left)}` : `${dTxt(left)} left`, due: left <= 500 });
  }
  if (r.everyMonths && r.lastDate) {
    const d = new Date(r.lastDate); d.setMonth(d.getMonth() + +r.everyMonths);
    const days = Math.ceil((d - new Date()) / 864e5);
    out.push({ txt: days <= 0 ? `overdue by ${-days} days` : `${days} days left`, due: days <= 14 });
  }
  return out;
}

// ---------- Render ----------
function refresh() {
  $('#sync').textContent = !navigator.onLine ? (pending ? 'Offline · will sync' : 'Offline') : pending ? 'Syncing…' : 'Synced';
  if (current !== 'all' && !S.vehicles.some(v => v.id === current)) current = 'all';
  const vOpts = S.vehicles.map(v => `<option value="${v.id}">${esc(icon(v.type) + ' ' + v.name)}</option>`).join('');
  $('#veh').innerHTML = '<option value="all">All vehicles</option>' + vOpts; $('#veh').value = current;
  ['#fveh', '#rveh'].forEach(s => { const el = $(s), keep = el.value; el.innerHTML = vOpts;
    el.value = keep && S.vehicles.some(v => v.id === keep) ? keep : (current !== 'all' ? current : (S.vehicles[0] || {}).id || ''); });
  // Add uses the vehicle picked at the top; the form's own picker only shows on "All vehicles"
  if (current !== 'all' && !editing) $('#fveh').value = current;
  $('#fvehwrap').hidden = current !== 'all' && !(editing && editing.vehicleId !== current);
  renderRemPresets();

  const allEx = S.expenses.filter(inView);
  const years = [...new Set([new Date().getFullYear(), ...allEx.map(e => +String(e.date).slice(0, 4)).filter(Boolean)])].sort((a, b) => b - a);
  const pOpts = [['m1', 'Last month'], ['m3', 'Last 3 months'], ['m6', 'Last 6 months'], ['m12', 'Last 12 months'], ...years.map(y => ['y' + y, String(y)]), ['all', 'All time']];
  if (!pOpts.some(o => o[0] === period)) period = 'all';
  ['#period', '#hperiod'].forEach(s => { $(s).innerHTML = pOpts.map(([v, l]) => `<option value="${v}">${l}</option>`).join(''); $(s).value = period; });
  const [from, to] = periodRange(period);
  const ex = allEx.filter(e => (!from || e.date >= from) && (!to || e.date <= to))
    .sort((a, b) => (b.date + String(b.odometer).padStart(9, '0')).localeCompare(a.date + String(a.odometer).padStart(9, '0')));
  const pend = pendingOf(ex);
  $('#total').innerHTML = esc(money(sumOf(ex))) + (pend ? ` <small>+${pend} pending</small>` : '');
  $('#lblPerkm').textContent = 'Fuel cost per ' + dU(); $('#lblCons').textContent = 'Fuel ' + consLabel();
  $('#lblOdo').textContent = `Odometer (${dU()})`;
  $('#lblLit').textContent = galF() === 1 ? 'Liters' : 'Gallons ' + vU().slice(4);
  $('#lblPpl').textContent = galF() === 1 ? 'Price per liter' : 'Price per gallon';
  document.querySelectorAll('.lblStart').forEach(l => l.textContent = `Odometer (${dU()})`);
  $('#fr').everyKm.placeholder = 'Every ' + dU(); $('#fr').lastKm.placeholder = 'at ' + dU();
  // Distance: covered since tracking started (its odometer if set, else the first logged reading)
  const covered = vid => { const k = S.expenses.filter(e => e.vehicleId === vid && +e.odometer).map(e => +e.odometer);
    const base = trackOf(vid) || (k.length ? Math.min(...k) : 0); return Math.max(0, kmOf(vid) - base); };
  if (current === 'all') {
    const tot = S.vehicles.reduce((s, v) => s + covered(v.id), 0);
    $('#odo').textContent = tot ? dTxt(tot) : '–'; $('#odoNow').textContent = S.vehicles.length > 1 ? 'all vehicles' : '';
  } else {
    const now = kmOf(current);
    $('#odo').textContent = now ? dTxt(covered(current)) : '–'; $('#odoNow').textContent = now ? 'Odometer ' + dTxt(now) : '';
  }
  if (current === 'all') { $('#perkm').textContent = '–'; $('#cons').textContent = '–'; }
  else {
    const before = from ? allEx.filter(e => e.date < from && +e.odometer) : [];
    const kms = ex.map(e => +e.odometer).filter(Boolean), odo = kms.length ? Math.max(...kms) : 0;
    const owned = trackOf(current);
    const min = before.length ? Math.max(...before.map(e => +e.odometer)) : (kms.length ? Math.min(...kms, ...(owned ? [owned] : [])) : 0);
    const fuelCost = sumOf(ex.filter(e => e.category === 'Fuel'));
    $('#perkm').textContent = odo > min && fuelCost ? money(fuelCost / toD(odo - min), 2) : '–';
    let start = null, lit = 0, L = 0, K = 0;
    const fuel = ex.filter(e => e.category === 'Fuel' && +e.odometer);
    const prevFull = before.filter(e => e.category === 'Fuel' && e.fullTank).sort((a, b) => b.odometer - a.odometer)[0];
    if (prevFull) fuel.push(prevFull);
    fuel.sort((a, b) => a.odometer - b.odometer).forEach(f => {
      if (start === null) { if (f.fullTank) start = +f.odometer; return; }
      lit += +f.liters || 0;
      if (f.fullTank) { L += lit; K += f.odometer - start; start = +f.odometer; lit = 0; }
    });
    $('#cons').textContent = K ? consNum(L / K * 100) : '–';
  }
  const by = {}; ex.forEach(e => by[e.category] = (by[e.category] || 0) + (valOf(e) || 0));
  const max = Math.max(1, ...Object.values(by));
  $('#bycat').innerHTML = Object.entries(by).sort((a, b) => b[1] - a[1]).map(([c, v]) =>
    `<div>${esc(c)} <small style="float:right">${money(v)}</small><div class="bar"><i style="width:${v / max * 100}%"></i></div></div>`).join('') || '<small>No expenses yet.</small>';

  const rem = S.reminders.filter(inView);
  const progress = r => { const odo = kmOf(r.vehicleId); let p = 0;
    if (r.everyKm && r.lastKm != null && r.lastKm !== '') p = Math.max(p, (odo - r.lastKm) / r.everyKm);
    if (r.everyMonths && r.lastDate) { const s = new Date(r.lastDate), d = new Date(s); d.setMonth(d.getMonth() + +r.everyMonths); p = Math.max(p, (Date.now() - s) / (d - s)); }
    return p; };
  const due = rem.map(r => [r, reminderStatus(r), progress(r)]);
  $('#banner').innerHTML = !S.vehicles.length && loaded.vehicles ? '<div data-go="garage" style="cursor:pointer">Add your first vehicle under Settings → Garage.</div>'
    : !rem.length ? '<div class="red">No service reminders set. Add one under Service.</div>'
    : due.map(([r, s, p]) => `<div class="${p >= 0.95 ? 'red' : p >= 0.85 ? 'orange' : 'green'} rem" data-rem="${r.id}"><span><b>${esc(r.name)}</b>${current === 'all' ? ' · ' + esc(vName(r.vehicleId)) : ''}: ${s.map(x => x.txt).join(', ')}</span><span class="tick" aria-label="Complete">✓</span></div>`).join('');
  document.querySelectorAll('[data-rem]').forEach(el => el.onclick = () => completeService(el.dataset.rem));
  document.querySelectorAll('[data-go]').forEach(el => el.onclick = () => show('settings', el.dataset.go));

  // History filters: category and subcategory
  const catNames = [...new Set(allEx.map(e => e.category).filter(Boolean))].sort();
  if (hcat && !catNames.includes(hcat)) hcat = '';
  $('#hcat').innerHTML = '<option value="">All categories</option>' + catNames.map(c => `<option>${esc(c)}</option>`).join(''); $('#hcat').value = hcat;
  const subNames = hcat ? [...new Set(allEx.filter(e => e.category === hcat && e.subcategory).map(e => e.subcategory))].sort() : [];
  if (hsub && !subNames.includes(hsub)) hsub = '';
  $('#hsub').innerHTML = '<option value="">All subcategories</option>' + subNames.map(s => `<option>${esc(s)}</option>`).join(''); $('#hsub').value = hsub;
  $('#hsub').disabled = !hcat;
  const words = hsearch.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = e => [e.category, e.subcategory, e.note, e.shop, e.date, e.currency, e.amount, (+e.amount || 0).toLocaleString(),
    e.tireBrand, e.tireModel, vName(e.vehicleId), e.odometer].filter(x => x != null && x !== '').join(' ').toLowerCase();
  const hex = ex.filter(e => (!hcat || e.category === hcat) && (!hsub || e.subcategory === hsub) && (!words.length || words.every(w => hay(e).includes(w))));
  $('#htotal').textContent = hex.length + (hex.length === 1 ? ' entry' : ' entries') + ' · ' + money(sumOf(hex)) + (pendingOf(hex) ? ` (+${pendingOf(hex)} pending)` : '');

  // One line per entry (tap for the details); on a wide screen the same rows line up as a table
  const head = '<div class="hhead"><span></span><span>Category</span><span>Note / shop</span><span>Date</span><span>Odometer</span><span>Amount</span></div>';
  $('#list').innerHTML = hex.length ? head + hex.map(e => `<div class="hrow" data-view="${e.id}">${catIcon(e.category)}
    <span class="hc">${esc(e.category)}${e.subcategory ? ' · ' + esc(e.subcategory) : ''}${current === 'all' ? `<span class="cv">${esc(vName(e.vehicleId))}</span>` : ''}</span>
    <span class="hn">${esc(e.note || e.shop || '')}</span>
    <span class="hm"><span>${esc(e.date)}</span><span>${e.odometer ? dTxt(+e.odometer) : ''}</span>${current === 'all' ? `<span class="hv">${esc(vName(e.vehicleId))}</span>` : ''}</span>
    <span class="ha">${(+e.amount).toLocaleString()} ${esc(e.currency)}</span></div>`).join('')
    : `<small>${words.length || hcat ? 'No entries match.' : 'No expenses yet.'}</small>`;
  document.querySelectorAll('[data-view]').forEach(el => el.onclick = () => showDetails(el.dataset.view));

  $('#rlist').innerHTML = rem.map(r => `<div class="item"><button class="x" data-rdel="${r.id}">✕</button><b>${esc(r.name)}</b>
    ${current === 'all' ? '<small> · ' + esc(vName(r.vehicleId)) + '</small>' : ''}<br><small>
    ${[r.everyKm && 'every ' + dTxt(r.everyKm), r.everyMonths && 'every ' + r.everyMonths + ' months'].filter(Boolean).join(' or ')}
    · ${reminderStatus(r).map(x => x.txt).join(', ') || 'set last done to start'}</small></div>`).join('') || '<small>No reminders yet.</small>';
  document.querySelectorAll('[data-rdel]').forEach(b => b.onclick = async () => {
    if (await confirmBox('Delete this reminder?', 'Delete', true)) DB.remove('reminders', b.dataset.rdel);
  });

  // Garage: one row per vehicle (type icon + name); tap for its details
  $('#glist').innerHTML = S.vehicles.map(v => `<button type="button" class="sitem" data-vopen="${v.id}"><span class="vic">${icon(v.type)}</span>
    <span class="tx"><b>${esc(v.name)}</b>${v.model ? `<small>${esc(vModelText(v) + (v.year ? ' ' + v.year : ''))}</small>` : ''}</span></button>`).join('')
    || '<p class="hint">No vehicles yet.</p>';
  document.querySelectorAll('[data-vopen]').forEach(b => b.onclick = () => openVeh(b.dataset.vopen));
  if (vehOpen && !S.vehicles.some(v => v.id === vehOpen)) showVehList();
  const anyShare = feature('sharedStats') || feature('tires') || feature('repairs');
  $('#shareBox').hidden = !anyShare; $('#shareStats').checked = sharing();
  $('#navExplore').hidden = !(feature('explore') && anyShare);
  if ($('#navExplore').hidden && !$('#explore').hidden) show('home');
  renderShared();
  initForm();
  renderSettings();
}
// Settings menu summaries and the Units page
function renderSettings() {
  const n = S.vehicles.length, nc = cats().length, u = U();
  $('#sumGarage').textContent = n ? plural(n, 'vehicle') : 'Add your first vehicle';
  renderCategories();
  $('#sumCategories').textContent = plural(nc, 'category').replace('categorys', 'categories');
  $('#sumUnits').textContent = [dU(), consLabel(), dispCur(), { auto: 'automatic theme', dark: 'dark theme', light: 'light theme' }[u.theme] || 'automatic theme'].join(' · ');
  $('#sumReminders').textContent = S.settings.reminderEmail || 'Reminder email';
  $('#sumSharing').textContent = sharing() ? 'Sharing anonymous stats' : 'Not sharing';
  $('#sumAccount').textContent = (DB.auth.currentUser || {}).email || '';
  if (!$('#uCur').options.length) $('#uCur').innerHTML = DB.CURRENCIES.map(c => `<option>${c}</option>`).join('');
  [['#uDist', u.dist], ['#uCons', u.cons], ['#uCur', dispCur()], ['#uTheme', u.theme]].forEach(([s, v]) => { if (document.activeElement !== $(s)) $(s).value = v; });
  refreshUnitsNote();
}
const typeOpts = sel => Object.entries(DB.VEHICLE_TYPES).map(([k, l]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${l}</option>`).join('');

// ---------- Expense details pop-up ----------
function showDetails(id) {
  const e = S.expenses.find(x => x.id === id); if (!e) return;
  const row = (k, v) => v === null || v === undefined || v === '' ? '' : `<tr><td style="color:var(--muted);padding:4px 12px 4px 0;vertical-align:top">${k}</td><td>${esc(v)}</td></tr>`;
  modal(`<h3 style="margin-top:0;display:flex;align-items:center;gap:10px">${catIcon(e.category)}<span>${esc(e.category)}${e.subcategory ? ' · ' + esc(e.subcategory) : ''}</span></h3><table>
    ${row('Vehicle', vName(e.vehicleId))}${row('Date', e.date)}${row('Odometer', e.odometer ? dTxt(+e.odometer) : '')}
    ${row('Amount', (+e.amount).toLocaleString() + ' ' + e.currency)}
    ${e.currency !== dispCur() ? row('In ' + dispCur(), valOf(e) == null ? 'pending' : '≈' + money(valOf(e), 2)) : ''}
    ${row('Shop / station', e.shop)}${row(galF() === 1 ? 'Liters' : 'Volume', e.liters ? +(e.liters / galF()).toFixed(2) + ' ' + vU() : '')}
    ${row(galF() === 1 ? 'Price per liter' : 'Price per gallon', e.pricePerLiter ? +(e.pricePerLiter * galF()).toFixed(3) + ' ' + e.currency : '')}
    ${e.category === 'Fuel' ? row('Full tank', e.fullTank ? 'Yes' : 'No') : ''}
    ${e.tirePos ? row('Tire', ({ front: 'Front', rear: 'Rear', both: 'Front & rear' })[e.tirePos] + (e.tireBrand || e.tireModel ? ' · ' + [e.tireBrand, e.tireModel].filter(Boolean).join(' ') : '')) : ''}${row('Note', e.note)}</table>
    <div class="row"><button class="ghost" id="mclose">Close</button><button class="danger" id="mdel">Delete</button><button id="medit">Edit</button></div>`);
  $('#mclose').onclick = closeModal;
  $('#medit').onclick = () => { closeModal(); startEdit(id); };
  $('#mdel').onclick = async () => { closeModal(); if (await confirmBox('Delete this entry?', 'Delete', true)) DB.remove('expenses', id); };
}

// ---------- Edit an entry: the Add form, filled in ----------
let editing = null;
function startEdit(id) {
  const e = S.expenses.find(x => x.id === id); if (!e) return;
  const f = $('#f'); editing = e;
  f.reset(); fuelEdits = [];
  f.vehicleId.value = e.vehicleId; initForm();
  f.date.value = e.date || today();
  f.odometer.value = e.odometer ? Math.round(toD(e.odometer)) : '';
  if (cats().includes(e.category)) { f.category.value = e.category; lastCat = e.category; }
  onCategory();
  f.subcategory.value = e.subcategory || ''; lastSub = f.subcategory.value; showSubHint();
  f.amount.value = e.amount ?? ''; f.currency.value = e.currency || 'MKD';
  f.shop.value = e.shop || ''; f.note.value = e.note || '';
  f.liters.value = e.liters ? +(e.liters / galF()).toFixed(2) : '';
  f.pricePerLiter.value = e.pricePerLiter ? +(e.pricePerLiter * galF()).toFixed(3) : '';
  f.fullTank.checked = !!e.fullTank;
  f.tirePos.value = e.tirePos || '';
  const known = DB.TIRE_BRANDS.includes(e.tireBrand);
  f.tireBrand.value = !e.tireBrand ? '' : known ? e.tireBrand : '__other';
  f.tireBrandOther.value = known ? '' : e.tireBrand || ''; $('#tbrandOther').hidden = known || !e.tireBrand;
  f.tireModel.value = e.tireModel || '';
  f.serviceDone.value = '';
  $('#editbar').hidden = false; $('#fsave').textContent = 'Save changes';
  show('add'); window.scrollTo(0, 0);
}
function endEdit() {
  const f = $('#f'), keep = { v: f.vehicleId.value, c: f.category.value };
  editing = null; $('#editbar').hidden = true; $('#fsave').textContent = 'Save expense';
  f.reset(); fuelEdits = []; $('#tbrandOther').hidden = true; f.date.value = today();
  f.vehicleId.value = keep.v; initForm(); if (cats().includes(keep.c)) f.category.value = keep.c; onCategory();
}
$('#editCancel').onclick = () => { endEdit(); show('history'); };

// ---------- Complete a service from the banner ----------
function completeService(id) {
  const r = S.reminders.find(x => x.id === id); if (!r) return;
  const km = kmOf(r.vehicleId);
  modal(`<h3 style="margin-top:0">${esc(r.name)} done?</h3>
    <label>Date<input type="date" id="cdate" value="${today()}"></label>
    <label>Odometer (${dU()})<input type="number" id="ckm" inputmode="numeric" value="${km ? Math.round(toD(km)) : ''}"></label>
    <button id="clog">Mark done &amp; log expense</button>
    <button class="ghost" id="conly">Just mark done</button>
    <button class="ghost" id="mno">Cancel</button>`);
  $('#mno').onclick = closeModal;
  $('#conly').onclick = () => {
    DB.edit('reminders', r.id, { lastDate: $('#cdate').value || today(), lastKm: fromD($('#ckm').value) });
    closeModal();
  };
  $('#clog').onclick = () => {
    const date = $('#cdate').value || today(), odo = $('#ckm').value;
    closeModal();
    const f = $('#f');
    f.vehicleId.value = r.vehicleId; initForm();
    f.date.value = date; f.odometer.value = odo;
    if (cats().includes('Maintenance')) { f.category.value = 'Maintenance'; lastCat = 'Maintenance'; onCategory(); }
    if ([...f.subcategory.options].some(o => o.value === r.name) && !$('#subwrap').hidden) f.subcategory.value = r.name;
    else if (!f.note.value) f.note.value = r.name;
    f.serviceDone.value = r.id;
    show('add');
  };
}

// ---------- Forms ----------
const cats = () => [...new Set(S.categories.map(c => c.category))];
// A colored round icon per category; own categories get their first letter and a color of their own
const CAT_ICONS = { 'Fuel': ['⛽', 25], 'Maintenance': ['🔧', 210], 'Repairs': ['🛠️', 0], 'Parts & Accessories': ['🧩', 275],
  'Tires': ['🛞', 190], 'Riding Gear': ['🧥', 140], 'Tools': ['🧰', 330], 'Insurance & Registration': ['🛡️', 45], 'Other': ['📦', 0, '0%'] };
function catIcon(c) {
  let [ic, h, s] = CAT_ICONS[c] || [];
  if (!ic) { ic = esc(String(c || '?').trim().charAt(0).toUpperCase() || '?'); h = [...String(c)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 360, 7); }
  return `<span class="cic" style="--h:${h}${s ? ';--s:' + s : ''}">${ic}</span>`;
}
// These categories have no subcategory: the note says what it was
const NO_SUB = ['Fuel', 'Maintenance', 'Tires', 'Riding Gear', 'Tools', 'Other'];
function initForm() {
  const f = $('#f'); if (!f.date.value) f.date.value = today();
  const vid = f.vehicleId.value; f.odometer.placeholder = vid && kmOf(vid) ? 'last: ' + Math.round(toD(kmOf(vid))) : '';
  const keep = f.category.value, opts = cats().map(c => `<option>${esc(c)}</option>`).join('');
  $('#cat').innerHTML = opts + '<option value="__new">＋ Add new category…</option>';
  if (cats().includes(keep)) f.category.value = keep;
  if (!$('#cur').options.length) { $('#cur').innerHTML = DB.CURRENCIES.map(c => `<option>${c}</option>`).join(''); f.currency.value = 'MKD'; }
  const keepSvc = $('#svc').value;
  $('#svc').innerHTML = '<option value="">None</option>' + S.reminders.filter(r => r.vehicleId === vid).map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
  if (S.reminders.some(r => r.id === keepSvc && r.vehicleId === vid)) $('#svc').value = keepSvc;
  if (!$('#vtype').options.length) $('#vtype').innerHTML = typeOpts('motorcycle');
  if (document.activeElement !== $('#fe').email) $('#fe').email.value = S.settings.reminderEmail || '';
  onCategory();
}
// Tire fields: brand list + Other, model suggestions from your own tires and shared tire records
function initTireFields() {
  $('#tbrand').innerHTML = '<option value="">Brand…</option>' + DB.TIRE_BRANDS.map(b => `<option>${b}</option>`).join('') + '<option value="__other">Other…</option>';
  $('#tbrand').onchange = () => { $('#tbrandOther').hidden = $('#tbrand').value !== '__other'; tireModelOptions(); };
}
function tireModelOptions() {
  const f = $('#f'), b = f.tireBrand.value === '__other' ? f.tireBrandOther.value.trim() : f.tireBrand.value;
  const names = new Set(S.expenses.filter(e => e.tireModel && (!b || e.tireBrand === b)).map(e => e.tireModel));
  $('#tmodels').innerHTML = [...names].sort().map(n => `<option>${esc(n)}</option>`).join('');
}
// Repair presets: hint under the dropdown, and the group a repair belongs to
const presetOf = n => DB.REPAIR_PRESETS.find(p => norm(p.n) === norm(n));
const repairGroup = n => (presetOf(n) || {}).g || 'Other';
function showSubHint() {
  const p = $('#f').category.value === 'Repairs' && feature('repairs') && presetOf($('#sub').value);
  $('#subhint').textContent = p ? p.h : ''; $('#subhint').hidden = !p;
}
function onCategory() {
  const f = $('#f'), cat = f.category.value, isFuel = cat === 'Fuel';
  $('#fuel').hidden = !isFuel;
  $('#tirebox').hidden = !(cat === 'Tires' && feature('tires'));
  tireModelOptions();
  const sel = $('#sub'), keepSub = sel.value;
  const subs = [...new Set(S.categories.filter(c => c.category === cat && c.subcategory).map(c => c.subcategory))];
  const editSub = editing && editing.category === cat && editing.subcategory;
  if (editSub && !subs.includes(editSub)) subs.push(editSub);
  $('#subwrap').hidden = NO_SUB.includes(cat) && !editSub;
  if (cat === 'Repairs' && feature('repairs')) {
    // Repair presets in groups, then your own names, then names other riders added that went live
    const groups = {}, known = new Set(DB.REPAIR_PRESETS.map(p => norm(p.n)));
    DB.REPAIR_PRESETS.forEach(p => (groups[p.g] = groups[p.g] || []).push(p.n));
    const own = subs.filter(x => !known.has(norm(x)));
    const shared = liveShared('repairs').map(m => m.label).filter(x => !known.has(norm(x)) && !own.some(o => norm(o) === norm(x)));
    const og = (label, list) => list.length ? `<optgroup label="${esc(label)}">${list.map(x => `<option>${esc(x)}</option>`).join('')}</optgroup>` : '';
    sel.innerHTML = '<option value="">Choose a repair…</option>' + Object.entries(groups).map(([g, l]) => og(g, l)).join('')
      + og('Your own', own) + og('Added by riders', shared) + '<option value="__new">＋ Add your own repair…</option>';
    sel.value = [...known].includes(norm(keepSub)) || own.includes(keepSub) || shared.includes(keepSub) ? keepSub : '';
  } else {
    sel.innerHTML = '<option value="">None</option>' + subs.map(s => `<option>${esc(s)}</option>`).join('') + '<option value="__new">＋ Add new subcategory…</option>';
    sel.value = subs.includes(keepSub) ? keepSub : '';
  }
  if ($('#subwrap').hidden) sel.value = '';
  showSubHint();
  $('#nearby').hidden = !isFuel;
  if (isFuel && !$('#add').hidden) prefetchNearby();
  $('#shops').innerHTML = S.shops.filter(s => (s.type === 'station') === isFuel).map(s => `<option>${esc(s.name)}</option>`).join('');
}
function askText(title, placeholder) {
  return new Promise(res => {
    modal(`<p><b>${title}</b></p><input id="mtext" placeholder="${placeholder}" autocomplete="off">
      <div class="row"><button class="ghost" id="mno">Cancel</button><button id="myes">Add</button></div>`);
    $('#mtext').focus();
    $('#mno').onclick = () => { closeModal(); res(null); };
    $('#myes').onclick = () => { const v = $('#mtext').value.trim(); closeModal(); res(v || null); };
  });
}
let lastCat = '';
$('#cat').onchange = async () => {
  const f = $('#f');
  if (f.category.value === '__new') {
    const name = await askText('New category', 'e.g. Tolls');
    if (name) {
      DB.put('categories', slug(name), { category: name, subcategory: '' });
      if (!cats().includes(name)) S.categories.push({ category: name, subcategory: '' });
      initForm(); f.category.value = name;
    } else f.category.value = lastCat || cats()[0] || '';
  }
  lastCat = f.category.value; onCategory();
};
let lastSub = '';
$('#sub').onchange = async () => {
  const f = $('#f'), cat = f.category.value;
  if (f.subcategory.value === '__new') {
    const name = await askText(cat === 'Repairs' ? 'Your own repair name' : 'New subcategory for ' + esc(cat), cat === 'Repairs' ? 'e.g. Kickstand spring' : 'e.g. Brake pads');
    if (name) {
      DB.put('categories', slug(cat + '-' + name), { category: cat, subcategory: name });
      if (!S.categories.some(c => c.category === cat && c.subcategory === name)) S.categories.push({ category: cat, subcategory: name });
      onCategory(); f.subcategory.value = name;
    } else f.subcategory.value = lastSub;
  }
  lastSub = f.subcategory.value; showSubHint();
};
$('#fveh').onchange = initForm;
// Fuel: fill in any two of amount, liters, price per liter and the third is calculated
let fuelEdits = [];
function fuelCalc(field) {
  const f = $('#f');
  fuelEdits = [field, ...fuelEdits.filter(k => k !== field)].slice(0, 2);
  if (f.category.value !== 'Fuel' || fuelEdits.length < 2) return;
  const has = k => +f[k].value > 0;
  if (!fuelEdits.every(has)) return;
  const other = ['amount', 'liters', 'pricePerLiter'].find(k => !fuelEdits.includes(k));
  const A = +f.amount.value, L = +f.liters.value, P = +f.pricePerLiter.value;
  if (other === 'amount') f.amount.value = (L * P).toFixed(2);
  if (other === 'liters') f.liters.value = (A / P).toFixed(2);
  if (other === 'pricePerLiter') f.pricePerLiter.value = (A / L).toFixed(3);
}
['amount', 'liters', 'pricePerLiter'].forEach(k => $('#f')[k].oninput = () => fuelCalc(k));

$('#f').onsubmit = async e => {
  e.preventDefault();
  const f = e.target, x = Object.fromEntries(new FormData(f));
  if (!x.vehicleId) return alert('Add a vehicle first (Settings → Garage).');
  if (x.subcategory === '__new') x.subcategory = '';
  const isFuel = x.category === 'Fuel', amount = +x.amount, old = editing;
  if (old && !await confirmBox('Save the changes to this entry?')) return;
  const rate = navigator.onLine ? await DB.rateToMkd(x.currency, x.date) : (x.currency === 'MKD' ? 1 : null);
  const g = galF(), round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;
  const data = { vehicleId: x.vehicleId, date: x.date, odometer: fromD(x.odometer), category: x.category, subcategory: x.subcategory || '',
    amount, currency: x.currency, rate, amountMkd: rate == null ? null : Math.round(amount * rate * 100) / 100,
    shop: x.shop || '', note: x.note || '', liters: isFuel && +x.liters ? round(x.liters * g, 3) : null,
    pricePerLiter: isFuel && +x.pricePerLiter ? round(x.pricePerLiter / g, 4) : null,
    fullTank: isFuel && f.fullTank.checked };
  const dc = dispCur();
  if (old) {
    // Same amount, currency and date: keep the locked rates. Otherwise they are fetched again (later, if offline).
    const same = old.currency === x.currency && old.date === x.date && +old.amount === amount;
    if (same) Object.assign(data, { rate: old.rate ?? null, amountMkd: old.amountMkd ?? null });
    Object.assign(data, same && old.dispCur ? { dispCur: old.dispCur, dispAmt: old.dispAmt } : { dispCur: null, dispAmt: null },
      { tirePos: null, tireBrand: null, tireModel: null, repairGroup: null });
    filling.delete(old.id); [...filling].filter(k => k.startsWith('d:' + old.id)).forEach(k => filling.delete(k));
  }
  if (dc !== 'MKD' && dc !== x.currency && navigator.onLine && !data.dispCur) {
    const r = await DB.rateBetween(x.currency, dc, x.date);
    if (r != null) Object.assign(data, { dispCur: dc, dispAmt: Math.round(amount * r * 100) / 100 });
  }
  if (x.category === 'Repairs' && x.subcategory) {
    data.repairGroup = repairGroup(x.subcategory);
    if (feature('repairs') && !presetOf(x.subcategory) && !liveShared('repairs').some(m => norm(m.label) === norm(x.subcategory)))
      DB.suggestName('repairs', x.subcategory);
  }
  if (x.category === 'Tires' && feature('tires') && x.tirePos) {
    data.tirePos = x.tirePos;
    data.tireBrand = (x.tireBrand === '__other' ? (x.tireBrandOther || '').trim() : x.tireBrand || '').slice(0, 40);
    data.tireModel = (x.tireModel || '').trim().slice(0, 60);
  }
  if (old) DB.edit('expenses', old.id, data); else DB.add('expenses', data);
  if (data.shop) DB.put('shops', slug(data.shop), { name: data.shop, type: isFuel ? 'station' : 'shop' });
  if (x.subcategory && !S.categories.some(c => c.category === x.category && c.subcategory === x.subcategory))
    DB.put('categories', slug(x.category + '-' + x.subcategory), { category: x.category, subcategory: x.subcategory });
  if (x.serviceDone) DB.edit('reminders', x.serviceDone, { lastDate: x.date, lastKm: data.odometer });
  if (old) { endEdit(); show('history'); return; }
  const keep = { v: x.vehicleId, c: x.category, cur: x.currency };
  f.reset(); fuelEdits = []; $('#tbrandOther').hidden = true; f.date.value = today(); f.vehicleId.value = keep.v; f.category.value = keep.c; f.currency.value = keep.cur;
  show('home');
};

// Reminder types to pick from; "Other…" lets you type your own. You fill in when it's due.
const REM_PRESETS = { all: ['Oil change', 'Scheduled maintenance', 'Air filter change'],
  car: ['Tire rotation', 'AC filter change'], bike: ['Chain lube', 'Chain adjustment'] };
function renderRemPresets() {
  const sel = $('#rpreset'), keep = sel.value, v = S.vehicles.find(x => x.id === $('#rveh').value) || {};
  const car = ['car', 'truck'].includes(v.type), bike = ['motorcycle', 'scooter', 'bicycle'].includes(v.type);
  const list = [...REM_PRESETS.all, ...(car || !bike ? REM_PRESETS.car : []), ...(bike || !car ? REM_PRESETS.bike : [])];
  sel.innerHTML = '<option value="">Reminder type…</option>' + list.map(n => `<option>${esc(n)}</option>`).join('') + '<option value="__other">Other…</option>';
  sel.value = [...sel.options].some(o => o.value === keep) ? keep : '';
  $('#rname').hidden = sel.value !== '__other'; $('#rname').required = sel.value === '__other';
}
$('#rveh').onchange = renderRemPresets;
$('#rpreset').onchange = () => { renderRemPresets(); if (!$('#rname').hidden) $('#rname').focus(); };
$('#fr').onsubmit = e => {
  e.preventDefault(); const x = Object.fromEntries(new FormData(e.target));
  const name = (x.preset === '__other' ? x.name || '' : x.preset || '').trim(); if (!name) return;
  DB.add('reminders', { vehicleId: x.vehicleId, name, everyKm: fromD(x.everyKm), everyMonths: +x.everyMonths || null,
    lastDate: x.lastDate || null, lastKm: fromD(x.lastKm) });
  const vid = x.vehicleId; e.target.reset(); $('#rveh').value = vid; renderRemPresets();
};
$('#fv').onsubmit = async e => {
  e.preventDefault(); const x = Object.fromEntries(new FormData(e.target));
  const m = e.target.getModel();
  const startKm = fromD(x.startKm), trackKm = fromD(x.trackKm);
  if (startKm && trackKm && trackKm < startKm) return alert('Tracking can\'t start at a lower odometer than when you got it.');
  const r = await DB.add('vehicles', { name: x.name.trim(), type: x.type, year: +x.year || null, startKm, boughtDate: x.boughtDate || null,
    trackKm, trackDate: x.trackDate || null, model: m ? { id: m.id, brand: m.brand, model: m.model, custom: !!m.custom } : null });
  if (S.vehicles.length === 0) { current = r.id; localStorage.setItem('veh', current); }
  e.target.reset(); $('#vtype').innerHTML = typeOpts('motorcycle'); setTimeout(shareCustomModels, 1500); modelPicker(e.target);
  closeVehAdd();
};
$('#fe').onsubmit = async e => {
  e.preventDefault(); const email = e.target.email.value.trim(), old = S.settings.reminderEmail || '';
  if (email === old) return;
  if (await confirmBox(`Change reminder email from "${esc(old || 'none')}" to "${esc(email)}"?`)) DB.saveSettings({ reminderEmail: email });
  else e.target.email.value = old;
};

// ---------- Garage: vehicle details, add-vehicle pop-up ----------
let vehOpen = null;
const niceDate = d => d ? new Date(d + 'T12:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
function showVehList() {
  vehOpen = null; $('#vehDetail').hidden = true; $('#vehList').hidden = false; $('#sp-garage > .back').hidden = false;
}
function openVehAdd() { $('#vadd').hidden = false; $('#fv').name.focus(); }
function closeVehAdd() { $('#vadd').hidden = true; }
$('#vaddBtn').onclick = openVehAdd;
$('#vaddCancel').onclick = closeVehAdd;
$('#vadd').onclick = e => { if (e.target === $('#vadd')) closeVehAdd(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#vadd').hidden) closeVehAdd(); });
function openVeh(id) {
  const v = S.vehicles.find(x => x.id === id); if (!v) return;
  vehOpen = id; $('#vehList').hidden = true; $('#sp-garage > .back').hidden = true;
  if (current !== id) { current = id; localStorage.setItem('veh', id); refresh(); }   // the picker at the top follows
  const d = $('#vehDetail'), odo = k => k ? Math.round(toD(k)) : '';
  const info = [v.startKm || v.boughtDate ? 'Got it' + (v.startKm ? ' at ' + dTxt(v.startKm) : '') + (v.boughtDate ? ' on ' + niceDate(v.boughtDate) : '') : '',
    v.trackKm || v.trackDate ? 'tracking since' + (v.trackKm ? ' ' + dTxt(v.trackKm) : '') + (v.trackDate ? ' (' + niceDate(v.trackDate) + ')' : '') : ''].filter(Boolean).join(' · ');
  d.hidden = false;
  d.innerHTML = `<button type="button" class="back" id="vback">‹ Garage</button>
    <h3 class="vhead"><span class="vic">${icon(v.type)}</span><span>${esc(v.name)}</span></h3>
    ${info ? `<p class="hint">${esc(info)}</p>` : ''}
    <form id="fve"><label>Name<input name="name" value="${esc(v.name)}" required></label><label>Type<select name="type">${typeOpts(v.type)}</select></label>
      <label>Make & model<input name="modelSearch" placeholder="Type to search" autocomplete="off"></label><div class="mlist"></div>
      <label>Year<input type="number" name="year" inputmode="numeric" value="${v.year || ''}" placeholder="optional"></label>
      <h4>When you got it</h4>
      <div class="row"><label>Odometer (${dU()})<input type="number" name="startKm" inputmode="numeric" value="${odo(v.startKm)}"></label>
        <label>Date<input type="date" name="boughtDate" value="${esc(v.boughtDate || '')}"></label></div>
      <h4>Tracking started</h4>
      <div class="row"><label>Odometer (${dU()})<input type="number" name="trackKm" inputmode="numeric" value="${odo(v.trackKm)}"></label>
        <label>Date<input type="date" name="trackDate" value="${esc(v.trackDate || '')}"></label></div>
      <p class="hint">Distance and cost per km count from when tracking started. Leave it empty to count from your first entry.</p>
      <button>Save changes</button></form>
    <button class="danger" id="vdel" style="margin-top:24px">Delete vehicle</button>`;
  $('#vback').onclick = showVehList;
  const f = $('#fve');
  modelPicker(f, v.model ? { ...v.model, text: vModelText(v) } : null);
  f.onsubmit = async e => {
    e.preventDefault();
    const nv = { name: f.name.value.trim(), type: f.type.value, year: +f.year.value || null, startKm: fromD(f.startKm.value),
      boughtDate: f.boughtDate.value || null, trackKm: fromD(f.trackKm.value), trackDate: f.trackDate.value || null };
    if (nv.startKm && nv.trackKm && nv.trackKm < nv.startKm) return alert('Tracking can\'t start at a lower odometer than when you got it.');
    const m = f.getModel(), model = m ? { id: m.id, brand: m.brand, model: m.model, custom: !!m.custom } : null;
    const labels = { name: 'name', type: 'type', year: 'year', startKm: 'odometer when you got it', boughtDate: 'date you got it',
      trackKm: 'odometer when tracking started', trackDate: 'date tracking started' };
    const show = (k, x) => x == null || x === '' ? 'none' : /Km$/.test(k) ? dTxt(x) : k === 'type' ? DB.VEHICLE_TYPES[x] : /Date$/.test(k) ? niceDate(x) : x;
    const changes = Object.keys(labels).filter(k => (nv[k] ?? null) !== (v[k] ?? null)).map(k => `${labels[k]}: ${esc(show(k, v[k]))} → ${esc(show(k, nv[k]))}`);
    const oldTxt = vModelText(v), newTxt = m ? m.text : '';
    if (newTxt !== oldTxt) changes.push(`model: ${esc(oldTxt || 'none')} → ${esc(newTxt || 'none')}`);
    if (!changes.length) return;
    if (await confirmBox('Save these changes?<br><small>' + changes.join('<br>') + '</small>')) {
      DB.edit('vehicles', v.id, { ...nv, model }); Object.assign(v, nv, { model }); setTimeout(shareCustomModels, 1500); openVeh(v.id);
    }
  };
  $('#vdel').onclick = async () => {
    if (!await typedConfirm(v.name)) return;
    DB.writeMany([['vehicles', v.id, { deleted: true }],
      ...S.expenses.filter(x => x.vehicleId === v.id).map(x => ['expenses', x.id, { deleted: true }]),
      ...S.reminders.filter(r => r.vehicleId === v.id).map(r => ['reminders', r.id, { deleted: true }])]);
    showVehList();
  };
  window.scrollTo(0, 0);
}

// ---------- Share the app ----------
$('#shareApp').onclick = async () => {
  const url = location.origin + location.pathname.replace(/[^/]*$/, ''), text = 'I track my vehicle costs with SM Bike Expenses. Free, works offline:';
  if (navigator.share) { try { await navigator.share({ title: 'SM Bike Expenses', text, url }); } catch (e) {} return; }
  try { await navigator.clipboard.writeText(text + ' ' + url); alert('Link copied. Paste it into a message to share the app.'); }
  catch (e) { alert('Share this link: ' + url); }
};

// ---------- Nearby fuel stations from OpenStreetMap (needs internet and location) ----------
function distKm(a, b, c, d) {
  const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}
// Several public Overpass servers: if one is busy or blocked, the next one is tried
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
// Ask the servers one after another, 1.5 s apart (or straight away if one fails); the first good answer wins
function overpass(q) {
  const ctrl = new AbortController(), errs = [];
  let done = false, left = OVERPASS.length, next = 0;
  return new Promise(resolve => {
    const fail = (u, msg) => { errs.push(new URL(u).hostname + ': ' + msg); if (--left === 0 && !done) resolve({ err: errs.join('; ') }); else start(); };
    const start = () => {
      if (done || next >= OVERPASS.length) return;
      const u = OVERPASS[next++]; setTimeout(start, 1500);
      fetch(u + '?data=' + encodeURIComponent(q), { signal: ctrl.signal }).then(async r => {
        if (!r.ok) return fail(u, 'HTTP ' + r.status);
        const j = await r.json();
        if (!(j.elements || []).length && j.remark) return fail(u, String(j.remark).slice(0, 80));
        if (!done) { done = true; ctrl.abort(); resolve({ elements: j.elements || [] }); }
      }).catch(e => { if (!done) fail(u, e.message || 'network error'); });
    };
    start();
  });
}
// Stations within 30 km are downloaded once and kept on the phone; searches nearby (within 15 km, 30 days) use that list
const ST_KEY = 'stations:v2';
const stationCache = () => { try { return JSON.parse(localStorage.getItem(ST_KEY)); } catch (e) { return null; } };
const cacheFits = (c, lat, lon) => !!c && Date.now() - c.t < 30 * 864e5 && distKm(lat, lon, c.lat, c.lon) < 15;
async function fetchStations(lat, lon) {
  const r = await overpass(`[out:json][timeout:25];nwr["amenity"="fuel"](around:30000,${lat.toFixed(4)},${lon.toFixed(4)});out center 500;`);
  if (r.err) return r;
  const list = r.elements.map(el => {
    const t = el.tags || {}, la = el.lat ?? (el.center || {}).lat, lo = el.lon ?? (el.center || {}).lon;
    const brand = (t.brand || t.operator || '').trim(), name = (t.name || '').trim();
    const label = (brand && name ? (norm(name).includes(norm(brand)) ? name : `${brand} ${name}`) : brand || name || 'Fuel station').slice(0, 60);
    const street = t['addr:street'] ? t['addr:street'] + (t['addr:housenumber'] ? ' ' + t['addr:housenumber'] : '') : '';
    return { label, addr: [street, t['addr:city']].filter(Boolean).join(', '), la, lo };
  }).filter(s => s.la != null);
  const c = { lat, lon, t: Date.now(), list };
  try { localStorage.setItem(ST_KEY, JSON.stringify(c)); } catch (e) {}
  return { cache: c };
}
function nearFrom(c, lat, lon) {
  const seen = new Set();
  return c.list.map(s => ({ ...s, d: distKm(lat, lon, s.la, s.lo) })).filter(s => s.d <= 30).sort((a, b) => a.d - b.d)
    .filter(s => { const k = norm(s.label) + Math.round(s.d * 10); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 15);
}
let lastPos = null, prefetching = null, lastPrefetch = 0;
function getPos(maxAge) {
  if (lastPos && Date.now() - lastPos.t < maxAge) return Promise.resolve(lastPos);
  return new Promise((res, rej) => navigator.geolocation.getCurrentPosition(p => {
    lastPos = { lat: p.coords.latitude, lon: p.coords.longitude, t: Date.now() }; res(lastPos);
  }, rej, { timeout: 20000, maximumAge: 120000 }));
}
// On a fuel entry, quietly get the location (and the station list if needed) ahead of time,
// but only if location is already allowed, so no permission pop-up appears by surprise
async function prefetchNearby() {
  if ($('#f').category.value !== 'Fuel' || !navigator.geolocation || !navigator.permissions || prefetching || Date.now() - lastPrefetch < 120000) return;
  try { if ((await navigator.permissions.query({ name: 'geolocation' })).state !== 'granted') return; } catch (e) { return; }
  lastPrefetch = Date.now();
  prefetching = (async () => {
    const p = await getPos(120000);
    if (navigator.onLine && !cacheFits(stationCache(), p.lat, p.lon)) await fetchStations(p.lat, p.lon);
  })().catch(() => {}).finally(() => { prefetching = null; });
}
const nearTxt = km => mi() ? (km / MI).toFixed(1) + ' mi' : km < 1 ? Math.round(km * 100) * 10 + ' m' : km.toFixed(1) + ' km';
$('#nearby').onclick = async () => {
  if (!navigator.geolocation) return alert('This browser can\'t share your location. Type the station name instead.');
  let cancelled = false;
  modal('<p>📍 Finding fuel stations near you…</p><button class="ghost" id="mclose">Cancel</button>');
  $('#mclose').onclick = () => { cancelled = true; closeModal(); };
  let pos;
  try { pos = await getPos(120000); }
  catch (e) {
    if (!cancelled) { closeModal(); alert(e.code === 1 ? 'Location is blocked for this app. Allow location in your browser settings, or type the station name.' : `Couldn't get your location (${e.message || 'code ' + e.code}). Type the station name instead.`); }
    return;
  }
  if (prefetching) await prefetching;   // a lookup started in the background may be about to finish
  if (cancelled) return;
  let c = stationCache();
  if (!cacheFits(c, pos.lat, pos.lon)) {
    if (!navigator.onLine) { closeModal(); return alert('Nearby needs internet in a new area. Type the station name instead.'); }
    const r = await fetchStations(pos.lat, pos.lon);
    if (cancelled) return;
    if (r.err) { closeModal(); return alert(`Couldn't reach the station list right now. Type the station name instead.\n\n(${r.err})`); }
    c = r.cache;
  }
  const list = nearFrom(c, pos.lat, pos.lon);
  if (!list.length) { closeModal(); return alert('No fuel stations found within 30 km. Type the station name instead.'); }
  modal(`<h3 style="margin-top:0">📍 Nearby fuel stations</h3><div class="stlist">${list.map((s, i) =>
    `<button type="button" class="sitem" data-st="${i}"><span class="tx"><b>${esc(s.label)}</b><small>${esc([nearTxt(s.d), s.addr].filter(Boolean).join(' · '))}</small></span></button>`).join('')}</div>
    <button class="ghost" id="mclose">Cancel</button><p class="hint" style="margin-top:8px">Station data © OpenStreetMap contributors</p>`);
  $('#mclose').onclick = closeModal;
  document.querySelectorAll('[data-st]').forEach(b => b.onclick = () => { $('#f').shop.value = list[+b.dataset.st].label; closeModal(); });
};

// ---------- Settings → Categories: presets are locked, your own can be renamed or deleted ----------
const isPresetCat = c => Object.prototype.hasOwnProperty.call(DB.DEFAULT_CATEGORIES, c);
const presetSubs = c => c === 'Repairs' ? DB.REPAIR_PRESETS.map(p => p.n) : (DB.DEFAULT_CATEGORIES[c] || []);
const ownSubs = c => [...new Set(S.categories.filter(x => x.category === c && x.subcategory && !presetSubs(c).some(p => norm(p) === norm(x.subcategory)))
  .map(x => x.subcategory))].sort((a, b) => a.localeCompare(b));
const usedBy = (c, s) => S.expenses.filter(e => e.category === c && (s === undefined || e.subcategory === s)).length;
let catOpen = null;
function renderCategories() {
  const order = [...Object.keys(DB.DEFAULT_CATEGORIES), ...cats().filter(c => !isPresetCat(c)).sort((a, b) => a.localeCompare(b))]
    .filter(c => cats().includes(c) && !NO_SUB.includes(c));   // categories without subcategories would be a dead end here
  $('#clist').innerHTML = order.map(c => {
    const n = usedBy(c), info = [isPresetCat(c) ? '🔒 Preset' : 'Yours',
      NO_SUB.includes(c) ? 'uses the note' : plural(presetSubs(c).length + ownSubs(c).length, 'subcategory').replace('subcategorys', 'subcategories'),
      plural(n, 'expense')].join(' · ');
    return `<button type="button" class="sitem" data-cat="${esc(c)}">${catIcon(c)}<span class="tx"><b>${esc(c)}</b><small>${info}</small></span></button>`;
  }).join('');
  document.querySelectorAll('[data-cat]').forEach(b => b.onclick = () => openCat(b.dataset.cat));
  if (catOpen) { if (cats().includes(catOpen)) renderCatSubs(); else showCatList(); }
}
function showCatList() {
  catOpen = null; $('#catDetail').hidden = true; $('#catList').hidden = false; $('#sp-categories > .back').hidden = false;
}
function openCat(c) {
  catOpen = c; $('#catList').hidden = true; $('#sp-categories > .back').hidden = true;
  const d = $('#catDetail'), preset = isPresetCat(c), noSub = NO_SUB.includes(c);
  d.hidden = false;
  d.innerHTML = `<button type="button" class="back" id="cback">‹ Categories</button>
    <h3 style="display:flex;align-items:center;gap:10px">${catIcon(c)}<span>${esc(c)}</span>${preset ? '<small>🔒</small>' : ''}</h3>
    ${preset ? '<p class="hint">Preset category: it can\'t be renamed or deleted.</p>'
      : '<div class="row"><button type="button" class="ghost" id="cren">Rename</button><button type="button" class="danger" id="cdel">Delete</button></div>'}
    ${noSub ? '<p class="hint">This category has no subcategories: write what it was in the note.</p>'
      : `<h4>Subcategories</h4><div id="csubs"></div>
    <form id="fsub" class="row addrow"><input name="sub" placeholder="New subcategory" required autocomplete="off"><button>Add</button></form>`}`;
  $('#cback').onclick = showCatList;
  if (!preset) { $('#cren').onclick = () => renameCat(c); $('#cdel').onclick = () => deleteCat(c); }
  if (!noSub) {
    $('#fsub').onsubmit = e => {
      e.preventDefault(); const name = e.target.sub.value.trim(); if (!name) return;
      if ([...presetSubs(c), ...ownSubs(c)].some(s => norm(s) === norm(name))) return alert(`"${name}" is already there.`);
      DB.put('categories', slug(c + '-' + name), { category: c, subcategory: name });
      S.categories.push({ category: c, subcategory: name }); e.target.reset(); renderCatSubs();
    };
    renderCatSubs();
  }
  window.scrollTo(0, 0);
}
function renderCatSubs() {
  const c = catOpen, box = $('#csubs'); if (!box) return;
  const pre = presetSubs(c), own = ownSubs(c);
  const preHtml = !pre.length ? '' : pre.length > 6
    ? `<details><summary>${pre.length} preset ${c === 'Repairs' ? 'repairs' : 'subcategories'} 🔒</summary>${pre.map(s => `<div class="sublock">🔒 ${esc(s)}</div>`).join('')}</details>`
    : pre.map(s => `<div class="subrow"><span>${esc(s)}</span><small>🔒</small></div>`).join('');
  box.innerHTML = preHtml + own.map(s => `<div class="subrow"><span>${esc(s)} <small style="color:var(--muted)">${usedBy(c, s) ? '· ' + plural(usedBy(c, s), 'expense') : ''}</small></span>
    <button type="button" class="ghost" data-sren="${esc(s)}">Rename</button><button type="button" class="ghost" data-sdel="${esc(s)}">✕</button></div>`).join('')
    + (!pre.length && !own.length ? '<p class="hint">No subcategories yet.</p>' : '');
  box.querySelectorAll('[data-sren]').forEach(b => b.onclick = () => renameSub(c, b.dataset.sren));
  box.querySelectorAll('[data-sdel]').forEach(b => b.onclick = () => deleteSub(c, b.dataset.sdel));
}
function askValue(title, value, ok = 'Save') {
  return new Promise(res => {
    modal(`<p><b>${title}</b></p><input id="mtext" autocomplete="off">
      <div class="row"><button class="ghost" id="mno">Cancel</button><button id="myes">${ok}</button></div>`);
    $('#mtext').value = value; $('#mtext').focus();
    $('#mno').onclick = () => { closeModal(); res(null); };
    $('#myes').onclick = () => { const v = $('#mtext').value.trim(); closeModal(); res(v || null); };
  });
}
// Pick where the expenses of a deleted category / subcategory go
function askMove(msg, options) {
  return new Promise(res => {
    modal(`<p>${msg}</p><label>Move them to<select id="mmove">${options.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select></label>
      <div class="row"><button class="ghost" id="mno">Cancel</button><button class="danger" id="myes">Move &amp; delete</button></div>`);
    $('#mno').onclick = () => { closeModal(); res(null); };
    $('#myes').onclick = () => { const v = $('#mmove').value; closeModal(); res(v); };
  });
}
async function renameCat(c) {
  const to = await askValue(`Rename "${esc(c)}"`, c); if (!to || to === c) return;
  if (cats().some(x => x !== c && norm(x) === norm(to)) || isPresetCat(to)) return alert(`There is already a category called "${to}".`);
  const n = usedBy(c);
  if (!await confirmBox(`Rename "${esc(c)}" to "${esc(to)}"?${n ? ` Its ${plural(n, 'expense')} move with it.` : ''}`)) return;
  DB.writeMany([...S.categories.filter(x => x.category === c).map(x => ['categories', x.id, { category: to }]),
    ...S.expenses.filter(x => x.category === c).map(x => ['expenses', x.id, { category: to }])]);
  S.categories.forEach(x => { if (x.category === c) x.category = to; }); openCat(to);
}
async function deleteCat(c) {
  const n = usedBy(c);
  let to = null;
  if (n) {
    to = await askMove(`<b>Delete "${esc(c)}"?</b><br>It has ${plural(n, 'expense')}.`, cats().filter(x => x !== c).map(x => [x, x]));
    if (!to) return;
  } else if (!await confirmBox(`Delete the category "${esc(c)}"?`, 'Delete', true)) return;
  DB.writeMany([...S.categories.filter(x => x.category === c).map(x => ['categories', x.id, { deleted: true }]),
    ...(to ? S.expenses.filter(x => x.category === c).map(x => ['expenses', x.id, { category: to }]) : [])]);
  S.categories = S.categories.filter(x => x.category !== c); showCatList(); refresh();
}
async function renameSub(c, s) {
  const to = await askValue(`Rename "${esc(s)}"`, s); if (!to || to === s) return;
  if ([...presetSubs(c), ...ownSubs(c)].some(x => x !== s && norm(x) === norm(to))) return alert(`"${to}" is already there.`);
  const n = usedBy(c, s);
  if (!await confirmBox(`Rename "${esc(s)}" to "${esc(to)}"?${n ? ` ${plural(n, 'expense')} change with it.` : ''}`)) return;
  DB.writeMany([...S.categories.filter(x => x.category === c && x.subcategory === s).map(x => ['categories', x.id, { subcategory: to }]),
    ...S.expenses.filter(x => x.category === c && x.subcategory === s).map(x => ['expenses', x.id, { subcategory: to }])]);
  S.categories.forEach(x => { if (x.category === c && x.subcategory === s) x.subcategory = to; }); renderCatSubs();
}
async function deleteSub(c, s) {
  const n = usedBy(c, s);
  let to = null;
  if (n) {
    to = await askMove(`<b>Delete "${esc(s)}"?</b><br>${plural(n, 'expense')} use it.`,
      [['', 'No subcategory'], ...[...presetSubs(c), ...ownSubs(c)].filter(x => x !== s).map(x => [x, x])]);
    if (to === null) return;
  } else if (!await confirmBox(`Delete the subcategory "${esc(s)}"?`, 'Delete', true)) return;
  DB.writeMany([...S.categories.filter(x => x.category === c && x.subcategory === s).map(x => ['categories', x.id, { deleted: true }]),
    ...(n ? S.expenses.filter(x => x.category === c && x.subcategory === s).map(x => ['expenses', x.id, { subcategory: to }]) : [])]);
  S.categories = S.categories.filter(x => !(x.category === c && x.subcategory === s)); renderCatSubs();
}
$('#fc').onsubmit = e => {
  e.preventDefault(); const name = e.target.category.value.trim(); if (!name) return;
  if (cats().some(x => norm(x) === norm(name)) || isPresetCat(name)) return alert(`There is already a category called "${name}".`);
  DB.put('categories', slug(name), { category: name, subcategory: '' });
  S.categories.push({ category: name, subcategory: '' }); e.target.reset(); refresh();
};

// ---------- Units & display page ----------
function saveUnits(p) {
  S.settings.units = { ...U(), ...p };
  DB.saveSettings({ units: S.settings.units });
  Object.keys(statsMemo).forEach(k => delete statsMemo[k]);
  refresh(); fillDisp();
}
async function unitChange(sel, key, msg) {
  const v = sel.value, old = U()[key];
  if (v === old) return;
  if (await confirmBox(msg(v), 'Change')) saveUnits({ [key]: v }); else sel.value = old;
}
$('#uDist').onchange = e => unitChange(e.target, 'dist', v => `Show distances in <b>${v === 'mi' ? 'miles' : 'kilometers'}</b>?<br><small>Odometer and reminder fields are then typed in ${v === 'mi' ? 'miles' : 'km'} too. Your saved data doesn't change.</small>`);
$('#uCons').onchange = e => unitChange(e.target, 'cons', v => `Show fuel economy as <b>${({ l100: 'L/100 km', kml: 'km/L', mpgus: 'mpg (US)', mpguk: 'mpg (UK)' })[v]}</b>?`
  + (GAL[v] ? `<br><small>Fuel is then typed in ${v === 'mpgus' ? 'US' : 'UK'} gallons and price per gallon.</small>` : ''));
$('#uCur').onchange = e => unitChange(e.target, 'currency', v => {
  const n = S.expenses.filter(x => x.currency !== v && !(v === 'MKD' || (x.dispCur === v && x.dispAmt != null))).length;
  return `Show totals in <b>${esc(v)}</b>?<br><small>Each expense is converted once at the rate of its own date${n ? ` (${n} ${n === 1 ? 'entry' : 'entries'}, in the background; needs internet)` : ''}. The amounts you typed don't change.</small>`;
});
$('#uTheme').onchange = e => { applyTheme(e.target.value); saveUnits({ theme: e.target.value }); };

// ---------- Export / import ----------
const COLS = ['date', 'vehicle', 'odometer', 'category', 'subcategory', 'amount', 'currency', 'rate', 'amountMkd', 'dispCur', 'dispAmt', 'shop', 'note', 'liters', 'pricePerLiter', 'fullTank'];
$('#export').onclick = () => {
  const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const rows = S.expenses.map(e => COLS.map(c => q(c === 'vehicle' ? (S.vehicles.find(v => v.id === e.vehicleId) || {}).name : e[c])).join(','));
  const blob = new Blob([[COLS.join(','), ...rows].join('\n')], { type: 'text/csv' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'bike-expenses-' + today() + '.csv'; a.click();
};
function parseCsv(text) {
  const rows = [[]]; let cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { rows.at(-1).push(cell); cell = ''; }
    else if (ch === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); } else if (ch !== '\r') cell += ch;
  }
  rows.at(-1).push(cell);
  return rows.filter(r => r.some(c => c !== ''));
}
$('#import').onclick = () => {
  if (current === 'all') return alert('Pick the vehicle to import into from the switcher at the top first.');
  $('#importFile').click();
};
$('#importFile').onchange = async e => {
  const file = e.target.files[0]; if (!file) return;
  const [head, ...rows] = parseCsv(await file.text()), H = n => head.indexOf(n);
  if (H('Amount (MKD)') < 0) return alert('This is not a version 1 Expenses CSV.');
  if (!await confirmBox(`Import ${rows.length} expenses into ${esc(vName(current))}?`, 'Import')) return;
  const toDate = s => /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : (isNaN(new Date(s)) ? today() : new Date(s).toISOString().slice(0, 10));
  rows.forEach(r => DB.add('expenses', { vehicleId: current, date: toDate(r[H('Date')]), odometer: +r[H('Odometer (km)')] || null,
    category: r[H('Category')], subcategory: r[H('Subcategory')] || '', amount: +r[H('Amount')], currency: r[H('Currency')] || 'MKD',
    rate: +r[H('Rate to MKD')] || 1, amountMkd: +r[H('Amount (MKD)')] || 0, shop: r[H('Shop/Station')] || '', note: r[H('Note')] || '',
    liters: +r[H('Liters')] || null, pricePerLiter: +r[H('Price per liter')] || null, fullTank: String(r[H('Full tank')]).toUpperCase() === 'TRUE' }));
  e.target.value = ''; alert('Imported ' + rows.length + ' expenses.');
};

// ---------- Install app button ----------
// Chrome/Edge: opens the browser's install window. Safari: Add to Dock / Home Screen hint. Firefox: suggests Chrome or Edge.
(function () {
  const btn = $('#installBtn');
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (standalone) return;   // already running as an installed app
  const ua = navigator.userAgent;
  const isFirefox = /firefox/i.test(ua);
  const isIOS = /iphone|ipad|ipod/i.test(ua);
  const isSafari = /safari/i.test(ua) && !/chrome|chromium|edg|crios|fxios|android/i.test(ua);
  let deferred = window.__installPrompt || null;   // captured early in index.html
  const showIf = () => { btn.hidden = !(deferred || isSafari || isFirefox); };
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; showIf(); });
  window.addEventListener('appinstalled', () => { btn.hidden = true; deferred = null; });
  showIf();
  btn.onclick = async () => {
    if (deferred) {
      deferred.prompt();
      const r = await deferred.userChoice;
      if (r.outcome === 'accepted') btn.hidden = true;
      deferred = null; window.__installPrompt = null;
    } else if (isIOS) alert('Tap the Share button, then "Add to Home Screen".');
    else if (isSafari) alert('In the Safari menu bar choose File → Add to Dock.');
    else if (isFirefox) alert('Firefox can\'t install apps. Open this page in Chrome or Edge and press Install app.');
    else alert('Use your browser menu and choose "Install app".');
  };
})();

// ---------- Start ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
modelPicker($('#fv')); loadModels(); initTireFields(); initExplore();
// ---------- Phone back button: step back through the app; on Home, press twice to exit ----------
function goBack() {
  if (!$('#modal').hidden) { dismissModal(); return true; }
  if (!$('#vadd').hidden) { closeVehAdd(); return true; }
  if (editing) { endEdit(); show('history'); return true; }
  if (!$('#settings').hidden) {
    if (!$('#vehDetail').hidden) showVehList();
    else if (!$('#catDetail').hidden) showCatList();
    else if (!$('#smenu').hidden) show('home');
    else openSub('');
    return true;
  }
  if ($('#home').hidden) { show('home'); return true; }
  return false;
}
let exitAt = 0, toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 2000); }
history.replaceState({ root: true }, '');
history.pushState({ app: true }, '');
window.addEventListener('popstate', () => {
  if (goBack()) { history.pushState({ app: true }, ''); return; }
  if (Date.now() - exitAt < 2000) { history.back(); return; }   // second press: leave the app
  exitAt = Date.now(); toast('Press back again to exit'); history.pushState({ app: true }, '');
});
// The back bar on Settings pages sits right under the top bar
const setHdr = () => document.documentElement.style.setProperty('--hdr', $('header').offsetHeight + 'px');
window.addEventListener('resize', setHdr); setTimeout(setHdr, 0);
show('home');
