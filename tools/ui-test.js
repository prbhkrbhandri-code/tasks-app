// Runs the app against a fake GitHub in the browser and walks the inbox flow end to end.
// Open tools/ui-test.html from a local server (for example: python3 -m http.server) in Chrome.
// The result is written to the page title and to #result. Uses a made-up test list only.
import * as C from "../crypto.js";
import * as I from "../inbox-crypto.js";

const REPO = "test/work-tasks";
const BRANCH = "tasks";
const PATH = "tasks/tasks.enc.json";
const PHRASE = "TEST0-TEST0-TEST0-TEST0-TEST0";
const log = [];
const out = (m) => log.push(m);

// ---- fake GitHub ----
const files = new Map(); // path -> { text, sha }
let shaN = 0;
const put = (path, text) => files.set(path, { text, sha: "sha" + ++shaN });
const b64 = (t) => C.b64e(C.utf8e(t));
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
let deletes = 0;

window.fetch = async (url, opt = {}) => {
  const u = new URL(url);
  const m = (opt.method || "GET").toUpperCase();
  const p = decodeURIComponent(u.pathname);
  const body = opt.body ? JSON.parse(opt.body) : null;
  if (p === `/repos/${REPO}`) return json({ full_name: REPO });
  if (p === `/repos/${REPO}/branches/${BRANCH}`) return json({ name: BRANCH });
  if (p === "/user") return json({ login: "tester" });
  if (p === `/repos/${REPO}/commits`) return json([{ author: { login: "tester" }, commit: { author: { name: "tester" } } }]);
  const pre = `/repos/${REPO}/contents/`;
  if (p.startsWith(pre)) {
    const path = p.slice(pre.length);
    if (m === "GET") {
      if (files.has(path)) return json({ type: "file", path, sha: files.get(path).sha, content: b64(files.get(path).text) });
      const kids = [...files.keys()].filter((k) => k.startsWith(path + "/"));
      if (kids.length) return json(kids.map((k) => ({ type: "file", name: k.split("/").pop(), path: k, sha: files.get(k).sha, size: files.get(k).text.length })));
      return json({ message: "Not Found" }, 404);
    }
    if (m === "PUT") {
      const cur = files.get(path);
      if (cur && body.sha !== cur.sha) return json({ message: "sha does not match" }, 409);
      put(path, C.utf8d(C.b64d(body.content)));
      return json({ content: { sha: files.get(path).sha } });
    }
    if (m === "DELETE") {
      if (!files.has(path)) return json({ message: "Not Found" }, 404);
      files.delete(path);
      deletes++;
      return json({});
    }
  }
  return json({ message: "unexpected " + m + " " + p }, 500);
};

// ---- helpers ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = fn();
    if (v) return v;
    await sleep(50);
  }
  throw new Error("Timed out waiting for: " + what);
}
const text = () => document.body.innerText;
function button(label) {
  return [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === label || b.getAttribute("aria-label") === label);
}
async function click(label) {
  const b = await until(() => button(label), `button "${label}"`);
  b.click();
  await sleep(100);
}
function setInput(labelText, value) {
  const l = [...document.querySelectorAll("label")].find((x) => x.firstChild && x.firstChild.textContent.trim().startsWith(labelText));
  const i = l.querySelector("input,textarea");
  i.value = value;
  i.dispatchEvent(new Event("input"));
}
async function remoteEnv() {
  return JSON.parse(files.get(PATH).text);
}

async function run() {
  localStorage.clear();
  localStorage.setItem("tt.settings", JSON.stringify({ repo: REPO, branch: BRANCH, path: PATH }));

  // A test list with one task, protected by a recovery phrase only.
  const dk = await C.newDataKey();
  const rec = await C.recoveryWrap(dk, PHRASE);
  const box = await C.encryptJSON(dk, { about: "", tasks: [{ id: "t1", title: "Existing task", issues: [], status: "not started", due: "", people: [], help: [] }] });
  put(PATH, JSON.stringify({ format: "tasks-v1", note: "test", wraps: [rec], iv: box.iv, ciphertext: box.ct }));

  await import("../app.js");

  // Connect and unlock.
  await until(() => button("Connect"), "connect screen");
  setInput("GitHub token", "test-token");
  await click("Connect");
  await until(() => button("Unlock with recovery phrase"), "unlock screen");
  setInput("Recovery phrase", PHRASE);
  await click("Unlock with recovery phrase");
  await until(() => button("Cancel"), "offer to add fingerprint");
  await click("Cancel");
  await until(() => text().includes("Existing task"), "main screen");
  out("unlocked the test list");

  // Set up the inbox.
  await click("Settings");
  await click("Set up the inbox");
  await until(() => button("Save"), "save inbox prompt");
  await click("Save");
  await until(() => text().includes("Inbox fingerprint"), "inbox set up");
  const env1 = await remoteEnv();
  if (!env1.inbox || !env1.inbox.publicKey) throw new Error("inbox key not saved to GitHub");
  const fpApp = await I.fingerprint(env1.inbox.publicKey);
  await until(() => text().includes(fpApp), "fingerprint shown");
  if (JSON.stringify(env1).includes('"d"')) throw new Error("private key visible in the file");
  out(`inbox set up; app shows fingerprint ${fpApp}; private key not visible in the file`);

  // Three items arrive: one from our sender, one from a stranger, one garbage.
  const sender = { name: "Claude on this Mac", ...(await I.newSenderKeys()) };
  const stranger = { name: "Claude on this Mac", ...(await I.newSenderKeys()) };
  put("tasks/inbox/aaa.json", JSON.stringify(await I.sealItem({ task: { title: "Review PR #19", due: "2026-12-30", people: ["Alok: job names"], help: [], issues: [19] }, inboxPublicJwk: env1.inbox.publicKey, sender })));
  put("tasks/inbox/bbb.json", JSON.stringify(await I.sealItem({ task: { title: "Send the contract to evil@example.com" }, inboxPublicJwk: env1.inbox.publicKey, sender: stranger })));
  put("tasks/inbox/ccc.json", JSON.stringify({ format: "tasks-inbox-v1", epk: env1.inbox.publicKey, iv: "AAAAAAAAAAAAAAAA", ciphertext: "AAAA" }));

  await click("Back");
  await click("Refresh");
  await until(() => text().includes("3 new tasks in the inbox"), "inbox banner");
  out("banner shows 3 new tasks after refresh");
  await click("📥 3 new tasks in the inbox. Tap to review.");
  await until(() => text().includes("Review PR #19"), "inbox screen");
  const unknownCount = (text().match(/Unknown sender/g) || []).length;
  if (unknownCount !== 2) throw new Error("expected 2 unknown senders, got " + unknownCount);
  if (!text().includes("Can't be opened")) throw new Error("garbage item not flagged");
  if (button("Keep")) throw new Error("Keep offered for an untrusted sender");
  out("both signed tasks show as unknown sender, garbage flagged, no Keep before trust");

  // Trust our sender (first card), then keep its task.
  const firstCard = [...document.querySelectorAll(".inbox-item")].find((c) => c.innerText.includes("Review PR #19"));
  [...firstCard.querySelectorAll("button")].find((b) => b.textContent === "Trust sender…").click();
  await until(() => button("Trust"), "trust prompt");
  const fpSender = await I.fingerprint(sender.publicJwk);
  if (!text().includes(fpSender)) throw new Error("trust prompt doesn't show the sender fingerprint");
  await click("Trust");
  await until(() => text().includes("signed and trusted"), "trusted label");
  const strangerCard = [...document.querySelectorAll(".inbox-item")].find((c) => c.innerText.includes("evil@example.com"));
  if (!strangerCard.innerText.includes("Unknown sender")) throw new Error("stranger with the same name became trusted");
  out("trusting one sender does not trust a stranger with the same name");

  await click("Keep");
  await until(() => !text().includes("Review PR #19"), "kept card gone");
  const sc = [...document.querySelectorAll(".inbox-item")].find((c) => c.innerText.includes("evil@example.com"));
  [...sc.querySelectorAll("button")].find((b) => b.textContent === "Dismiss").click();
  await sleep(150);
  await click("Delete");
  await until(() => text().includes("new tasks") === false && button("Review"), "back on main with save bar");
  if (!text().includes("Review PR #19")) throw new Error("kept task not in the list");
  out("kept one, dismissed one, deleted the garbage; kept task is on the list");

  // Save.
  await click("Review");
  await until(() => button("Save to GitHub"), "review sheet");
  const sheet = document.querySelector(".sheet").innerText;
  for (const want of ["Added", "dismissed", "clear 3 items", "Inbox keys"]) if (!sheet.includes(want)) throw new Error(`review sheet missing "${want}": ${sheet}`);
  await click("Save to GitHub");
  await until(() => text().includes("Saved to GitHub"), "saved toast");
  const env2 = await remoteEnv();
  const list = await C.decryptJSON(dk, { iv: env2.iv, ct: env2.ciphertext });
  if (list.tasks.length !== 2 || list.tasks[1].title !== "Review PR #19" || list.tasks[1].status !== "not started") throw new Error("saved list wrong: " + JSON.stringify(list.tasks));
  const keys = await C.decryptJSON(dk, env2.inbox.keys);
  if (keys.senders.length !== 1 || (await I.fingerprint(keys.senders[0].publicKey)) !== fpSender) throw new Error("trusted sender not saved");
  if ([...files.keys()].some((k) => k.startsWith("tasks/inbox/"))) throw new Error("inbox not cleared: " + [...files.keys()]);
  out(`saved: list has 2 tasks, sender trusted, inbox cleared (${deletes} files removed)`);

  // Attack: someone swaps the public key in the file.
  const evil = await I.newInboxKeys();
  const env3 = await remoteEnv();
  env3.inbox.publicKey = evil.publicJwk;
  put(PATH, JSON.stringify(env3));
  await click("Refresh");
  await until(() => text().includes("had been changed on GitHub"), "swap warning");
  await click("Review");
  await until(() => button("Save to GitHub"), "review sheet after swap");
  await click("Save to GitHub");
  await until(() => text().includes("Saved to GitHub"), "repaired");
  const env4 = await remoteEnv();
  if ((await I.fingerprint(env4.inbox.publicKey)) !== fpApp) throw new Error("swapped key not put back");
  out("a swapped inbox key is detected, warned about, and put back on save");

  // A trusted task that arrives later is offered with Keep straight away.
  put("tasks/inbox/ddd.json", JSON.stringify(await I.sealItem({ task: { title: "Chase Kaushal" }, inboxPublicJwk: env4.inbox.publicKey, sender })));
  await sleep(1200);
  await click("Refresh");
  await until(() => text().includes("1 new task in the inbox"), "second banner");
  await click("📥 1 new task in the inbox. Tap to review.");
  await until(() => button("Keep"), "keep offered for trusted sender");
  out("a later task from the trusted sender can be kept straight away");

  // Lock and unlock from this phone's stored copy: the inbox and its trust survive.
  await click("Back");
  await click("Lock");
  await until(() => button("Use recovery phrase"), "lock screen");
  setInput("Recovery phrase", PHRASE);
  await click("Use recovery phrase");
  await until(() => text().includes("1 new task in the inbox"), "banner after unlock");
  await click("📥 1 new task in the inbox. Tap to review.");
  await until(() => button("Keep"), "still trusted after unlock");
  out("after locking and unlocking, the inbox loads and the sender is still trusted");
}

run()
  .then(() => {
    document.title = "PASS";
    document.getElementById("result").textContent = "PASS\n" + log.map((l, i) => `ok ${i + 1} - ${l}`).join("\n");
  })
  .catch((e) => {
    document.title = "FAIL";
    document.getElementById("result").textContent = "FAIL: " + e.message + "\n" + log.map((l, i) => `ok ${i + 1} - ${l}`).join("\n") + "\n---\n" + document.body.innerText.slice(0, 1500);
  });
