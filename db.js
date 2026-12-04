import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, setDoc, addDoc, updateDoc, deleteDoc,
  onSnapshot, writeBatch, getDocs, query, where } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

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

export const signIn = () => signInWithPopup(auth, new GoogleAuthProvider());
export const logOut = () => signOut(auth);
export const onUser = cb => onAuthStateChanged(auth, cb);

const uid = () => auth.currentUser.uid;
const col = name => collection(db, 'users', uid(), name);
const ref = (name, id) => doc(db, 'users', uid(), name, id);

// Live data: calls cb(name, list, fromCache, hasPending) whenever anything changes (works offline)
export function watch(cb) {
  const stops = ['vehicles', 'expenses', 'categories', 'reminders', 'shops'].map(name =>
    onSnapshot(col(name), { includeMetadataChanges: true }, snap =>
      cb(name, snap.docs.map(d => ({ id: d.id, ...d.data() })), snap.metadata.fromCache, snap.metadata.hasPendingWrites)));
  stops.push(onSnapshot(doc(db, 'users', uid()), s => cb('settings', s.data() || {}, false, false)));
  return () => stops.forEach(s => s());
}

// Writes return at once offline; Firestore syncs them later
export const add = (name, data) => addDoc(col(name), { ...data, createdAt: Date.now() });
export const put = (name, id, data) => setDoc(ref(name, id), data, { merge: true });
export const edit = (name, id, data) => updateDoc(ref(name, id), data);
export const remove = (name, id) => deleteDoc(ref(name, id));
export const saveSettings = data => setDoc(doc(db, 'users', uid()), data, { merge: true });

// Delete a vehicle with all its expenses and reminders
export async function removeVehicle(vehicleId) {
  const batch = writeBatch(db);
  for (const name of ['expenses', 'reminders']) {
    const snap = await getDocs(query(col(name), where('vehicleId', '==', vehicleId)));
    snap.forEach(d => batch.delete(d.ref));
  }
  batch.delete(ref('vehicles', vehicleId));
  await batch.commit();
}

// Rename a category on the category list and on all expenses
export async function renameCategory(from, to) {
  const batch = writeBatch(db);
  for (const name of ['categories', 'expenses']) {
    const snap = await getDocs(query(col(name), where('category', '==', from)));
    snap.forEach(d => batch.update(d.ref, { category: to }));
  }
  await batch.commit();
}

// Exchange rate to MKD for a date; null when offline (filled in later)
export async function rateToMkd(cur, date) {
  if (cur === 'MKD') return 1;
  const c = cur.toLowerCase();
  const urls = [
    `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${date}/v1/currencies/${c}.json`,
    `https://${date}.currency-api.pages.dev/v1/currencies/${c}.json`,
    `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${c}.json`
  ];
  for (const u of urls) {
    try { const r = await fetch(u); if (r.ok) return (await r.json())[c].mkd; } catch (e) {}
  }
  return null;
}

export const CURRENCIES = ('MKD EUR USD GBP CHF RSD BGN ALL BAM HUF RON CZK PLN TRY SEK NOK DKK ISK UAH MDL GEL AMD AZN BYN RUB KZT UZS KGS TJS TMT ' +
  'CAD MXN BRL ARS CLP COP PEN UYU PYG BOB VES CRC GTQ HNL NIO PAB DOP JMD TTD BBD BSD BZD HTG CUP XCD AWG ANG SRD GYD KYD BMD ' +
  'CNY JPY KRW HKD TWD SGD MYR THB IDR PHP VND INR PKR BDT LKR NPR MMK KHR LAK MNT BND MVR BTN AFN IRR IQD ' +
  'AED SAR QAR KWD BHD OMR JOD ILS LBP SYP YER EGP MAD DZD TND LYD ' +
  'ZAR NGN KES GHS ETB TZS UGX RWF BIF XOF XAF ZMW MWK MZN AOA NAD BWP SZL LSL MGA MUR SCR SOS SDG SSP ERN DJF CDF GMD GNF SLE LRD CVE STN KMF MRU ' +
  'AUD NZD FJD PGK WST TOP VUV SBD XPF').split(' ');

export const VEHICLE_TYPES = { motorcycle: '🏍️ Motorcycle', car: '🚗 Car', truck: '🚚 Truck', scooter: '🛵 Scooter', bicycle: '🚲 Bicycle', other: '🚙 Other' };

export const DEFAULT_CATEGORIES = {
  'Fuel': [], 'Maintenance': ['Oil change', 'Chain lube', 'Air filter'], 'Repairs': [], 'Parts & Accessories': [],
  'Tires': [], 'Riding Gear': [], 'Insurance & Registration': ['Insurance', 'Registration'], 'Other': []
};
