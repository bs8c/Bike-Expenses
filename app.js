const $ = s => document.querySelector(s);
const LS = { get: k => JSON.parse(localStorage.getItem(k) || 'null'), set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };
let cfg = LS.get('cfg') || {};
let data = LS.get('data') || { expenses: [], categories: [], shops: [], reminders: [], currencies: ['MKD', 'EUR', 'USD'], settings: {}, odometer: 0 };
let queue = LS.get('queue') || [];
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = n => Math.round(n).toLocaleString() + ' MKD';
const today = () => new Date().toISOString().slice(0, 10);

// ---------- Server ----------
async function api(action, payload) {
  const r = await fetch(cfg.url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: cfg.key, action, data: payload }) });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error);
  return j.result;
}

async function sync() {
  if (!cfg.url) { show('settings'); return; }
  setSync('Syncing…');
  try {
    if (queue.length) {
      const res = await api('addExpenses', { expenses: queue });
      queue = queue.filter(x => !res.saved.includes(x.id));
      LS.set('queue', queue);
    }
    data = await api('getAll');
    LS.set('data', data);
    setSync(queue.length ? queue.length + ' pending' : 'Synced');
  } catch (e) {
    setSync(queue.length ? queue.length + ' pending (offline)' : 'Offline');
  }
  initForm(); render();
}
const setSync = t => $('#sync').textContent = t;

async function online(action, payload) {
  try { await api(action, payload); await sync(); return true; }
  catch (e) { alert('Needs internet: ' + e.message); return false; }
}

// ---------- Navigation ----------
function show(id) {
  document.querySelectorAll('main section').forEach(s => s.hidden = s.id !== id);
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.s === id));
}
document.querySelectorAll('nav button').forEach(b => b.onclick = () => show(b.dataset.s));

// ---------- Data helpers ----------
function allExpenses() {
  const saved = data.expenses.map(e => ({ date: e.Date, km: +e['Odometer (km)'] || 0, cat: e.Category, sub: e.Subcategory, amt: +e.Amount, cur: e.Currency,
    mkd: +e['Amount (MKD)'], shop: e['Shop/Station'], note: e.Note, liters: +e.Liters || 0, full: e['Full tank'] === true }));
  const pending = queue.map(q => ({ date: q.date, km: +q.odometer || 0, cat: q.category, sub: q.subcategory, amt: +q.amount, cur: q.currency,
    mkd: q.currency === 'MKD' ? +q.amount : 0, shop: q.shop, note: q.note, liters: +q.liters || 0, full: q.fullTank, pending: true }));
  return [...saved, ...pending].sort((a, b) => (b.date + b.km).localeCompare(a.date + a.km));
}
const odometer = () => Math.max(0, ...allExpenses().map(e => e.km));
const categories = () => [...new Set(data.categories.map(c => c.Category))];

function reminderStatus(r, odo) {
  const out = [];
  if (r['Every km'] && r['Last done km'] !== '') {
    const left = +r['Last done km'] + +r['Every km'] - odo;
    out.push({ txt: left <= 0 ? `overdue by ${-left} km` : `${left} km left`, due: left <= 500 });
  }
  if (r['Every months'] && r['Last done date']) {
    const d = new Date(r['Last done date']); d.setMonth(d.getMonth() + +r['Every months']);
    const days = Math.ceil((d - new Date()) / 864e5);
    out.push({ txt: days <= 0 ? `overdue by ${-days} days` : `${days} days left`, due: days <= 14 });
  }
  return out;
}

// ---------- Render ----------
function render() {
  const ex = allExpenses(), odo = odometer();
  const kms = ex.map(e => e.km).filter(Boolean), minKm = kms.length ? Math.min(...kms) : 0;
  const total = ex.reduce((s, e) => s + (e.mkd || 0), 0);
  $('#total').textContent = money(total);
  $('#odo').textContent = odo ? odo.toLocaleString() + ' km' : '–';
  $('#perkm').textContent = odo > minKm ? (total / (odo - minKm)).toFixed(2) + ' MKD' : '–';

  // Fuel consumption, full tank to full tank
  let segStart = null, lit = 0, usedL = 0, usedKm = 0;
  ex.filter(e => e.cat === 'Fuel' && e.km).sort((a, b) => a.km - b.km).forEach(f => {
    if (segStart === null) { if (f.full) segStart = f.km; return; }
    lit += f.liters;
    if (f.full) { usedL += lit; usedKm += f.km - segStart; segStart = f.km; lit = 0; }
  });
  $('#cons').textContent = usedKm ? (usedL / usedKm * 100).toFixed(2) : '–';

  // By category
  const by = {};
  ex.forEach(e => by[e.cat] = (by[e.cat] || 0) + (e.mkd || 0));
  const max = Math.max(1, ...Object.values(by));
  $('#bycat').innerHTML = Object.entries(by).sort((a, b) => b[1] - a[1]).map(([c, v]) =>
    `<div>${esc(c)} <small style="float:right">${money(v)}</small><div class="bar"><i style="width:${v / max * 100}%"></i></div></div>`).join('') || '<small>No expenses yet.</small>';

  // Reminder banner
  const active = data.reminders.filter(r => r.Active);
  const due = active.map(r => [r.Name, reminderStatus(r, odo)]).filter(([, s]) => s.some(x => x.due));
  $('#banner').innerHTML = !active.length ? '<div>No service reminders set. Add one under Service.</div>'
    : due.map(([n, s]) => `<div><b>${esc(n)}</b>: ${s.map(x => x.txt).join(', ')}</div>`).join('');

  // History
  $('#list').innerHTML = ex.map(e => `<div class="item ${e.pending ? 'pending' : ''}">
    <b>${esc(e.cat)}${e.sub ? ' · ' + esc(e.sub) : ''}</b><span style="float:right">${e.amt.toLocaleString()} ${esc(e.cur)}</span><br>
    <small>${esc(e.date)}${e.km ? ' · ' + e.km.toLocaleString() + ' km' : ''}${e.shop ? ' · ' + esc(e.shop) : ''}${e.cur !== 'MKD' && e.mkd ? ' · ' + money(e.mkd) : ''}${e.pending ? ' · not synced' : ''}</small>
    ${e.note ? `<br><small>${esc(e.note)}</small>` : ''}</div>`).join('') || '<small>No expenses yet.</small>';

  // Reminders list
  $('#rlist').innerHTML = active.map(r => `<div class="item"><b>${esc(r.Name)}</b><br><small>
    ${[r['Every km'] && 'every ' + r['Every km'] + ' km', r['Every months'] && 'every ' + r['Every months'] + ' months'].filter(Boolean).join(' or ')}
    · ${reminderStatus(r, odo).map(x => x.txt).join(', ') || 'set last done to start'}</small></div>`).join('') || '<small>No reminders yet.</small>';
}

// ---------- Add expense form ----------
function initForm() {
  const f = $('#f'), cats = categories();
  if (!f.date.value) f.date.value = today();
  f.odometer.placeholder = odometer() ? 'last: ' + odometer() : '';
  const curCat = f.category.value;
  $('#cat').innerHTML = cats.map(c => `<option>${esc(c)}</option>`).join('');
  if (cats.includes(curCat)) f.category.value = curCat;
  $('#catfrom').innerHTML = $('#cat').innerHTML;
  $('#cats').innerHTML = $('#cat').innerHTML;
  const curCur = f.currency.value || 'MKD';
  $('#cur').innerHTML = data.currencies.map(c => `<option>${esc(c)}</option>`).join('');
  f.currency.value = curCur;
  $('#svc').innerHTML = '<option value="">None</option>' + data.reminders.map(r => `<option>${esc(r.Name)}</option>`).join('');
  const s = data.settings || {};
  $('#fe').email.value = s.reminderEmail || '';
  $('#fe').bike.value = s.bikeName || '';
  $('#fs').url.value = cfg.url || '';
  $('#fs').key.value = cfg.key || '';
  onCategory();
}

function onCategory() {
  const f = $('#f'), cat = f.category.value, isFuel = cat === 'Fuel';
  $('#fuel').hidden = !isFuel;
  $('#subs').innerHTML = data.categories.filter(c => c.Category === cat && c.Subcategory).map(c => `<option>${esc(c.Subcategory)}</option>`).join('');
  $('#shops').innerHTML = data.shops.filter(s => (s.Type === 'station') === isFuel).map(s => `<option>${esc(s.Name)}</option>`).join('');
}
$('#cat').onchange = onCategory;

function autoAmount() {
  const f = $('#f');
  if (f.liters.value && f.pricePerLiter.value) f.amount.value = (f.liters.value * f.pricePerLiter.value).toFixed(2);
}
$('#f').liters.oninput = autoAmount;
$('#f').pricePerLiter.oninput = autoAmount;

$('#f').onsubmit = e => {
  e.preventDefault();
  const f = e.target, x = Object.fromEntries(new FormData(f));
  x.id = Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  x.fullTank = x.category === 'Fuel' && f.fullTank.checked;
  if (x.category !== 'Fuel') { delete x.liters; delete x.pricePerLiter; }
  queue.push(x); LS.set('queue', queue);
  const keepCat = x.category;
  f.reset(); f.date.value = today(); f.category.value = keepCat;
  initForm(); render(); show('home'); sync();
};

// ---------- Other forms (need internet) ----------
$('#fc').onsubmit = async e => { e.preventDefault(); const d = Object.fromEntries(new FormData(e.target)); if (await online('addCategory', d)) e.target.reset(); };
$('#frn').onsubmit = async e => { e.preventDefault(); const d = Object.fromEntries(new FormData(e.target)); if (await online('renameCategory', d)) e.target.reset(); };
$('#fr').onsubmit = async e => { e.preventDefault(); const d = Object.fromEntries(new FormData(e.target)); if (await online('saveReminder', d)) e.target.reset(); };
$('#fe').onsubmit = async e => {
  e.preventDefault();
  await online('setSetting', { key: 'reminderEmail', value: e.target.email.value });
  await online('setSetting', { key: 'bikeName', value: e.target.bike.value });
};
$('#fs').onsubmit = e => {
  e.preventDefault();
  cfg = { url: e.target.url.value.trim(), key: e.target.key.value.trim() };
  LS.set('cfg', cfg); show('home'); sync();
};
$('#refresh').onclick = sync;

// ---------- Connect from QR link (?url=...&key=...) ----------
const qp = new URLSearchParams(location.search);
if (qp.get('url') && qp.get('key')) {
  cfg = { url: qp.get('url'), key: qp.get('key') };
  LS.set('cfg', cfg);
  history.replaceState(null, '', location.pathname);
}

// ---------- Start ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
window.addEventListener('online', sync);
initForm(); render(); show(cfg.url ? 'home' : 'settings'); sync();
