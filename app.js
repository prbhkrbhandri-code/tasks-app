import * as C from "./crypto.js";
import * as I from "./inbox-crypto.js";

// ---- setup ------------------------------------------------------------------------------

const STATUSES = ["not started", "in progress", "done"];
const FORMAT = "tasks-v1";

const root = document.getElementById("app");

const state = {
  settings: readLocal("tt.settings") || {},
  dk: null, // data key, only in memory while unlocked
  token: null,
  wraps: null,
  sha: null,
  base: null, // list as last saved on GitHub
  work: null, // list being edited
  filter: (readLocal("tt.view") || {}).filter || "open",
  sort: (readLocal("tt.view") || {}).sort || "priority",
  open: new Set(),
  busy: 0, // fingerprint prompts and saves in progress; don't lock during them
  tokenExpires: "",
  inbox: null, // the list file's inbox section, as it will be saved: { publicKey, keys, created }
  savedInbox: null, // the inbox section as last saved on GitHub
  inboxKeys: null, // opened keys, only in memory while unlocked: { privateJwk, senders }
  inboxWarning: "",
  items: [], // inbox items read from GitHub
  decided: new Map(), // inbox file path -> { sha, action, title }; cleared from GitHub on save
  onMain: false,
};

function readLocal(k) {
  try {
    return JSON.parse(localStorage.getItem(k));
  } catch (_) {
    return null;
  }
}
const writeLocal = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const clone = (v) => JSON.parse(JSON.stringify(v));

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});

// ---- tiny DOM helper --------------------------------------------------------------------

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

function screen(...kids) {
  state.onMain = false;
  root.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
  window.scrollTo(0, 0);
}

// Text with http(s) links made clickable. Nothing is parsed as HTML.
function linkify(text) {
  const parts = String(text).split(/(https?:\/\/[^\s)]+)/g);
  return parts.map((p, i) => (i % 2 ? h("a", { href: p, target: "_blank", rel: "noopener noreferrer" }, shortUrl(p)) : p));
}
function shortUrl(u) {
  try {
    const x = new URL(u);
    return x.host + (x.pathname.length > 24 ? x.pathname.slice(0, 22) + "…" : x.pathname);
  } catch (_) {
    return u;
  }
}

let toastTimer;
function toast(msg, bad) {
  let t = document.getElementById("toast");
  if (!t) document.body.append((t = h("div", { id: "toast", role: "status" })));
  t.textContent = msg;
  t.className = bad ? "show bad" : "show";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ""), 3500);
}

function busy(btn, label, fn) {
  return async (...a) => {
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = label;
    state.busy++;
    try {
      await fn(...a);
    } catch (e) {
      toast(e.message || String(e), true);
    } finally {
      state.busy--;
      btn.disabled = false;
      btn.textContent = old;
    }
  };
}

function ask(title, body, okLabel = "Confirm", danger = false) {
  return new Promise((resolve) => {
    const close = (v) => {
      dlg.remove();
      resolve(v);
    };
    const dlg = h(
      "div",
      { class: "sheet-wrap", onclick: (e) => e.target === dlg && close(false) },
      h(
        "div",
        { class: "sheet", role: "dialog", "aria-modal": "true" },
        h("h2", null, title),
        body,
        h(
          "div",
          { class: "row end" },
          h("button", { class: "ghost", onclick: () => close(false) }, "Cancel"),
          h("button", { class: danger ? "danger" : "primary", onclick: () => close(true) }, okLabel)
        )
      )
    );
    document.body.append(dlg);
  });
}

// ---- GitHub -----------------------------------------------------------------------------

async function gh(method, url, body) {
  const r = await fetch("https://api.github.com" + url, {
    method,
    cache: "no-store",
    headers: {
      Authorization: "Bearer " + state.token,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try {
    j = await r.json();
  } catch (_) {}
  if (!r.ok) {
    const e = new Error((j && j.message) || "GitHub said " + r.status);
    e.status = r.status;
    throw e;
  }
  return j;
}

const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");

async function checkAccess() {
  const { repo, branch } = state.settings;
  try {
    await gh("GET", `/repos/${repo}`);
  } catch (e) {
    if (e.status === 401) throw new Error("GitHub did not accept the token.");
    if (e.status === 404) throw new Error(`Can't see ${repo}. Check the name and that the token can read it.`);
    throw e;
  }
  try {
    await gh("GET", `/repos/${repo}/branches/${encodeURIComponent(branch)}`);
  } catch (e) {
    if (e.status === 404) throw new Error(`Branch "${branch}" doesn't exist in ${repo}.`);
    throw e;
  }
}

async function fetchRemote() {
  const { repo, branch, path } = state.settings;
  try {
    const j = await gh("GET", `/repos/${repo}/contents/${encPath(path)}?ref=${encodeURIComponent(branch)}`);
    const env = JSON.parse(C.utf8d(C.b64d(j.content.replace(/\s/g, ""))));
    if (env.format !== FORMAT) throw new Error("That file isn't an encrypted task list.");
    return { env, sha: j.sha };
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

async function putRemote(env, sha, message) {
  const { repo, branch, path } = state.settings;
  const j = await gh("PUT", `/repos/${repo}/contents/${encPath(path)}`, {
    message,
    branch,
    content: C.b64e(C.utf8e(JSON.stringify(env, null, 1) + "\n")),
    ...(sha ? { sha } : {}),
  });
  return j.content.sha;
}

async function envelope(data) {
  const box = await C.encryptJSON(state.dk, data);
  return {
    format: FORMAT,
    note: "Encrypted task list. It opens only with its owner's passkey or recovery phrase.",
    wraps: state.wraps,
    ...(state.inbox ? { inbox: state.inbox } : {}),
    iv: box.iv,
    ciphertext: box.ct,
  };
}

const openEnvelope = (env) => C.decryptJSON(state.dk, { iv: env.iv, ct: env.ciphertext });

// ---- this phone's encrypted store -------------------------------------------------------

async function storeVault() {
  writeLocal("tt.vault", {
    wraps: state.wraps,
    inbox: state.inbox,
    token: await C.encryptJSON(state.dk, { token: state.token, expires: state.tokenExpires || "" }),
    cache: await C.encryptJSON(state.dk, { base: state.base, sha: state.sha, inbox: state.savedInbox }),
    draft: dirty() ? await C.encryptJSON(state.dk, state.work) : null,
  });
}

async function storeDraft() {
  const v = readLocal("tt.vault");
  if (!v || !state.dk) return;
  v.draft = dirty() ? await C.encryptJSON(state.dk, state.work) : null;
  v.inbox = state.inbox;
  writeLocal("tt.vault", v);
}

function lock() {
  state.dk = state.token = state.base = state.work = null;
  state.inbox = state.savedInbox = state.inboxKeys = null;
  state.items = [];
  state.decided.clear();
  state.open.clear();
  document.querySelectorAll(".sheet-wrap").forEach((d) => d.remove());
  start();
}

// Lock as soon as the app is left: home button, app switch, screen off, opening a link.
// Unsaved changes are kept, encrypted, and come back after unlocking.
function lockIfLeft() {
  if (document.hidden && state.dk && !state.busy) lock();
}
document.addEventListener("visibilitychange", lockIfLeft);
window.addEventListener("pagehide", () => state.dk && !state.busy && lock());

// ---- screens: start, connect, create, unlock --------------------------------------------

function start() {
  const vault = readLocal("tt.vault");
  if (vault && state.settings.repo) return lockScreen(vault);
  connectScreen();
}

function header(title, sub) {
  return h("header", { class: "top" }, h("div", null, h("h1", null, title), sub ? h("p", { class: "sub" }, sub) : null));
}

// Phone keyboards add spaces, long dashes and full links. Accept all of them.
function clean(v) {
  return v.normalize("NFKC").replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\s+/g, "");
}
function cleanRepo(v) {
  return clean(v)
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .split("/")
    .slice(0, 2)
    .join("/");
}

function connectScreen() {
  const s = state.settings;
  const repo = h("input", { value: s.repo || "", placeholder: "owner/repo", autocapitalize: "off", autocomplete: "off", spellcheck: "false" });
  const branch = h("input", { value: s.branch || "tasks", autocapitalize: "off", spellcheck: "false" });
  const path = h("input", { value: s.path || "tasks/tasks.enc.json", autocapitalize: "off", spellcheck: "false" });
  const token = h("input", { type: "password", placeholder: "ghp_… or github_pat_…", autocomplete: "off" });
  const expires = h("input", { type: "date" });
  const go = h("button", { class: "primary wide" }, "Connect");
  go.onclick = busy(go, "Checking…", async () => {
    const name = cleanRepo(repo.value);
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error(`Repository should look like owner/repo. Got "${repo.value}".`);
    repo.value = name;
    if (!token.value.trim()) throw new Error("Paste your GitHub token.");
    state.settings = { repo: name, branch: clean(branch.value), path: clean(path.value).replace(/^\/+/, "") };
    state.token = token.value.replace(/\s+/g, "");
    state.tokenExpires = expires.value;
    await checkAccess();
    writeLocal("tt.settings", state.settings);
    const remote = await fetchRemote();
    if (remote) remoteUnlockScreen(remote);
    else createScreen();
  });
  screen(
    header("Prabhakar's Work", "Connect to the private repository that holds your list."),
    h(
      "main",
      { class: "pad" },
      h("label", null, "Repository", repo),
      h("label", null, "Branch", branch),
      h("label", null, "File", path),
      h("label", null, "GitHub token", token, h("small", null, "Stored on this phone encrypted, and sent only to api.github.com.")),
      h("label", null, "Token expires on", expires, h("small", null, "The date GitHub showed when you made the token. The app warns you a week before.")),
      go
    )
  );
}

function createScreen() {
  let imported = null;
  const file = h("input", { type: "file", accept: "application/json,.json" });
  const info = h("p", { class: "muted" }, "No list yet. Import your tasks file, or start empty.");
  file.onchange = async () => {
    try {
      const data = JSON.parse(await file.files[0].text());
      if (!Array.isArray(data.tasks)) throw new Error("That file has no tasks list.");
      imported = normalise(data);
      info.textContent = `Ready: ${imported.tasks.length} tasks.`;
    } catch (e) {
      imported = null;
      toast(e.message, true);
    }
  };
  const go = h("button", { class: "primary wide" }, "Set up fingerprint and encrypt");
  go.onclick = busy(go, "Waiting for fingerprint…", async () => {
    if (!C.passkeysAvailable()) throw new Error("This browser can't use passkeys. Open the app in Chrome.");
    const data = imported || { about: "", tasks: [] };
    state.dk = await C.newDataKey();
    const pk = await C.addPasskey(state.dk, deviceLabel());
    const phrase = C.newPhrase();
    const rec = await C.recoveryWrap(state.dk, phrase);
    state.wraps = [pk, rec];
    await phraseScreen(phrase);
    try {
      const env = await envelope(data);
      const ok = await ask(
        "Save to GitHub?",
        h("p", null, `This creates the encrypted list (${data.tasks.length} tasks) at ${state.settings.path} on the ${state.settings.branch} branch of ${state.settings.repo}.`),
        "Save"
      );
      if (!ok) throw new Error("Not saved. Nothing was sent to GitHub.");
      state.sha = await putRemote(env, null, "Add encrypted task list");
    } catch (e) {
      createScreen();
      throw e;
    }
    state.base = data;
    state.work = clone(data);
    await storeVault();
    toast("Encrypted and saved.");
    mainScreen();
  });
  screen(
    header("New encrypted list", state.settings.repo),
    h(
      "main",
      { class: "pad" },
      info,
      h("label", null, "Tasks file (optional)", file),
      h("p", { class: "muted" }, "Next, your phone asks for your fingerprint twice: once to make a passkey, once to make the encryption key. Then you get a recovery phrase to write down."),
      go
    )
  );
}

function phraseScreen(phrase) {
  return new Promise((resolve) => {
    const last = phrase.split("-").pop();
    const check = h("input", { autocapitalize: "characters", autocomplete: "off", spellcheck: "false", placeholder: "last five characters" });
    const go = h("button", { class: "primary wide", disabled: true }, "I have written it down");
    check.oninput = () => (go.disabled = C.normPhrase(check.value) !== C.normPhrase(last));
    go.onclick = () => resolve();
    screen(
      header("Recovery phrase"),
      h(
        "main",
        { class: "pad" },
        h("p", null, "Write this on paper and keep it somewhere safe. It opens your list if you lose this phone. It is shown only now; nobody else has it and it can't be recovered."),
        h("p", { class: "phrase" }, phrase),
        h("label", null, "Type the last group to confirm", check),
        go
      )
    );
  });
}

function remoteUnlockScreen(remote) {
  const phrase = h("input", { autocapitalize: "characters", autocomplete: "off", spellcheck: "false", placeholder: "XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" });
  const fp = h("button", { class: "primary wide" }, "Unlock with fingerprint");
  const rp = h("button", { class: "wide" }, "Unlock with recovery phrase");
  const finish = async (dk, usedPhrase) => {
    state.dk = dk;
    state.wraps = remote.env.wraps;
    state.sha = remote.sha;
    state.base = normalise(await openEnvelope(remote.env));
    state.work = clone(state.base);
    await applyInbox(remote.env.inbox);
    await storeVault();
    if (usedPhrase) await offerPasskey();
    mainScreen();
    refreshInbox();
  };
  fp.onclick = busy(fp, "Waiting for fingerprint…", async () => finish(await C.unlockWithPasskey(remote.env.wraps), false));
  rp.onclick = busy(rp, "Checking…", async () => finish(await C.unlockWithPhrase(remote.env.wraps, phrase.value), true));
  screen(
    header("Unlock your list", state.settings.repo),
    h("main", { class: "pad" }, fp, h("p", { class: "muted center" }, "or"), h("label", null, "Recovery phrase", phrase), rp)
  );
}

function lockScreen(vault) {
  const fp = h("button", { class: "primary wide big" }, "Unlock");
  const phrase = h("input", { autocapitalize: "characters", autocomplete: "off", spellcheck: "false", placeholder: "XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" });
  const rp = h("button", { class: "wide" }, "Use recovery phrase");
  const finish = async (dk) => {
    state.dk = dk;
    state.wraps = vault.wraps;
    const tok = await C.decryptJSON(dk, vault.token);
    state.token = typeof tok === "string" ? tok : tok.token;
    state.tokenExpires = typeof tok === "string" ? "" : tok.expires || "";
    const cache = await C.decryptJSON(dk, vault.cache);
    state.base = normalise(cache.base);
    state.sha = cache.sha;
    state.work = vault.draft ? normalise(await C.decryptJSON(dk, vault.draft)) : clone(state.base);
    state.savedInbox = cache.inbox || null;
    state.inbox = vault.inbox !== undefined ? vault.inbox : state.savedInbox;
    await openInboxKeys();
    mainScreen();
    refresh(true);
  };
  fp.onclick = busy(fp, "Waiting for fingerprint…", async () => finish(await C.unlockWithPasskey(vault.wraps)));
  rp.onclick = busy(rp, "Checking…", async () => finish(await C.unlockWithPhrase(vault.wraps, phrase.value)));
  const forget = h("button", { class: "link" }, "Forget this phone");
  forget.onclick = async () => {
    if (await ask("Forget this phone?", h("p", null, "Removes the encrypted copy and token from this phone. The list on GitHub is not touched."), "Forget", true)) {
      localStorage.removeItem("tt.vault");
      connectScreen();
    }
  };
  screen(
    h(
      "main",
      { class: "pad lock" },
      h("div", { class: "lockmark", "aria-hidden": "true" }, "🔒"),
      h("h1", null, "Prabhakar's Work"),
      h("p", { class: "muted" }, "Locked"),
      fp,
      h("details", null, h("summary", null, "Lost your fingerprint key?"), h("label", null, "Recovery phrase", phrase), rp, forget)
    )
  );
}

async function offerPasskey() {
  const ok = await ask(
    "Add this phone's fingerprint?",
    h("p", null, "So next time it opens with your fingerprint instead of the phrase. This saves a new key to GitHub; the list itself doesn't change."),
    "Add"
  );
  if (!ok) return;
  try {
    const pk = await C.addPasskey(state.dk, deviceLabel());
    await saveWraps([...state.wraps, pk], "Add a passkey to the encrypted task list");
    toast("Fingerprint added.");
  } catch (e) {
    toast(e.message, true);
  }
}

async function saveWraps(wraps, message) {
  const old = state.wraps;
  state.wraps = wraps;
  try {
    state.sha = await putRemote(await envelope(state.base), state.sha, message);
    state.savedInbox = clone(state.inbox);
    await storeVault();
  } catch (e) {
    state.wraps = old;
    throw conflictError(e);
  }
}

function deviceLabel() {
  const m = navigator.userAgent.match(/Android[^;)]*;\s*([^;)]+)/);
  return (m ? m[1].trim() : "phone") + ", " + new Date().toISOString().slice(0, 10);
}

// ---- data -------------------------------------------------------------------------------

function normalise(data) {
  const tasks = (data.tasks || []).map((t, i) => ({
    id: String(t.id || "t" + Date.now().toString(36) + i),
    title: String(t.title || "").trim(),
    issues: (t.issues || []).map(Number).filter((n) => n > 0),
    status: STATUSES.includes(t.status) ? t.status : "not started",
    due: t.due || "",
    people: (t.people || []).map(String).filter(Boolean),
    help: (t.help || []).map(String).filter(Boolean),
    ...(t.status === "done" && t.doneAt ? { doneAt: String(t.doneAt) } : {}),
  }));
  return { about: data.about || "", tasks };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const dirty = () => state.work && state.base && !same(state.work, state.base);

function changes() {
  const out = [];
  const before = new Map(state.base.tasks.map((t, i) => [t.id, { t, i }]));
  const after = new Map(state.work.tasks.map((t, i) => [t.id, { t, i }]));
  state.work.tasks.forEach((t, i) => {
    const b = before.get(t.id);
    if (!b) return out.push(["add", `Added #${i + 1}: ${t.title}`]);
    if (b.t.status !== t.status) out.push([t.status === "done" ? "done" : "status", `${t.title}: ${b.t.status} → ${t.status}`]);
    if (b.i !== i) out.push(["move", `${t.title}: #${b.i + 1} → #${i + 1}`]);
    const { status: _s, doneAt: _d, ...x } = t;
    const { status: _b, doneAt: _e, ...y } = b.t;
    if (!same(x, y)) out.push(["edit", `Edited: ${t.title}`]);
  });
  state.base.tasks.forEach((t) => {
    if (!after.has(t.id)) out.push(["remove", `Removed: ${t.title}`]);
  });
  return out;
}

function conflictError(e) {
  if (e.status === 409 || (e.status === 422 && /sha/i.test(e.message))) {
    const x = new Error("The list changed on GitHub since you opened it. Tap refresh, then make your change again.");
    x.conflict = true;
    return x;
  }
  return e;
}

async function refresh(quiet) {
  try {
    const remote = await fetchRemote();
    if (!remote) throw new Error("The list is no longer on GitHub at " + state.settings.path + ".");
    const newList = remote.sha !== state.sha;
    if (newList) {
      if (dirty() || state.decided.size || inboxDirty()) {
        const ok = await ask("Newer list on GitHub", h("p", null, "The list changed on GitHub. Loading it discards your unsaved changes on this phone."), "Load it", true);
        if (!ok) return;
      }
      state.dk = await reopenKey(remote.env);
      state.wraps = remote.env.wraps;
      state.sha = remote.sha;
      state.base = normalise(await openEnvelope(remote.env));
      state.work = clone(state.base);
      state.decided.clear();
      await applyInbox(remote.env.inbox);
      await storeVault();
      if (!quiet) toast("Loaded the latest list.");
    }
    // Same list, but the inbox section may have been set up or changed from another phone.
    if (!newList && !inboxDirty() && !same(remote.env.inbox || null, state.savedInbox)) {
      await applyInbox(remote.env.inbox);
      await storeVault();
    }
    const before = state.items.length;
    await loadInbox();
    if (state.onMain || newList) mainScreen();
    if (!quiet && !newList) toast(state.items.length > before ? "New tasks in the inbox." : "Up to date.");
  } catch (e) {
    if (!quiet) toast(e.message, true);
    else toast("Offline: showing the copy on this phone.", true);
  }
}

// ---- inbox ------------------------------------------------------------------------------
//
// Other tools (the sending script on the Mac) lock new tasks to the inbox's public key and
// write each one as a file in the inbox folder next to the list. The app opens them, shows
// who signed each one, and adds only those the owner keeps. Kept and dismissed items are
// removed from GitHub when the owner saves.

const MAX_INBOX = 50;

function inboxDir() {
  const p = state.settings.path || "tasks/tasks.enc.json";
  const i = p.lastIndexOf("/");
  return (i > 0 ? p.slice(0, i) + "/" : "") + "inbox";
}

const inboxDirty = () => !same(state.inbox, state.savedInbox);

async function applyInbox(meta) {
  state.inbox = meta ? clone(meta) : null;
  state.savedInbox = clone(state.inbox);
  await openInboxKeys();
}

// Opens the inbox's keys and checks that the public key in the file is really this inbox's.
// The public key sits outside the encryption, so someone who can write to the repository
// could swap it. If they did, put the right one back and say so.
async function openInboxKeys() {
  state.inboxKeys = null;
  state.inboxWarning = "";
  if (!state.inbox) return;
  let keys;
  try {
    keys = await C.decryptJSON(state.dk, state.inbox.keys);
    keys.senders = Array.isArray(keys.senders) ? keys.senders : [];
    const real = I.publicOf(keys.privateJwk);
    let shown = null;
    try {
      shown = I.publicOf(state.inbox.publicKey);
    } catch (_) {}
    if (!same(real, shown)) {
      state.inbox = { ...state.inbox, publicKey: real };
      state.inboxWarning = "The inbox key in your list's file had been changed on GitHub. The app has put the right one back. Save to fix it on GitHub.";
    }
  } catch (_) {
    state.inboxWarning = "The inbox keys in your list's file can't be opened. Set up the inbox again in Settings.";
    return;
  }
  state.inboxKeys = keys;
}

async function refreshInbox() {
  try {
    await loadInbox();
    if (state.onMain) mainScreen();
  } catch (_) {}
}

async function loadInbox() {
  if (!state.inboxKeys) {
    state.items = [];
    return;
  }
  const { repo, branch } = state.settings;
  let files;
  try {
    files = await gh("GET", `/repos/${repo}/contents/${encPath(inboxDir())}?ref=${encodeURIComponent(branch)}`);
  } catch (e) {
    if (e.status === 404) {
      state.items = [];
      return;
    }
    throw e;
  }
  files = (Array.isArray(files) ? files : []).filter((f) => f.type === "file" && /\.json$/.test(f.name)).slice(0, MAX_INBOX);
  const have = new Set(state.work.tasks.map((t) => t.id));
  state.items = await Promise.all(files.map((f) => readItem(f, have)));
  // Kept before but not yet cleared from GitHub (the app was left before saving).
  for (const it of state.items) if (it.already && !state.decided.has(it.path)) state.decided.set(it.path, { sha: it.sha, action: "kept", title: it.task ? it.task.title : "" });
}

async function readItem(f, have) {
  const { repo, branch } = state.settings;
  const id = "in-" + f.name.replace(/\.json$/, "").replace(/[^\w-]/g, "").slice(0, 40);
  const it = { path: f.path, sha: f.sha, id, kind: "bad", addedBy: "", already: have.has(id) };
  try {
    if (f.size > I.MAX_ITEM_BYTES) throw new Error("Too large to open.");
    const j = await gh("GET", `/repos/${repo}/contents/${encPath(f.path)}?ref=${encodeURIComponent(branch)}`);
    const item = JSON.parse(C.utf8d(C.b64d(j.content.replace(/\s/g, ""))));
    const o = await I.openItem(item, state.inboxKeys.privateJwk);
    it.task = cleanTask(o.task, id);
    it.sentAt = o.sentAt;
    it.sender = o.sender;
    it.kind = trusted(o.sender) ? "ok" : "unknown";
  } catch (e) {
    it.error = e.message || String(e);
  }
  try {
    const c = await gh("GET", `/repos/${repo}/commits?path=${encodeURIComponent(f.path)}&sha=${encodeURIComponent(branch)}&per_page=1`);
    if (c[0]) it.addedBy = (c[0].author && c[0].author.login) || (c[0].commit && c[0].commit.author && c[0].commit.author.name) || "";
  } catch (_) {}
  return it;
}

function trusted(sender) {
  return !!(state.inboxKeys && sender && state.inboxKeys.senders.some((s) => same(I.publicOf(s.publicKey), sender.publicKey)));
}

// A sender's task, cut down to the list's own fields. The status always starts as not started.
function cleanTask(t, id) {
  const str = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
  const lines = (a) => (Array.isArray(a) ? a : []).map((x) => str(x, 500)).filter(Boolean).slice(0, 20);
  return {
    id,
    title: str(t.title, 300) || "(no title)",
    issues: (Array.isArray(t.issues) ? t.issues : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 10),
    status: "not started",
    due: /^\d{4}-\d{2}-\d{2}$/.test(String(t.due || "")) ? t.due : "",
    people: lines(t.people),
    help: lines(t.help),
  };
}

const waitingItems = () => state.items.filter((it) => !state.decided.has(it.path));

function decide(it, action) {
  state.decided.set(it.path, { sha: it.sha, action, title: it.task ? it.task.title : "unreadable item" });
  if (action === "kept") {
    state.work.tasks.push(clone(it.task));
    state.open.add(it.id);
  }
  storeDraft();
  waitingItems().length ? inboxScreen() : mainScreen();
}

async function trustSender(sender) {
  const ok = await ask(
    "Trust this sender?",
    h(
      "div",
      null,
      h("p", null, `${sender.name || "Unnamed sender"}`),
      h("p", { class: "phrase" }, sender.fingerprint),
      h("p", { class: "muted" }, "Only if this matches the fingerprint the sender showed you somewhere else, such as on your Mac. Tasks it signs will then show as trusted. You still keep or dismiss each one.")
    ),
    "Trust"
  );
  if (!ok) return;
  state.inboxKeys.senders.push({ name: sender.name, publicKey: sender.publicKey, fingerprint: sender.fingerprint, added: todayISO() });
  state.inbox = { ...state.inbox, keys: await C.encryptJSON(state.dk, state.inboxKeys) };
  for (const it of state.items) if (it.kind === "unknown" && trusted(it.sender)) it.kind = "ok";
  await storeDraft();
  inboxScreen();
}

function inboxScreen() {
  const items = waitingItems();
  const card = (it) => {
    const t = it.task;
    const from =
      it.kind === "ok"
        ? h("p", { class: "ok" }, `From ${it.sender.name || "trusted sender"} · signed and trusted`)
        : it.kind === "unknown"
          ? h("p", { class: "warn" }, `Unknown sender: ${it.sender.name || "no name"} · ${it.sender.fingerprint}. Trust it only if you set it up yourself.`)
          : h("p", { class: "warn bad" }, `Can't be opened: ${it.error}`);
    const added = h("p", { class: "muted" }, [it.addedBy ? `Put on GitHub by ${it.addedBy}` : "", it.sentAt ? ` · ${it.sentAt.slice(0, 10)}` : ""].join(""));
    const body = t
      ? [
          h("p", { class: "title" }, t.title),
          t.due ? h("p", { class: "muted" }, "Due " + shortDate(t.due)) : null,
          t.people.length ? [h("h4", null, "Talk to"), h("ul", null, t.people.map((p) => h("li", null, linkify(p))))] : null,
          t.help.length ? [h("h4", null, "Helps to know"), h("ul", null, t.help.map((p) => h("li", null, linkify(p))))] : null,
          t.issues.length ? h("p", { class: "muted" }, "Issues: " + t.issues.map((n) => "#" + n).join(", ")) : null,
        ]
      : null;
    const buttons =
      it.kind === "ok"
        ? [h("button", { class: "ghost", onclick: () => decide(it, "dismissed") }, "Dismiss"), h("button", { class: "primary", onclick: () => decide(it, "kept") }, "Keep")]
        : it.kind === "unknown"
          ? [h("button", { class: "ghost", onclick: () => decide(it, "dismissed") }, "Dismiss"), h("button", { onclick: () => trustSender(it.sender) }, "Trust sender…")]
          : [h("button", { class: "danger", onclick: () => decide(it, "deleted") }, "Delete")];
    return h("li", { class: "card inbox-item" }, h("div", { class: "card-body" }, from, body, added, h("div", { class: "row end" }, buttons)));
  };
  screen(
    h("header", { class: "top" }, h("div", null, h("h1", null, "Inbox"), h("p", { class: "sub" }, `${items.length} waiting`)), h("button", { class: "ghost", onclick: mainScreen }, "Back")),
    h(
      "main",
      { class: "pad" },
      h("p", { class: "muted" }, "Kept tasks go to the end of your list. Nothing is saved, and nothing leaves the inbox on GitHub, until you review and save."),
      items.length ? h("ol", { class: "tasks" }, items.map(card)) : h("p", { class: "empty" }, "The inbox is empty.")
    )
  );
}

// The data key normally stays the same. Check it still opens the remote copy.
async function reopenKey(env) {
  try {
    await C.decryptJSON(state.dk, { iv: env.iv, ct: env.ciphertext });
    return state.dk;
  } catch (_) {
    throw new Error("The list on GitHub uses a different key. Use Forget this phone, then unlock again.");
  }
}

// ---- main screen ------------------------------------------------------------------------

function mainScreen() {
  const tasks = state.work.tasks;
  const done = tasks.filter((t) => t.status === "done").length;
  const today = todayISO();
  const week = addDays(today, 7);
  const notDone = (t) => t.status !== "done";
  const filters = [
    ["open", "Not done", notDone],
    ["done", "Done", (t) => t.status === "done"],
    ["all", "All", () => true],
    ["overdue", "Overdue", (t) => notDone(t) && t.due && t.due < today],
    ["week", "Due in 7 days", (t) => notDone(t) && t.due && t.due <= week],
    ["not started", "To do", (t) => t.status === "not started"],
    ["in progress", "Doing", (t) => t.status === "in progress"],
  ];
  const test = (filters.find((f) => f[0] === state.filter) || filters[0])[2];
  let shown = tasks.map((t, i) => ({ t, i })).filter(({ t }) => test(t));
  if (state.filter === "done") {
    shown.sort((a, b) => (b.t.doneAt || "").localeCompare(a.t.doneAt || "") || a.i - b.i);
  } else if (state.sort === "due") {
    // Soonest first; tasks with no date go last, in priority order.
    shown.sort((a, b) => (a.t.due || "9999") .localeCompare(b.t.due || "9999") || a.i - b.i);
  }
  const list = h("ol", { class: "tasks" });
  shown.forEach(({ t, i }) => list.append(taskCard(t, i)));
  if (!list.children.length) list.append(h("li", { class: "empty" }, state.filter === "open" ? "All done. 🎉" : "Nothing here."));
  const finished = tasks
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => t.status === "done")
    .sort((a, b) => (b.t.doneAt || "").localeCompare(a.t.doneAt || "") || a.i - b.i);
  const completed =
    state.filter === "open" && finished.length
      ? h(
          "details",
          { class: "completed", open: state.showCompleted || null, ontoggle: (e) => (state.showCompleted = e.target.open) },
          h("summary", null, `Completed (${finished.length})`),
          h("ol", { class: "tasks" }, finished.map(({ t, i }) => taskCard(t, i)))
        )
      : null;
  const setView = (k, v) => {
    state[k] = v;
    writeLocal("tt.view", { filter: state.filter, sort: state.sort });
    mainScreen();
  };

  const pending = pendingChanges();
  const waiting = waitingItems().length;
  const bar = pending.length
    ? h(
        "div",
        { class: "savebar" },
        h("span", null, `${pending.length} unsaved change${pending.length > 1 ? "s" : ""}`),
        h("button", { class: "ghost", onclick: discard }, "Undo all"),
        h("button", { class: "primary", onclick: review }, "Review")
      )
    : null;

  screen(
    h(
      "header",
      { class: "top" },
      h("div", null, h("h1", null, "Prabhakar's Work"), h("p", { class: "sub" }, `${done} of ${tasks.length} done`)),
      h(
        "div",
        { class: "row" },
        h("button", { class: "icon", title: "Refresh", "aria-label": "Refresh", onclick: () => refresh(false) }, "⟳"),
        h("button", { class: "icon", title: "Settings", "aria-label": "Settings", onclick: settingsScreen }, "⚙"),
        h("button", { class: "icon", title: "Lock", "aria-label": "Lock", onclick: lock }, "🔒")
      )
    ),
    tokenDaysLeft() !== null && tokenDaysLeft() <= 7
      ? h("button", { class: "notice" + (tokenDaysLeft() < 0 ? " bad" : ""), onclick: settingsScreen }, "GitHub token: " + tokenExpiryText() + " Tap to change it.")
      : null,
    state.inboxWarning ? h("button", { class: "notice bad", onclick: settingsScreen }, state.inboxWarning) : null,
    waiting ? h("button", { class: "notice", onclick: inboxScreen }, `📥 ${waiting} new task${waiting > 1 ? "s" : ""} in the inbox. Tap to review.`) : null,
    h("div", { class: "progress", "aria-hidden": "true" }, h("div", { style: `width:${tasks.length ? (100 * done) / tasks.length : 0}%` })),
    h(
      "nav",
      { class: "filters" },
      filters.map(([k, label, f]) => {
        const n = tasks.filter(f).length;
        return h("button", { class: state.filter === k ? "chip on" : "chip", "aria-pressed": String(state.filter === k), onclick: () => setView("filter", k) }, `${label} ${n}`);
      })
    ),
    h(
      "div",
      { class: "sortbar" },
      h("span", { class: "muted" }, `Showing ${shown.length} · sort by`),
      h(
        "div",
        { class: "seg small", role: "group", "aria-label": "Sort" },
        [
          ["priority", "Priority"],
          ["due", "Due date"],
        ].map(([k, label]) => h("button", { class: state.sort === k ? "on" : "", "aria-pressed": String(state.sort === k), onclick: () => setView("sort", k) }, label))
      )
    ),
    h("main", null, list, completed),
    h("button", { class: "fab", "aria-label": "Add task", onclick: () => editScreen(null) }, "+"),
    bar
  );
  state.onMain = true;
}

// Everything waiting to be saved: list changes, inbox decisions and inbox key changes.
function pendingChanges() {
  const out = dirty() ? changes() : [];
  let cleared = 0;
  for (const d of state.decided.values()) {
    if (d.action === "dismissed") out.push(["remove", `Inbox: dismissed "${d.title}"`]);
    else if (d.action === "deleted") out.push(["remove", "Inbox: deleted an item that couldn't be opened"]);
    cleared++;
  }
  if (cleared) out.push(["move", `Inbox: clear ${cleared} item${cleared > 1 ? "s" : ""} from GitHub`]);
  if (inboxDirty()) out.push(["edit", "Inbox keys: trusted senders changed, or the inbox key put back"]);
  return out;
}

function statusClass(s) {
  return "st-" + s.replace(" ", "-");
}

function taskCard(t, i) {
  const open = state.open.has(t.id);
  const toggle = () => {
    open ? state.open.delete(t.id) : state.open.add(t.id);
    mainScreen();
  };
  const head = h(
    "button",
    { class: "card-head", "aria-expanded": String(open), onclick: toggle },
    h("span", { class: "num", title: "Priority " + (i + 1) }, "P" + (i + 1)),
    h(
      "span",
      { class: "title" },
      h("span", { class: "t" }, t.title),
      h(
        "span",
        { class: "meta" },
        h("span", { class: "pill " + statusClass(t.status) }, t.status),
        t.status === "done" && t.doneAt ? h("span", { class: "donedate" }, "✓ done " + shortDate(t.doneAt)) : null,
        t.due && t.status !== "done" ? h("span", { class: "due" + (t.due < todayISO() ? " late" : "") }, dueText(t)) : null,
        t.people.length ? h("span", null, "👤 " + t.people.length) : null
      )
    )
  );
  const li = h("li", { class: "card " + statusClass(t.status) + (open ? " open" : "") }, head);
  if (!open) return li;

  const seg = h(
    "div",
    { class: "seg", role: "group", "aria-label": "Status" },
    STATUSES.map((s) =>
      h(
        "button",
        {
          class: t.status === s ? "on " + statusClass(s) : "",
          "aria-pressed": String(t.status === s),
          onclick: () => {
            if (s === "done" && t.status !== "done") t.doneAt = todayISO();
            if (s !== "done") delete t.doneAt;
            t.status = s;
            changed();
          },
        },
        s === "not started" ? "Not started" : s === "in progress" ? "In progress" : "Done"
      )
    )
  );

  const repo = state.settings.repo;
  const body = h(
    "div",
    { class: "card-body" },
    seg,
    t.people.length ? h("section", null, h("h3", null, "Talk to"), h("ul", { class: "people" }, t.people.map((p) => h("li", null, linkify(p))))) : null,
    t.help.length ? h("section", null, h("h3", null, "Helps to know"), h("ul", { class: "help" }, t.help.map((x) => h("li", null, linkify(x))))) : null,
    t.issues.length
      ? h(
          "section",
          null,
          h("h3", null, "GitHub"),
          h(
            "div",
            { class: "row wrap" },
            t.issues.map((n) => h("a", { class: "chip", href: `https://github.com/${repo}/issues/${n}`, target: "_blank", rel: "noopener noreferrer" }, "#" + n))
          )
        )
      : null,
    state.sort !== "priority"
      ? h("div", { class: "row wrap order" }, h("span", { class: "muted grow" }, `Priority ${i + 1}. Sort by Priority to move it.`), h("button", { onclick: () => editScreen(t.id) }, "Edit"))
      : h(
      "div",
      { class: "row wrap order" },
      h("button", { disabled: i === 0, onclick: () => move(i, 0) }, "⤒ Top"),
      h("button", { disabled: i === 0, onclick: () => move(i, i - 1) }, "↑ Up"),
      h("button", { disabled: i === state.work.tasks.length - 1, onclick: () => move(i, i + 1) }, "↓ Down"),
      h("button", { onclick: () => moveTo(i) }, "Move to…"),
      h("button", { onclick: () => editScreen(t.id) }, "Edit")
    )
  );
  li.append(body);
  return li;
}

function todayISO() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function tokenDaysLeft() {
  if (!state.tokenExpires) return null;
  return Math.round((Date.parse(state.tokenExpires + "T00:00:00Z") - Date.parse(todayISO() + "T00:00:00Z")) / 86400000);
}

function tokenExpiryText() {
  const d = tokenDaysLeft();
  if (d === null) return "Expiry date not set.";
  if (d < 0) return `Expired on ${shortDate(state.tokenExpires)}. Make a new token.`;
  if (d === 0) return "Expires today.";
  return `Expires ${shortDate(state.tokenExpires)}, in ${d} day${d === 1 ? "" : "s"}.`;
}

// Classic tokens report their scopes in a header; fine-grained tokens don't.
async function tokenReach() {
  const r = await fetch("https://api.github.com/user", {
    cache: "no-store",
    headers: { Authorization: "Bearer " + state.token, Accept: "application/vnd.github+json" },
  });
  if (r.status === 401) return { bad: true };
  const scopes = r.headers.get("X-OAuth-Scopes");
  return { classic: scopes !== null, scopes: (scopes || "").split(",").map((x) => x.trim()).filter(Boolean) };
}

function shortDate(iso) {
  return new Date(iso + "T00:00:00Z").toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
}

function dueText(t) {
  const days = Math.round((Date.parse(t.due + "T00:00:00Z") - Date.parse(todayISO() + "T00:00:00Z")) / 86400000);
  const date = new Date(t.due + "T00:00:00Z").toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
  if (t.status === "done") return "due " + date;
  if (days < 0) return `${date} · ${-days} day${days === -1 ? "" : "s"} late`;
  if (days === 0) return `${date} · today`;
  if (days === 1) return `${date} · tomorrow`;
  return `${date} · in ${days} days`;
}

function changed() {
  storeDraft();
  mainScreen();
}

function move(from, to) {
  const a = state.work.tasks;
  const [t] = a.splice(from, 1);
  a.splice(Math.max(0, Math.min(a.length, to)), 0, t);
  changed();
}

async function moveTo(i) {
  const n = state.work.tasks.length;
  const input = h("input", { type: "number", min: "1", max: String(n), value: String(i + 1), inputmode: "numeric" });
  if (!(await ask("Move to position", h("label", null, `1 to ${n}`, input), "Move"))) return;
  const to = parseInt(input.value, 10);
  if (to >= 1 && to <= n) move(i, to - 1);
}

async function discard() {
  if (await ask("Undo all changes?", h("p", null, "Goes back to the list as saved on GitHub."), "Undo all", true)) {
    state.work = clone(state.base);
    state.decided.clear();
    state.inbox = clone(state.savedInbox);
    await openInboxKeys();
    await loadInbox().catch(() => {});
    changed();
  }
}

async function clearDecided() {
  const { repo, branch } = state.settings;
  let failed = 0;
  for (const [path, d] of [...state.decided]) {
    try {
      await gh("DELETE", `/repos/${repo}/contents/${encPath(path)}`, { message: "Clear inbox item", sha: d.sha, branch });
    } catch (e) {
      if (e.status !== 404) {
        failed++;
        continue;
      }
    }
    state.decided.delete(path);
    state.items = state.items.filter((it) => it.path !== path);
  }
  return failed;
}

async function review() {
  const list = pendingChanges();
  const icons = { add: "＋", remove: "−", done: "✓", status: "●", move: "↕", edit: "✎" };
  const ok = await ask(
    "Save these changes to GitHub?",
    h(
      "div",
      null,
      h("ul", { class: "diff" }, list.map(([k, text]) => h("li", { class: "d-" + k }, h("span", { class: "di" }, icons[k]), text))),
      h("p", { class: "muted" }, `Encrypted on this phone, then committed to ${state.settings.branch} in ${state.settings.repo}.`)
    ),
    "Save to GitHub"
  );
  if (!ok) return;
  state.busy++;
  try {
    if (dirty() || inboxDirty()) {
      const env = await envelope(state.work);
      state.sha = await putRemote(env, state.sha, "Update encrypted task list");
      state.base = clone(state.work);
      state.savedInbox = clone(state.inbox);
      state.inboxWarning = "";
      await storeVault();
    }
    // The list is saved; now clear the inbox items that were kept or dismissed.
    const failed = await clearDecided();
    toast(failed ? `Saved. ${failed} inbox item${failed > 1 ? "s" : ""} couldn't be cleared; they'll be offered again.` : "Saved to GitHub.", !!failed);
    mainScreen();
  } catch (e) {
    toast(conflictError(e).message, true);
  } finally {
    state.busy--;
    lockIfLeft();
  }
}

// ---- add / edit -------------------------------------------------------------------------

function editScreen(id) {
  const existing = id ? state.work.tasks.find((t) => t.id === id) : null;
  const t = existing || { id: "t" + Date.now().toString(36), title: "", issues: [], status: "not started", due: "", people: [], help: [] };
  const title = h("textarea", { rows: "2", value: t.title });
  const due = h("input", { type: "date", value: t.due });
  const issues = h("input", { value: t.issues.join(", "), inputmode: "numeric", placeholder: "12, 15" });
  const people = h("textarea", { rows: "4", value: t.people.join("\n"), placeholder: "Alok: decides\nLhakpa Lama (NAAMII): their side" });
  const help = h("textarea", { rows: "5", value: t.help.join("\n"), placeholder: "Links, context, what must happen first" });
  const pos = h("input", { type: "number", min: "1", inputmode: "numeric", value: existing ? "" : String(state.work.tasks.length + 1) });
  const lines = (s) => s.value.split("\n").map((x) => x.trim()).filter(Boolean);

  const save = () => {
    if (!title.value.trim()) return toast("Give the task a title.", true);
    const next = {
      ...t,
      title: title.value.trim(),
      due: due.value,
      issues: issues.value.split(/[^\d]+/).map(Number).filter((n) => n > 0),
      people: lines(people),
      help: lines(help),
    };
    const a = state.work.tasks;
    if (existing) a[a.indexOf(existing)] = next;
    else {
      const p = Math.max(1, Math.min(a.length + 1, parseInt(pos.value, 10) || a.length + 1));
      a.splice(p - 1, 0, next);
      state.open.add(next.id);
    }
    changed();
  };
  const remove = async () => {
    if (await ask("Remove this task?", h("p", null, t.title), "Remove", true)) {
      state.work.tasks = state.work.tasks.filter((x) => x.id !== t.id);
      changed();
    }
  };

  screen(
    h("header", { class: "top" }, h("h1", null, existing ? "Edit task" : "New task")),
    h(
      "main",
      { class: "pad" },
      h("label", null, "Task", title),
      existing ? null : h("label", null, "Priority (position in the list)", pos),
      h("label", null, "Due date (optional)", due),
      h("label", null, "Talk to: one person per line, with why", people),
      h("label", null, "Helps to know: one item per line; links work", help),
      h("label", null, "GitHub issue numbers", issues),
      h("p", { class: "muted" }, "Changes stay on this phone until you review and save them."),
      h(
        "div",
        { class: "row end" },
        existing ? h("button", { class: "danger", onclick: remove }, "Remove") : null,
        h("span", { class: "grow" }),
        h("button", { class: "ghost", onclick: mainScreen }, "Cancel"),
        h("button", { class: "primary", onclick: save }, existing ? "Done" : "Add")
      )
    )
  );
  title.focus();
}

// ---- settings ---------------------------------------------------------------------------

function inboxSettings() {
  const setup = h("button", { class: "wide" }, state.inbox ? "Set up the inbox again" : "Set up the inbox");
  setup.onclick = busy(setup, "Working…", async () => {
    if (state.inbox && !(await ask("Replace the inbox key?", h("p", null, "Tasks already waiting in the inbox can't be opened after this, and each sender must be paired again."), "Replace", true))) return;
    if (!(await ask("Save the inbox key to GitHub?", h("p", null, "Adds the inbox's public key to your list's file, so senders you trust can lock new tasks to it. The list itself doesn't change."), "Save"))) return;
    const k = await I.newInboxKeys();
    const keys = { privateJwk: k.privateJwk, senders: state.inboxKeys ? state.inboxKeys.senders : [] };
    const old = [state.inbox, state.inboxKeys, state.inboxWarning];
    state.inbox = { publicKey: k.publicJwk, keys: await C.encryptJSON(state.dk, keys), created: todayISO() };
    state.inboxKeys = keys;
    state.inboxWarning = "";
    try {
      await saveWraps(state.wraps, "Set up the inbox of the encrypted task list");
    } catch (e) {
      [state.inbox, state.inboxKeys, state.inboxWarning] = old;
      throw e;
    }
    await loadInbox().catch(() => {});
    toast("Inbox set up.");
    settingsScreen();
  });

  if (!state.inbox || !state.inboxKeys) {
    return h(
      "section",
      null,
      h("h3", null, "Inbox for new tasks"),
      state.inboxWarning ? h("p", { class: "warn bad" }, state.inboxWarning) : null,
      h("p", { class: "muted" }, "Lets a sender you trust, such as Claude on your Mac, add tasks for you to review. Senders can lock tasks to the inbox but can't read your list."),
      setup
    );
  }

  const fp = h("p", { class: "phrase" }, "…");
  I.fingerprint(state.inbox.publicKey).then((x) => (fp.textContent = x));
  const senders = state.inboxKeys.senders.map((sn) =>
    h(
      "li",
      null,
      `${sn.name || "Unnamed sender"} · ${sn.fingerprint}`,
      h("small", null, " added " + (sn.added || "")),
      " ",
      h(
        "button",
        {
          class: "link",
          onclick: async () => {
            if (!(await ask("Stop trusting this sender?", h("p", null, `${sn.name} · ${sn.fingerprint}. Its tasks will show as from an unknown sender. Save to make it final.`), "Stop trusting", true))) return;
            state.inboxKeys.senders = state.inboxKeys.senders.filter((x) => x !== sn);
            state.inbox = { ...state.inbox, keys: await C.encryptJSON(state.dk, state.inboxKeys) };
            for (const it of state.items) if (it.kind === "ok" && !trusted(it.sender)) it.kind = "unknown";
            await storeDraft();
            settingsScreen();
          },
        },
        "Remove"
      )
    )
  );
  return h(
    "section",
    null,
    h("h3", null, "Inbox for new tasks"),
    state.inboxWarning ? h("p", { class: "warn bad" }, state.inboxWarning) : null,
    h("p", null, "Inbox fingerprint. A sender must show this same code before it sends anything:"),
    fp,
    h("p", null, `Inbox folder: ${inboxDir()}/`),
    h("h4", null, "Trusted senders"),
    senders.length ? h("ul", null, senders) : h("p", { class: "muted" }, "None yet. Trust a sender from its first task in the inbox, after checking its fingerprint."),
    inboxDirty() ? h("p", { class: "warn" }, "Unsaved inbox changes. Go back and save.") : null,
    setup
  );
}

function settingsScreen() {
  const s = state.settings;
  const keys = state.wraps.map((w) =>
    h("li", null, w.type === "passkey" ? `Fingerprint: ${w.label || "phone"}` : "Recovery phrase", h("small", null, " added " + (w.created || "")))
  );

  const addPk = h("button", { class: "wide" }, "Add this phone's fingerprint");
  addPk.onclick = busy(addPk, "Waiting…", async () => {
    const pk = await C.addPasskey(state.dk, deviceLabel());
    if (!(await ask("Save the new key to GitHub?", h("p", null, "Adds a fingerprint key. The list itself doesn't change."), "Save"))) return;
    await saveWraps([...state.wraps, pk], "Add a passkey to the encrypted task list");
    toast("Fingerprint added.");
    settingsScreen();
  });

  const newRec = h("button", { class: "wide" }, "Make a new recovery phrase");
  newRec.onclick = busy(newRec, "Working…", async () => {
    if (!(await ask("Replace the recovery phrase?", h("p", null, "The old phrase stops working once the new one is saved."), "Continue", true))) return;
    const phrase = C.newPhrase();
    const rec = await C.recoveryWrap(state.dk, phrase);
    await phraseScreen(phrase);
    try {
      if (!(await ask("Save the new phrase's key to GitHub?", h("p", null, "The old phrase keeps working until you save. The list itself doesn't change."), "Save"))) return;
      await saveWraps([...state.wraps.filter((w) => w.type !== "recovery"), rec], "Replace the recovery key of the encrypted task list");
      toast("New recovery phrase saved.");
    } finally {
      settingsScreen();
    }
  });

  const reach = h("p", { class: "muted" }, "Checking what this token can reach…");
  tokenReach()
    .then((r) => {
      if (r.bad) {
        reach.className = "warn bad";
        reach.textContent = "GitHub no longer accepts this token. Make a new one and paste it below.";
      } else if (r.classic && r.scopes.includes("repo")) {
        reach.className = "warn";
        reach.textContent =
          "This is a classic token with the repo scope. It can read, change and delete every repository your GitHub account can reach, not only this list. Keep its expiry short, never paste it anywhere else, and delete it on GitHub at once if this phone is lost.";
      } else if (r.classic) {
        reach.className = "muted";
        reach.textContent = "Classic token with scopes: " + (r.scopes.join(", ") || "none") + ".";
      } else {
        reach.className = "ok";
        reach.textContent = "Fine-grained token: it reaches only the repositories chosen when it was made.";
      }
    })
    .catch(() => (reach.textContent = "Couldn't check the token (offline?)."));

  const expiry = h("p", { class: tokenDaysLeft() !== null && tokenDaysLeft() <= 7 ? "warn" : "" }, tokenExpiryText());
  const expInput = h("input", { type: "date", value: state.tokenExpires || "" });
  const expBtn = h("button", null, "Save date");
  expBtn.onclick = busy(expBtn, "Saving…", async () => {
    state.tokenExpires = expInput.value;
    await storeVault();
    settingsScreen();
    toast("Expiry date saved.");
  });

  const newToken = h("input", { type: "password", placeholder: "new token", autocomplete: "off" });
  const newExp = h("input", { type: "date" });
  const tokBtn = h("button", { class: "wide" }, "Change token");
  tokBtn.onclick = busy(tokBtn, "Checking…", async () => {
    const old = state.token;
    state.token = newToken.value.replace(/\s+/g, "");
    if (!state.token) {
      state.token = old;
      throw new Error("Paste the new token first.");
    }
    try {
      await checkAccess();
    } catch (e) {
      state.token = old;
      throw e;
    }
    state.tokenExpires = newExp.value;
    await storeVault();
    toast("Token changed.");
    settingsScreen();
  });

  const exportBtn = h("button", { class: "wide" }, "Download an unencrypted copy");
  exportBtn.onclick = async () => {
    if (!(await ask("Download unencrypted?", h("p", null, "The file is readable by anyone who gets it. Delete it when you're done."), "Download", true))) return;
    const blob = new Blob([JSON.stringify(state.base, null, 2)], { type: "application/json" });
    const a = h("a", { href: URL.createObjectURL(blob), download: "tasks.json" });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const forget = h("button", { class: "danger wide" }, "Forget this phone");
  forget.onclick = async () => {
    if (await ask("Forget this phone?", h("p", null, "Removes the encrypted copy and token from this phone. The list on GitHub is not touched."), "Forget", true)) {
      localStorage.removeItem("tt.vault");
      state.dk = state.token = null;
      connectScreen();
    }
  };

  const inboxSection = inboxSettings();

  screen(
    h("header", { class: "top" }, h("h1", null, "Settings"), h("button", { class: "ghost", onclick: mainScreen }, "Back")),
    h(
      "main",
      { class: "pad" },
      h(
        "section",
        null,
        h("h3", null, "Where the list lives"),
        h("p", null, `${s.repo}, branch ${s.branch}, ${s.path}`),
        h("p", null, h("a", { href: `https://github.com/${s.repo}/commits/${encodeURIComponent(s.branch)}`, target: "_blank", rel: "noopener noreferrer" }, "Save history on GitHub"), " · each save is one entry. The file itself is encrypted, so GitHub shows only scrambled text.")
      ),
      h("section", null, h("h3", null, "Keys that open the list"), h("ul", null, keys), addPk, newRec),
      h(
        "section",
        null,
        h("h3", null, "GitHub token"),
        reach,
        expiry,
        h("label", null, "Expires on", h("div", { class: "row" }, expInput, expBtn)),
        h("p", null, h("a", { href: "https://github.com/settings/tokens", target: "_blank", rel: "noopener noreferrer" }, "Your tokens on GitHub"), " · delete one there to stop it working at once."),
        h("label", null, "New token", newToken),
        h("label", null, "New token expires on", newExp),
        tokBtn
      ),
      inboxSection,
      h("section", null, h("h3", null, "This phone"), h("p", { class: "muted" }, "Locks the moment you leave the app. Unsaved changes are kept, encrypted."), exportBtn, forget)
    )
  );
}

start();
