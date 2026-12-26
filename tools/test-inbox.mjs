// Checks the inbox encryption end to end: what the script sends, the app can open, and
// nothing else gets through. Run: node tools/test-inbox.mjs
import assert from "node:assert/strict";
import * as I from "../inbox-crypto.js";
import * as C from "../crypto.js";

const inbox = await I.newInboxKeys();
const other = await I.newInboxKeys();
const sender = { name: "Claude on this Mac", ...(await I.newSenderKeys()) };
const task = { title: "Review PR #19", due: "2026-12-30", people: ["Alok: job names"], help: ["https://github.com/x/y/pull/19"], issues: [19] };
let n = 0;
const ok = (msg) => console.log(`ok ${++n} - ${msg}`);

// 1. Round trip.
const item = await I.sealItem({ task, inboxPublicJwk: inbox.publicJwk, sender });
const got = await I.openItem(item, inbox.privateJwk);
assert.deepEqual(got.task, task);
assert.equal(got.sender.name, sender.name);
assert.equal(got.sender.fingerprint, await I.fingerprint(sender.publicJwk));
ok("a sent task opens with the inbox key, with its sender");

// 2. The file shows nothing readable and is padded.
const text = JSON.stringify(item);
assert.ok(!text.includes("Review") && !text.includes("Alok"));
const short = await I.sealItem({ task: { title: "x" }, inboxPublicJwk: inbox.publicJwk, sender });
assert.equal(I.MAX_ITEM_BYTES > 0, true);
assert.equal(atob(short.ciphertext).length, atob(item.ciphertext).length);
ok("the item is unreadable and a short and a long task are the same size");

// 3. Another inbox can't open it.
await assert.rejects(I.openItem(item, other.privateJwk), /wasn't locked to this list's inbox/);
ok("another inbox can't open it");

// 4. Tampering is caught.
const bad = { ...item, ciphertext: btoa(String.fromCharCode(...atob(item.ciphertext).split("").map((c, i) => (i === 40 ? c.charCodeAt(0) ^ 1 : c.charCodeAt(0))))) };
await assert.rejects(I.openItem(bad, inbox.privateJwk));
ok("a changed byte makes the item unopenable");

// 5. A forged signature is caught: someone signs with their own key but names the real sender.
const forger = await I.newSenderKeys();
const forged = await I.sealItem({ task, inboxPublicJwk: inbox.publicJwk, sender: { name: sender.name, privateJwk: forger.privateJwk, publicJwk: sender.publicJwk } });
await assert.rejects(I.openItem(forged, inbox.privateJwk), /signature doesn't match/);
ok("a task signed with another key but claiming the real sender is rejected");

// 6. A different signer shows a different fingerprint, so the app marks it unknown.
const stranger = await I.sealItem({ task, inboxPublicJwk: inbox.publicJwk, sender: { name: sender.name, ...forger } });
const s = await I.openItem(stranger, inbox.privateJwk);
assert.notEqual(s.sender.fingerprint, got.sender.fingerprint);
ok("a stranger using the same name has a different fingerprint");

// 7. Fingerprints are stable and readable.
const fp = await I.fingerprint(inbox.publicJwk);
assert.match(fp, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
assert.equal(fp, await I.fingerprint({ ...inbox.publicJwk, ext: true, key_ops: [] }));
assert.equal(fp, await I.fingerprint(I.publicOf(inbox.privateJwk)));
ok(`fingerprint is stable (${fp})`);

// 8. The app's check: the public key in the file must match the private key it keeps.
const dk = await C.newDataKey();
const box = await C.encryptJSON(dk, { privateJwk: inbox.privateJwk, senders: [] });
const opened = await C.decryptJSON(dk, box);
assert.deepEqual(I.publicOf(opened.privateJwk), inbox.publicJwk);
assert.notDeepEqual(I.publicOf(opened.privateJwk), other.publicJwk);
ok("a swapped public key in the file is detected by the app");

// 9. An item addressed to a swapped key can't be opened by the real inbox.
const toSwapped = await I.sealItem({ task, inboxPublicJwk: other.publicJwk, sender });
await assert.rejects(I.openItem(toSwapped, inbox.privateJwk));
ok("a task locked to a swapped key never reaches the real inbox");

console.log(`\nAll ${n} checks passed.`);
