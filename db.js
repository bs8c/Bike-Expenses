import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged, deleteUser, reauthenticateWithPopup } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, setDoc, updateDoc,
  onSnapshot, writeBatch, query, where, serverTimestamp, Timestamp, getDoc, getDocs, increment,
  deleteDoc, getAggregateFromServer, count, average, sum, limit } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

const firebaseConfig = {
  apiKey: 'AIzaSyCOLM3lUZmv2WN5aC_yjAFvP9-GKtz6H0A',
  authDomain: 'sm-bike-expenses.firebaseapp.com',
  projectId: 'sm-bike-expenses',
  storageBucket: 'sm-bike-expenses.firebasestorage.app',
  messagingSenderId: '560292176982',
  appId: '1:560292176982:web:2c73872cef95f0fcaf47f7'
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
const db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
export { db };

export const signIn = () => signInWithPopup(auth, new GoogleAuthProvider());
export const onUser = cb => onAuthStateChanged(auth, cb);

const uid = () => auth.currentUser.uid;
const col = name => collection(db, 'users', uid(), name);
const ref = (name, id) => doc(db, 'users', uid(), name, id);

// ---------- Local copy + incremental sync ----------
// The phone keeps its own copy of the data and only downloads entries changed since the last sync.
// Every write stamps updatedAt; deletes are "soft" (deleted: true) so other devices see them too.
const NAMES = ['vehicles', 'expenses', 'categories', 'reminders', 'shops'];
const lsKey = (name, u = uid()) => `sync2:${u}:${name}`;
function loadLocal(name) {
  try { return JSON.parse(localStorage.getItem(lsKey(name))) || { since: null, docs: {} }; }
  catch (e) { return { since: null, docs: {} }; }
}
function saveLocal(name, st) {
  try { localStorage.setItem(lsKey(name), JSON.stringify(st)); } catch (e) { console.warn('Local copy could not be saved', e); }
}
export function clearLocal() {
  const u = auth.currentUser && auth.currentUser.uid; if (!u) return;
  NAMES.forEach(n => localStorage.removeItem(lsKey(n, u)));
}
export const logOut = () => { clearLocal(); return signOut(auth); };

const newer = (ts, since) => !since || ts.seconds > since[0] || (ts.seconds === since[0] && ts.nanoseconds > since[1]);
const backfilled = new Set();
function backfill(name, refs) {
  // One-time upgrade of older entries that have no updatedAt yet
  if (backfilled.has(name)) return; backfilled.add(name);
  for (let i = 0; i < refs.length; i += 400) {
    const b = writeBatch(db);
    refs.slice(i, i + 400).forEach(r => b.update(r, { updatedAt: serverTimestamp(), deleted: false }));
    b.commit().catch(e => console.warn(e));
  }
}

// Calls cb(name, list, fromCache, hasPending) with the full local list whenever anything changes (works offline)
export function watch(cb) {
  const stops = NAMES.map(name => {
    const st = loadLocal(name);
    const list = () => Object.entries(st.docs).filter(([, d]) => !d.deleted).map(([id, d]) => ({ id, ...d }));
    cb(name, list(), true, false);
    const q = st.since ? query(col(name), where('updatedAt', '>', new Timestamp(st.since[0], st.since[1]))) : col(name);
    return onSnapshot(q, { includeMetadataChanges: true }, snap => {
      const fromCache = snap.metadata.fromCache, missing = [];
      snap.docs.forEach(d => {
        const data = d.data({ serverTimestamps: 'estimate' }), ts = data.updatedAt;
        delete data.updatedAt;
        st.docs[d.id] = data;
        if (d.metadata.hasPendingWrites || fromCache) return;
        if (ts) { if (newer(ts, st.since)) st.since = [ts.seconds, ts.nanoseconds]; }
        else missing.push(d.ref);
      });
      saveLocal(name, st);
      if (missing.length) backfill(name, missing);
      cb(name, list(), fromCache, snap.metadata.hasPendingWrites);
    });
  });
  stops.push(onSnapshot(doc(db, 'users', uid()), s => cb('settings', s.data() || {}, false, false)));
  return () => stops.forEach(s => s());
}

// ---------- Writes (return at once, also offline; Firestore syncs them later) ----------
const stamp = () => ({ updatedAt: serverTimestamp() });
const warn = e => console.warn(e);
export function add(name, data) {
  const r = doc(col(name));
  setDoc(r, { ...data, createdAt: Date.now(), deleted: false, ...stamp() }).catch(warn);
  return r;
}
export const put = (name, id, data) => setDoc(ref(name, id), { ...data, deleted: false, ...stamp() }, { merge: true }).catch(warn);
export const edit = (name, id, data) => updateDoc(ref(name, id), { ...data, ...stamp() }).catch(warn);
export const remove = (name, id) => edit(name, id, { deleted: true });
export const saveSettings = data => setDoc(doc(db, 'users', uid()), data, { merge: true }).catch(warn);

// Update many entries at once: items = [[collection, id, changes], ...]
export function writeMany(items) {
  for (let i = 0; i < items.length; i += 400) {
    const b = writeBatch(db);
    items.slice(i, i + 400).forEach(([n, id, data]) => b.update(ref(n, id), { ...data, ...stamp() }));
    b.commit().catch(warn);
  }
}

// ---------- Shared: app settings (feature switches) and the New names list ----------
// config/app is set from the admin page: { features: { tires, sharedStats }, approvalMode: 'auto' | 'manual', threshold: 5 }
export function watchConfig(cb) {
  return onSnapshot(doc(db, 'config', 'app'), s => cb(s.data() || {}), () => cb({}));
}

// Live and pending names riders added, cached on the phone for 12 hours to keep reads low
const NAMES_CACHE = 'sharedNames:v1';
export async function loadSharedNames(force = false) {
  if (!force) {
    try { const c = JSON.parse(localStorage.getItem(NAMES_CACHE)); if (c && Date.now() - c.at < 12 * 3600e3) return c.list; } catch (e) {}
  }
  try {
    const snap = await getDocs(query(collection(db, 'names'), where('status', 'in', ['live', 'pending'])));
    const list = snap.docs.map(d => { const x = d.data(); return { id: d.id, text: x.text, list: x.list, status: x.status, riderCount: x.riderCount || 0 }; });
    try { localStorage.setItem(NAMES_CACHE, JSON.stringify({ at: Date.now(), list })); } catch (e) {}
    return list;
  } catch (e) { console.warn(e); return []; }
}

// Counts this rider once for a custom model name ("Not listed?") in the shared New names list
const keyOf = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);
export async function suggestName(list, text) {
  text = String(text || '').trim().slice(0, 80);
  const key = keyOf(text);
  if (!key || !list || !navigator.onLine) return false;
  const id = (list === 'cars.json' ? 'car-' : list === 'repairs' ? 'rep-' : 'moto-') + key;
  const nRef = doc(db, 'names', id), rRef = doc(db, 'names', id, 'riders', uid());
  try {
    const [n, r] = await Promise.all([getDoc(nRef), getDoc(rRef)]);
    if (r.exists()) return true;
    const b = writeBatch(db);
    b.set(rRef, { at: serverTimestamp() });
    if (n.exists()) b.update(nRef, { riderCount: increment(1) });
    else b.set(nRef, { type: list === 'repairs' ? 'repair' : 'vehicle', text, key, list, status: 'pending', riderCount: 1, createdAt: serverTimestamp(), createdBy: uid() });
    await b.commit();
    return true;
  } catch (e) { console.warn('Could not share the new name', e); return false; }
}

// ---------- Shared stats: anonymous averages per vehicle model ----------
// Each rider has at most one record per model: { consumption (L/100 km, optional), km, fillups }. No names, dates, places or prices.
const ok = () => true, fail = e => { console.warn(e); return false; };
export const saveContribution = (key, data) =>
  setDoc(doc(db, 'modelStats', key, 'riders', uid()), { ...data, updatedAt: serverTimestamp() }).then(ok, fail);
export const removeContribution = key => deleteDoc(doc(db, 'modelStats', key, 'riders', uid())).then(ok, fail);

// Pooled numbers for one model, cached on the phone for 6 hours (each lookup costs about 2 reads)
const STATS_CACHE = 'modelStats:v1:';
export async function getModelStats(key, force = false) {
  if (!force) {
    try { const c = JSON.parse(localStorage.getItem(STATS_CACHE + key)); if (c && Date.now() - c.at < 6 * 3600e3) return c.s; } catch (e) {}
  }
  try {
    const all = collection(db, 'modelStats', key, 'riders');
    const [a, b] = await Promise.all([
      getAggregateFromServer(all, { riders: count(), fillups: sum('fillups'), km: sum('km') }),
      getAggregateFromServer(query(all, where('consumption', '>', 0)), { n: count(), avg: average('consumption') })]);
    const s = { riders: a.data().riders, fillups: a.data().fillups || 0, km: a.data().km || 0, consRiders: b.data().n, consumption: b.data().avg };
    try { localStorage.setItem(STATS_CACHE + key, JSON.stringify({ at: Date.now(), s })); } catch (e) {}
    return s;
  } catch (e) { console.warn(e); return { error: e.code || e.message || 'unknown error' }; }
}

// Tire life and repairs per model: one record per rider, { tires: [{p, b, m, km}], repairs: [{n, km}] }
export const saveDetails = (key, data) =>
  setDoc(doc(db, 'modelStats', key, 'details', uid()), { ...data, updatedAt: serverTimestamp() }).then(ok, fail);
export const removeDetails = key => deleteDoc(doc(db, 'modelStats', key, 'details', uid())).then(ok, fail);
// All riders' tire and repair records for one model (up to 300), cached on the phone for 6 hours
const DET_CACHE = 'modelDetails:v1:';
export async function getModelDetails(key, force = false) {
  if (!force) {
    try { const c = JSON.parse(localStorage.getItem(DET_CACHE + key)); if (c && Date.now() - c.at < 6 * 3600e3) return c.list; } catch (e) {}
  }
  try {
    const snap = await getDocs(query(collection(db, 'modelStats', key, 'details'), limit(300)));
    const list = snap.docs.map(d => { const x = d.data(); return { tires: x.tires || [], repairs: x.repairs || [] }; });
    try { localStorage.setItem(DET_CACHE + key, JSON.stringify({ at: Date.now(), list })); } catch (e) {}
    return list;
  } catch (e) { console.warn(e); return { error: e.code || e.message || 'unknown error' }; }
}

// ---------- Delete my account and data (right to erasure) ----------
// Erases every entry for real (not just hidden), this rider's shared records, then the sign-in account itself
export async function deleteAllMyData(modelKeys = []) {
  const u = uid();
  for (const name of NAMES) {
    const snap = await getDocs(col(name));
    for (let i = 0; i < snap.docs.length; i += 400) {
      const b = writeBatch(db); snap.docs.slice(i, i + 400).forEach(d => b.delete(d.ref)); await b.commit();
    }
  }
  for (const k of modelKeys) {
    await deleteDoc(doc(db, 'modelStats', k, 'riders', u)).catch(() => {});
    await deleteDoc(doc(db, 'modelStats', k, 'details', u)).catch(() => {});
  }
  await deleteDoc(doc(db, 'users', u)).catch(() => {});
  clearLocal();
  try { await deleteUser(auth.currentUser); }
  catch (e) {
    if (e.code !== 'auth/requires-recent-login') throw e;
    await reauthenticateWithPopup(auth.currentUser, new GoogleAuthProvider());
    await deleteUser(auth.currentUser);
  }
}

// Exchange rate between two currencies on a date; null when offline (filled in later).
// One download per currency and date gives the rates to every other currency, so it is cached.
const rateFiles = {};
function rateFile(from, date) {
  const c = from.toLowerCase(), k = c + '|' + date;
  if (!rateFiles[k]) rateFiles[k] = (async () => {
    const urls = [
      `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${date}/v1/currencies/${c}.json`,
      `https://${date}.currency-api.pages.dev/v1/currencies/${c}.json`,
      `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${c}.json`
    ];
    for (const u of urls) {
      try { const r = await fetch(u); if (r.ok) return (await r.json())[c]; } catch (e) {}
    }
    delete rateFiles[k]; return null;
  })();
  return rateFiles[k];
}
export async function rateBetween(from, to, date) {
  if (!from || !to || from === to) return 1;
  const f = await rateFile(from, date);
  const r = f && f[to.toLowerCase()];
  return r ? +r : null;
}
export const rateToMkd = (cur, date) => rateBetween(cur, 'MKD', date);

export const CURRENCIES = ('MKD EUR USD GBP CHF RSD BGN ALL BAM HUF RON CZK PLN TRY SEK NOK DKK ISK UAH MDL GEL AMD AZN BYN RUB KZT UZS KGS TJS TMT ' +
  'CAD MXN BRL ARS CLP COP PEN UYU PYG BOB VES CRC GTQ HNL NIO PAB DOP JMD TTD BBD BSD BZD HTG CUP XCD AWG ANG SRD GYD KYD BMD ' +
  'CNY JPY KRW HKD TWD SGD MYR THB IDR PHP VND INR PKR BDT LKR NPR MMK KHR LAK MNT BND MVR BTN AFN IRR IQD ' +
  'AED SAR QAR KWD BHD OMR JOD ILS LBP SYP YER EGP MAD DZD TND LYD ' +
  'ZAR NGN KES GHS ETB TZS UGX RWF BIF XOF XAF ZMW MWK MZN AOA NAD BWP SZL LSL MGA MUR SCR SOS SDG SSP ERN DJF CDF GMD GNF SLE LRD CVE STN KMF MRU ' +
  'AUD NZD FJD PGK WST TOP VUV SBD XPF').split(' ');

// Common repairs: group, name, hint. Riders pick these so shared stats group well; their own names still work.
export const REPAIR_PRESETS = [
  ['Engine', 'Oil leak', 'Leaking gaskets or seals, oil spots under the bike'],
  ['Engine', 'Valve clearance adjustment', 'Shims or adjusters set back to spec'],
  ['Engine', 'Head gasket', 'Coolant or oil mixing, white smoke, overheating'],
  ['Engine', 'Timing chain / tensioner', 'Rattle at idle or cold start'],
  ['Engine', 'Spark plugs / ignition coil', 'Misfires, rough idle, hard starting'],
  ['Engine', 'Starter motor / clutch', 'Clicks or spins without turning the engine'],
  ['Engine', 'Piston / rings / cylinder', 'Oil burning, blue smoke, low compression'],
  ['Drivetrain', 'Chain & sprockets', 'Stretched chain, hooked or worn teeth'],
  ['Drivetrain', 'Clutch cable', 'Frayed, sticking or snapped cable'],
  ['Drivetrain', 'Clutch plates / springs', 'Slipping under power, high biting point'],
  ['Drivetrain', 'Gearbox / shifting', 'Missed gears, false neutrals, hard shifting'],
  ['Drivetrain', 'Final drive / shaft / belt', 'Shaft drive oil leaks, worn belt, noisy final drive'],
  ['Brakes', 'Brake pads', 'Pads worn down, squeal or grinding'],
  ['Brakes', 'Brake discs', 'Warped or worn discs, pulsing lever'],
  ['Brakes', 'Brake caliper', 'Stuck pistons, dragging brake, leaking seals'],
  ['Brakes', 'Brake fluid / lines', 'Spongy lever, fluid change, new hoses'],
  ['Brakes', 'ABS sensor / unit', 'ABS warning light, faulty sensor or pump'],
  ['Electrical', 'Battery', 'Weak or dead battery, slow cranking'],
  ['Electrical', 'Regulator / rectifier', 'Battery not charging, overcharging, dimming lights'],
  ['Electrical', 'Stator / alternator', 'No charging even with a good regulator'],
  ['Electrical', 'Wiring / connectors', 'Corroded plugs, chafed or broken wires'],
  ['Electrical', 'Lights / bulbs', 'Headlight, indicator or tail light failure'],
  ['Electrical', 'Fuses / relays', 'Blown fuses, failed starter or fan relay'],
  ['Electrical', 'Sensors / ECU', 'Engine warning light, faulty sensor or control unit'],
  ['Electrical', 'Dashboard / instruments', 'Speedo, gauges or display not working'],
  ['Suspension', 'Fork seals', 'Oil on the fork tubes, bouncy front'],
  ['Suspension', 'Fork service / springs', 'Oil change, new springs or cartridges'],
  ['Suspension', 'Rear shock', 'Leaking or worn shock, wallowing rear'],
  ['Suspension', 'Steering head bearings', 'Notchy steering, clunk when braking'],
  ['Suspension', 'Wheel bearings', 'Play in the wheel, rumbling noise'],
  ['Suspension', 'Swingarm / linkage bearings', 'Play or squeaks at the rear'],
  ['Cooling', 'Radiator / coolant leak', 'Coolant loss, leaking radiator or hoses'],
  ['Cooling', 'Water pump', 'Leak from the weep hole, overheating'],
  ['Cooling', 'Thermostat', 'Overheating or engine never warms up'],
  ['Cooling', 'Cooling fan', 'Fan not switching on, overheating in traffic'],
  ['Fuel & air', 'Fuel pump / filter', 'Stalling, cutting out, weak pump'],
  ['Fuel & air', 'Injectors / carburettor', 'Rough running, cleaning or rebuild'],
  ['Fuel & air', 'Throttle body / cable', 'Sticky throttle, idle problems'],
  ['Fuel & air', 'Exhaust', 'Leaks, cracked headers, rusted silencer'],
  ['Body & controls', 'Levers / mirrors / controls', 'Broken after a drop, worn switches'],
  ['Body & controls', 'Fairing / panels', 'Cracked plastics, broken mounts'],
  ['Body & controls', 'Lock / ignition switch', 'Key not turning, intermittent power'],
  ['Body & controls', 'Seat / luggage mounts', 'Torn seat, broken racks or mounts']
].map(([g, n, h]) => ({ g, n, h }));

export const TIRE_BRANDS = ['Michelin', 'Pirelli', 'Metzeler', 'Bridgestone', 'Continental', 'Dunlop', 'Avon', 'Heidenau', 'Mitas',
  'Shinko', 'Kenda', 'Maxxis', 'Anlas', 'IRC', 'Goodyear', 'Hankook', 'Nokian', 'Yokohama', 'Kumho', 'Toyo', 'Falken', 'Nexen',
  'Firestone', 'BFGoodrich', 'Vredestein', 'Sava', 'Tigar'];

export const VEHICLE_TYPES = { motorcycle: '🏍️ Motorcycle', car: '🚗 Car', truck: '🚚 Truck', scooter: '🛵 Scooter', bicycle: '🚲 Bicycle', other: '🚙 Other' };

export const DEFAULT_CATEGORIES = {
  'Fuel': [], 'Maintenance': ['Oil change', 'Chain lube', 'Air filter'], 'Repairs': [], 'Parts & Accessories': [],
  'Tires': [], 'Riding Gear': [], 'Insurance & Registration': ['Insurance', 'Registration'], 'Other': []
};
