#!/usr/bin/env node
// Sends tasks to the inbox of an encrypted task list, for the owner to keep or dismiss in
// the app. It can lock tasks to the inbox but can never read the list.
//
//   node tools/send-task.mjs init [--name "Claude on Prabhakar's Mac"]
//       Makes this machine's signing key and shows its fingerprint.
//   node tools/send-task.mjs pin --repo owner/repo --fingerprint XXXX-XXXX-XXXX-XXXX
//       Checks the inbox key against the fingerprint shown in the app's Settings, and
//       remembers it. Sending stops if the key ever changes.
//   node tools/send-task.mjs send --repo owner/repo tasks.json
//       Sends each task in the file: { "tasks": [ { "title": ..., "due": ..., "people": [...],
//       "help": [...], "issues": [...] } ] }, or a single task object.
//
// Options for pin and send: --branch (default tasks), --path (default tasks/tasks.enc.json).
// GitHub access is through the gh command line, with whatever login it already has.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as I from "../inbox-crypto.js";

const DIR = join(homedir(), ".config", "work-tasks-inbox");
const SENDER = join(DIR, "sender.json");
const PINS = join(DIR, "pins.json");

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[++i];
    else out._.push(argv[i]);
  }
  return out;
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function readJSON(p, fallback) {
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : fallback;
}

function writePrivate(p, value) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  chmodSync(DIR, 0o700);
  writeFileSync(p, JSON.stringify(value, null, 1) + "\n", { mode: 0o600 });
  chmodSync(p, 0o600);
}

function gh(path, method = "GET", body) {
  const a = ["api", "-X", method, "-H", "Accept: application/vnd.github+json", path];
  if (body) a.push("--input", "-");
  const r = spawnSync("gh", a, { input: body ? JSON.stringify(body) : undefined, encoding: "utf8" });
  if (r.status !== 0) {
    const e = new Error((r.stderr || r.stdout || "gh failed").trim());
    e.notFound = /HTTP 404/.test(r.stderr || "");
    throw e;
  }
  return r.stdout ? JSON.parse(r.stdout) : null;
}

const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");

function target(o) {
  if (!o.repo || !/^[\w.-]+\/[\w.-]+$/.test(o.repo)) fail("Give --repo owner/repo.");
  const branch = o.branch || "tasks";
  const path = (o.path || "tasks/tasks.enc.json").replace(/^\/+/, "");
  const i = path.lastIndexOf("/");
  const inbox = (i > 0 ? path.slice(0, i) + "/" : "") + "inbox";
  return { repo: o.repo, branch, path, inbox, key: `${o.repo}@${branch}:${path}` };
}

async function inboxKey(t) {
  let j;
  try {
    j = gh(`/repos/${t.repo}/contents/${encPath(t.path)}?ref=${encodeURIComponent(t.branch)}`);
  } catch (e) {
    fail(e.notFound ? `No list at ${t.path} on ${t.branch} in ${t.repo}.` : e.message);
  }
  const env = JSON.parse(Buffer.from(j.content, "base64").toString("utf8"));
  if (!env.inbox || !env.inbox.publicKey) fail("This list has no inbox yet. Set it up in the app: Settings, Inbox for new tasks.");
  const publicKey = I.publicOf(env.inbox.publicKey);
  return { publicKey, fingerprint: await I.fingerprint(publicKey) };
}

const normFp = (s) => String(s || "").toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

function cleanTask(t) {
  const str = (v) => String(v == null ? "" : v).trim();
  const list = (a) => (Array.isArray(a) ? a.map(str).filter(Boolean) : []);
  const task = {
    title: str(t.title),
    due: str(t.due),
    people: list(t.people),
    help: list(t.help),
    issues: (Array.isArray(t.issues) ? t.issues : []).map(Number).filter((n) => Number.isInteger(n) && n > 0),
  };
  if (!task.title) fail("Every task needs a title.");
  if (task.due && !/^\d{4}-\d{2}-\d{2}$/.test(task.due)) fail(`Due date must be YYYY-MM-DD: "${task.due}" in "${task.title}".`);
  return task;
}

async function main() {
  const o = args(process.argv.slice(2));
  const cmd = o._[0];

  if (cmd === "init") {
    if (existsSync(SENDER)) fail(`This machine already has a signing key: ${SENDER}. Use "whoami" to see it.`);
    const k = await I.newSenderKeys();
    writePrivate(SENDER, { name: o.name || "Claude on this Mac", privateJwk: k.privateJwk, publicJwk: k.publicJwk, created: new Date().toISOString().slice(0, 10) });
    console.log(`Signing key made: ${SENDER} (readable only by you)`);
    console.log(`Sender: ${o.name || "Claude on this Mac"}`);
    console.log(`Sender fingerprint: ${await I.fingerprint(k.publicJwk)}`);
    return;
  }

  if (cmd === "whoami") {
    const s = readJSON(SENDER, null);
    if (!s) fail('No signing key yet. Run "init" first.');
    console.log(`Sender: ${s.name}`);
    console.log(`Sender fingerprint: ${await I.fingerprint(s.publicJwk)}`);
    return;
  }

  if (cmd === "pin") {
    const t = target(o);
    if (!o.fingerprint) fail("Give --fingerprint with the inbox fingerprint shown in the app's Settings.");
    const k = await inboxKey(t);
    if (normFp(k.fingerprint) !== normFp(o.fingerprint)) fail(`The inbox key on GitHub is ${k.fingerprint}, not ${o.fingerprint}. Not pinned. If the app shows ${o.fingerprint}, the file on GitHub was changed by someone else.`);
    const pins = readJSON(PINS, {});
    pins[t.key] = k.fingerprint;
    writePrivate(PINS, pins);
    console.log(`Pinned ${t.key} to inbox ${k.fingerprint}.`);
    return;
  }

  if (cmd === "send") {
    const t = target(o);
    const s = readJSON(SENDER, null);
    if (!s) fail('No signing key yet. Run "init" first.');
    const pinned = readJSON(PINS, {})[t.key];
    if (!pinned) fail(`Not paired with ${t.key}. Run "pin" with the fingerprint from the app's Settings first.`);
    const k = await inboxKey(t);
    if (k.fingerprint !== pinned) fail(`STOP: the inbox key on GitHub is now ${k.fingerprint}, but ${pinned} was pinned. Someone may have swapped it. Nothing was sent. Check the fingerprint in the app's Settings.`);
    const file = o._[1];
    if (!file) fail("Give the tasks file to send.");
    const data = JSON.parse(readFileSync(file, "utf8"));
    const tasks = (Array.isArray(data.tasks) ? data.tasks : [data]).map(cleanTask);
    for (const task of tasks) {
      const item = await I.sealItem({ task, inboxPublicJwk: k.publicKey, sender: s });
      const name = randomBytes(9).toString("hex") + ".json";
      gh(`/repos/${t.repo}/contents/${encPath(t.inbox + "/" + name)}`, "PUT", {
        message: "Add inbox item",
        branch: t.branch,
        content: Buffer.from(JSON.stringify(item) + "\n").toString("base64"),
      });
      console.log(`Sent: ${task.title}${task.due ? ` (due ${task.due})` : ""}  -> ${t.inbox}/${name}`);
    }
    console.log(`${tasks.length} task${tasks.length === 1 ? "" : "s"} sent to the inbox of ${t.repo}. Signed by ${s.name}.`);
    return;
  }

  fail("Usage: send-task.mjs init | whoami | pin --repo owner/repo --fingerprint XXXX-XXXX-XXXX-XXXX | send --repo owner/repo tasks.json");
}

main().catch((e) => fail(e.message || String(e)));
