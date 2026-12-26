// Encryption for the inbox: how new tasks reach the list without the sender being able to
// read it. Runs the same in the browser and in Node (both have Web Crypto), so the app and
// the sending script share this file.
//
// - The list owns an inbox key pair (ECDH P-256). The public half sits openly in the list's
//   file; the private half is kept inside the list's encryption. Anyone can lock a task to
//   the public half. Only the list can open it.
// - Each sender has a signing key pair (ECDSA P-256). Every task is signed, and the app shows
//   a task as trusted only if its signer is one the owner has accepted.
// - Each item is padded, so its size says little about what it holds.

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

export const ITEM_FORMAT = "tasks-inbox-v1";
const AAD = te.encode(ITEM_FORMAT);
const PAD_TO = 2048;
export const MAX_ITEM_BYTES = 64 * 1024;

function b64e(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

function b64d(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const ECDH = { name: "ECDH", namedCurve: "P-256" };
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const SIGN = { name: "ECDSA", hash: "SHA-256" };

// Only the fields that make up a public key, in a fixed order.
export function publicOf(jwk) {
  if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) throw new Error("Not a P-256 key.");
  return { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
}

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32

// A short, readable fingerprint of a public key: 16 characters (80 bits) in four groups.
export async function fingerprint(jwk) {
  const p = publicOf(jwk);
  const digest = new Uint8Array(await subtle.digest("SHA-256", te.encode(JSON.stringify(p))));
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 16) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= 16) break;
  }
  return out.match(/.{4}/g).join("-");
}

async function keyPair(alg, usages) {
  const kp = await subtle.generateKey(alg, true, usages);
  return { privateJwk: await subtle.exportKey("jwk", kp.privateKey), publicJwk: publicOf(await subtle.exportKey("jwk", kp.publicKey)) };
}

export const newInboxKeys = () => keyPair(ECDH, ["deriveBits"]);
export const newSenderKeys = () => keyPair(ECDSA, ["sign", "verify"]);

async function boxKey(ownPrivate, otherPublicJwk, epkJwk) {
  const pub = await subtle.importKey("jwk", publicOf(otherPublicJwk), ECDH, false, []);
  const bits = await subtle.deriveBits({ name: "ECDH", public: pub }, ownPrivate, 256);
  const base = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: te.encode(JSON.stringify(publicOf(epkJwk))), info: AAD },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

// Locks one task to the inbox's public key, signed by the sender.
// task: { title, due, people, help, issues } in the list's own format.
export async function sealItem({ task, inboxPublicJwk, sender, sentAt = new Date().toISOString() }) {
  const to = await fingerprint(inboxPublicJwk);
  const signed = JSON.stringify({ v: 1, to, sentAt, task });
  const signKey = await subtle.importKey("jwk", sender.privateJwk, ECDSA, false, ["sign"]);
  const sig = b64e(await subtle.sign(SIGN, signKey, te.encode(signed)));
  const body = { signed, sig, sender: { name: String(sender.name || ""), publicKey: publicOf(sender.publicJwk) } };
  let text = JSON.stringify({ ...body, pad: "" });
  const padded = Math.ceil((te.encode(text).length + 1) / PAD_TO) * PAD_TO;
  text = JSON.stringify({ ...body, pad: " ".repeat(padded - te.encode(text).length) });

  const eph = await subtle.generateKey(ECDH, true, ["deriveBits"]);
  const epk = publicOf(await subtle.exportKey("jwk", eph.publicKey));
  const key = await boxKey(eph.privateKey, inboxPublicJwk, epk);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, te.encode(text));
  return { format: ITEM_FORMAT, epk, iv: b64e(iv), ciphertext: b64e(ct) };
}

// Opens one item with the inbox's private key and checks its signature.
// Returns { task, sentAt, sender: { name, publicKey, fingerprint } }.
// Throws if the item can't be opened, is signed wrongly, or was meant for another inbox.
export async function openItem(item, inboxPrivateJwk) {
  if (!item || item.format !== ITEM_FORMAT) throw new Error("Not an inbox item.");
  if (item.ciphertext.length > (MAX_ITEM_BYTES * 4) / 3) throw new Error("Inbox item is too large.");
  const priv = await subtle.importKey("jwk", inboxPrivateJwk, ECDH, false, ["deriveBits"]);
  const key = await boxKey(priv, item.epk, item.epk);
  let text;
  try {
    text = td.decode(await subtle.decrypt({ name: "AES-GCM", iv: b64d(item.iv), additionalData: AAD }, key, b64d(item.ciphertext)));
  } catch (_) {
    throw new Error("This item wasn't locked to this list's inbox.");
  }
  const body = JSON.parse(text);
  const senderPub = publicOf(body.sender && body.sender.publicKey);
  const verifyKey = await subtle.importKey("jwk", senderPub, ECDSA, false, ["verify"]);
  const ok = await subtle.verify(SIGN, verifyKey, b64d(body.sig), te.encode(body.signed));
  if (!ok) throw new Error("This item's signature doesn't match its sender.");
  const signed = JSON.parse(body.signed);
  const ownPublic = publicOf(inboxPrivateJwk);
  if (signed.to !== (await fingerprint(ownPublic))) throw new Error("This item was signed for a different inbox.");
  return {
    task: signed.task || {},
    sentAt: String(signed.sentAt || ""),
    sender: { name: String(body.sender.name || ""), publicKey: senderPub, fingerprint: await fingerprint(senderPub) },
  };
}
