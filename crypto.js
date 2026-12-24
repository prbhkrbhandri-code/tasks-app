// Encryption for the task list. Everything runs in the browser with Web Crypto.
//
// One random data key (AES-GCM, 256 bit) encrypts the list. The data key is stored only
// "wrapped" (encrypted) by key-encryption keys:
//   - passkey: derived from the WebAuthn PRF extension. The phone releases it only after a
//     fingerprint, face or screen-lock check.
//   - recovery: derived from a recovery phrase with PBKDF2.
// Nothing that can open the list is ever sent anywhere.

const subtle = crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

export const utf8e = (s) => te.encode(s);
export const utf8d = (b) => td.decode(b);

export function rand(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function b64e(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function b64d(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const b64ue = (bytes) => b64e(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function b64ud(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  return b64d(s + "===".slice((s.length + 3) % 4));
}

const AAD = utf8e("tasks-v1");

// ---- data key -------------------------------------------------------------------------

export function newDataKey() {
  return subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

export async function encryptJSON(key, value) {
  const iv = rand(12);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, utf8e(JSON.stringify(value)));
  return { iv: b64e(iv), ct: b64e(ct) };
}

export async function decryptJSON(key, box) {
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: b64d(box.iv), additionalData: AAD }, key, b64d(box.ct));
  return JSON.parse(utf8d(pt));
}

async function wrap(dataKey, kek) {
  const raw = await subtle.exportKey("raw", dataKey);
  const iv = rand(12);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, kek, raw);
  return { iv: b64e(iv), wrapped: b64e(ct) };
}

async function unwrap(w, kek) {
  const raw = await subtle.decrypt({ name: "AES-GCM", iv: b64d(w.iv), additionalData: AAD }, kek, b64d(w.wrapped));
  return subtle.importKey("raw", raw, "AES-GCM", true, ["encrypt", "decrypt"]);
}

// ---- recovery phrase ------------------------------------------------------------------

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32: no I, L, O, U
const PBKDF2_ITERATIONS = 600000;

// 25 characters of base32 = 125 bits, shown as five groups of five.
export function newPhrase() {
  const bytes = rand(25);
  let s = "";
  for (const b of bytes) s += ALPHABET[b & 31];
  return s.match(/.{5}/g).join("-");
}

export function normPhrase(p) {
  return p.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

async function phraseKek(phrase, salt, iterations) {
  const base = await subtle.importKey("raw", utf8e(normPhrase(phrase)), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function recoveryWrap(dataKey, phrase) {
  const salt = rand(16);
  const kek = await phraseKek(phrase, salt, PBKDF2_ITERATIONS);
  return { type: "recovery", salt: b64e(salt), iterations: PBKDF2_ITERATIONS, ...(await wrap(dataKey, kek)), created: today() };
}

export async function unlockWithPhrase(wraps, phrase) {
  for (const w of wraps.filter((w) => w.type === "recovery")) {
    try {
      const kek = await phraseKek(phrase, b64d(w.salt), w.iterations);
      return await unwrap(w, kek);
    } catch (_) {
      /* wrong phrase for this wrap */
    }
  }
  throw new Error("That recovery phrase does not open this list.");
}

// ---- passkey (fingerprint / face) -----------------------------------------------------

async function prfKek(prfBytes) {
  const base = await subtle.importKey("raw", prfBytes, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8e("tasks-v1 passkey") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export function passkeysAvailable() {
  return !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create);
}

async function evalPrf(byCredential) {
  const allow = Object.keys(byCredential).map((id) => ({ type: "public-key", id: b64ud(id) }));
  const evalByCredential = {};
  for (const [id, salt] of Object.entries(byCredential)) evalByCredential[id] = { first: b64d(salt) };
  const a = await navigator.credentials.get({
    publicKey: {
      challenge: rand(32),
      allowCredentials: allow,
      userVerification: "required",
      timeout: 120000,
      extensions: { prf: { evalByCredential } },
    },
  });
  const res = a.getClientExtensionResults();
  const first = res && res.prf && res.prf.results && res.prf.results.first;
  if (!first) throw new Error("This phone's passkey did not return an encryption key. Use the recovery phrase.");
  return { credentialId: b64ue(new Uint8Array(a.rawId)), prf: new Uint8Array(first) };
}

// Makes a new passkey on this phone and returns a wrap of the data key for it.
export async function addPasskey(dataKey, label) {
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { name: "Tasks" },
      user: { id: rand(16), name: "tasks", displayName: "Tasks" },
      challenge: rand(32),
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      timeout: 120000,
      extensions: { prf: {} },
    },
  });
  const ext = cred.getClientExtensionResults();
  if (!ext.prf || ext.prf.enabled === false) {
    throw new Error("This phone's passkey provider can't make encryption keys. Update Chrome and Google Play services, or use Google Password Manager for passkeys.");
  }
  const credentialId = b64ue(new Uint8Array(cred.rawId));
  const prfSalt = b64e(rand(32));
  const { prf } = await evalPrf({ [credentialId]: prfSalt });
  const kek = await prfKek(prf);
  return { type: "passkey", credentialId, prfSalt, label, ...(await wrap(dataKey, kek)), created: today() };
}

export async function unlockWithPasskey(wraps) {
  const pk = wraps.filter((w) => w.type === "passkey");
  if (!pk.length) throw new Error("No fingerprint key is set up for this list. Use the recovery phrase.");
  const byCredential = {};
  for (const w of pk) byCredential[w.credentialId] = w.prfSalt;
  const { credentialId, prf } = await evalPrf(byCredential);
  const w = pk.find((x) => x.credentialId === credentialId);
  if (!w) throw new Error("That passkey is not one of this list's keys.");
  return unwrap(w, await prfKek(prf));
}

function today() {
  return new Date().toISOString().slice(0, 10);
}
