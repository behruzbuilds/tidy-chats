#!/usr/bin/env node
// Reads Claude Code transcripts on this computer and reports what each chat is about, how full it is,
// and whether its folder holds unsaved work. Read-only: it never writes, deletes or uses the network.
//
//   node chats.mjs scan [--days N] [--project TEXT] [--limit N] [--app-list FILE] [--handoff NAME] [--no-git] [--json]
//   node chats.mjs show <id prefix> [--last N]

import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const HANDOFF_NAMES = ["DAVOM.md", "HANDOFF.md", "HOLAT.md", "STATUS.md", "NEXT.md"];
const SMALL_WINDOW = 200_000;
const LARGE_WINDOW = 1_000_000;
const FULL_AT = 0.8;

// People paste keys into chats. The report goes back into a chat, so they must not travel further.
const SECRETS = [
  [/\b\d{8,10}:[A-Za-z0-9_-]{30,}/g, "[bot token]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@]+@/gi, "$1:[password]@"],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-|rk_live_|sk_live_|AKIA|AIza)[A-Za-z0-9_-]{12,}/g, "[key]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, "[token]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key]"],
  [/\b((?:password|passwd|parol|secret|token|api[_-]?key)\s*[:=]\s*)\S+/gi, "$1[hidden]"],
  [/\b(?:\d{4}[ -]?){3}\d{4}\b/g, "[card number]"],
];

export function redact(text) {
  return SECRETS.reduce((t, [pattern, label]) => t.replace(pattern, label), text);
}

export function plainText(content) {
  const text = typeof content === "string"
    ? content
    : (content ?? []).filter((part) => part?.type === "text").map((part) => part.text).join(" ");
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/\s+/g, " ").trim();
}

// Rows such as task notifications arrive as user messages but start with a tag. They say nothing about the topic.
const isTyped = (text) => text !== "" && !text.startsWith("<") && !text.startsWith("[Request interrupted");

export async function readChat(file) {
  const chat = {
    id: basename(file, ".jsonl"), file, title: "", folder: "", first: "", last: "",
    model: "", tokens: 0, peak: 0, compactions: 0, asked: [], answers: [],
  };
  const visits = new Map();
  const lines = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
  for await (const line of lines) {
    // Transcripts reach 100 MB, mostly rows we do not need, so skip those before parsing.
    if (!/"type":"(?:user|assistant|system|custom-title|ai-title)"/.test(line)) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.customTitle || row.aiTitle) chat.title = row.customTitle || row.aiTitle;
    if (row.isSidechain) continue;
    if (row.type === "system" && row.subtype === "compact_boundary") chat.compactions += 1;
    if (row.type !== "user" && row.type !== "assistant") continue;
    if (row.cwd) visits.set(row.cwd, (visits.get(row.cwd) ?? 0) + 1);
    if (row.timestamp) { chat.first ||= row.timestamp; chat.last = row.timestamp; }

    const usage = row.message?.usage;
    if (usage) {
      const tokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      if (tokens > 0) { chat.tokens = tokens; chat.peak = Math.max(chat.peak, tokens); chat.model = row.message.model ?? chat.model; }
    }
    if (row.isMeta || row.isCompactSummary) continue;
    const text = plainText(row.message?.content);
    if (row.type === "user" && isTyped(text)) chat.asked.push(redact(text));
    if (row.type === "assistant" && text) chat.answers.push(redact(text));
  }
  // A chat steps into subfolders now and then. The folder it spent most rows in is its project.
  chat.visited = [...visits.keys()];
  chat.folder = [...visits].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  return chat;
}

// A transcript does not state its window size. A model that once went past 200k must have the large one.
export function addFullness(chats) {
  const large = new Set(chats.filter((c) => c.peak > SMALL_WINDOW).map((c) => c.model));
  for (const chat of chats) {
    chat.window = large.has(chat.model) ? LARGE_WINDOW : SMALL_WINDOW;
    chat.fullness = chat.tokens / chat.window;
    chat.full = chat.fullness >= FULL_AT;
  }
  return chats;
}

export function pick(list, count) {
  if (list.length <= count) return list;
  const step = (list.length - 1) / (count - 1);
  return Array.from({ length: count }, (_, i) => list[Math.round(i * step)]);
}

const run = (args, cwd) => new Promise((done) => {
  // fsmonitor off: a repository's own config must not be able to start a program from a status check.
  execFile("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd, timeout: 15_000, maxBuffer: 1 << 26 },
    (error, stdout, stderr) => done({ ok: !error, out: stdout, err: stderr }));
});

function handoffNames(name) {
  if (name === undefined) return HANDOFF_NAMES;
  if (typeof name !== "string" || !name.trim() || name === "." || name === ".." || /[\\/:\x00-\x1f]/.test(name) || name.startsWith("--")) {
    throw new Error("--handoff needs a file name, not a path");
  }
  return [...new Set([...HANDOFF_NAMES, name])];
}

export async function folderState(folder, useGit = true, customHandoff) {
  const names = handoffNames(customHandoff);
  if (!folder || !existsSync(folder)) return { missing: true, notes: ["folder is gone"], handoff: [] };
  const handoff = ["", "docs"].flatMap((sub) => names.map((name) => join(sub, name))).filter((p) => existsSync(join(folder, p)));
  const notes = [];
  if (useGit) {
    const status = await run(["status", "--porcelain=v1", "--branch"], folder);
    if (status.ok) {
      const [head = "", ...rows] = status.out.split("\n").filter(Boolean);
      const untracked = rows.filter((r) => r.startsWith("??")).length;
      const ahead = head.match(/ahead (\d+)/)?.[1];
      if (rows.length - untracked) notes.push(`${rows.length - untracked} changed, not committed`);
      if (untracked) notes.push(`${untracked} not in git`);
      if (ahead) notes.push(`${ahead} commits not pushed`);
      if (!head.includes("...")) notes.push("branch has no remote copy");
    } else if (/not a git repository/.test(status.err)) {
      notes.push(existsSync(join(folder, ".git")) ? "git folder is damaged" : "no git");
    } else {
      notes.push("git check failed");
    }
  }
  return { missing: false, notes, handoff };
}

// The app's list may come with text around it, for example when a long tool result was saved to a file.
export function readAppList(text) {
  let list;
  try { list = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1)); } catch { /* reported below */ }
  if (!Array.isArray(list) || list.some((s) => !s?.sessionId)) throw new Error("--app-list needs the JSON list that list_sessions returned");
  return list;
}

// The app and the transcripts use different ids, and a rename in the app does not always reach the transcript.
// So a title alone misses chats: time, folder and title are weighed together.
export function matchApp(sessions, chats) {
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const pairs = [];
  for (const session of sessions) {
    for (const chat of chats) {
      const title = Boolean(chat.title) && chat.title === session.title;
      const time = Math.abs(Date.parse(chat.last) - Date.parse(session.lastActivityAt)) < 120_000;
      const folder = chat.visited.some((v) => same(v, session.cwd ?? ""));
      if (session.sessionId === `local_${chat.id}`) pairs.push({ session, chat, score: 10 });
      // A chat that went on after the list was made: the listed moment falls inside it.
      else if (!title && !time && folder && chat.first <= session.lastActivityAt && session.lastActivityAt <= chat.last) pairs.push({ session, chat, score: 2 });
      else if (title || (time && folder)) pairs.push({ session, chat, score: (title ? 4 : 0) + (time ? 4 : 0) + (folder ? 1 : 0) });
    }
  }
  pairs.sort((a, b) => b.score - a.score || b.chat.last.localeCompare(a.chat.last));
  const taken = new Set(); const found = new Map();
  for (const { session, chat } of pairs) {
    // A moved project keeps the same transcript under two folders, so compare ids and not files.
    if (found.has(session.sessionId) || taken.has(chat.id)) continue;
    found.set(session.sessionId, chat); taken.add(chat.id);
  }
  const parents = new Map(sessions.map((s) => [s.sessionId, s.title]));
  return {
    matched: sessions.filter((s) => found.has(s.sessionId)).map((s) => ({
      ...found.get(s.sessionId), title: s.title, appId: s.sessionId, last: s.lastActivityAt,
      marks: [
        (s.isRunning || s.state === "working") && "RUNNING", s.isArchived && "archived", s.pinned && "pinned",
        /title set by the user/i.test(s.label ?? "") && "title typed by the user",
        s.nestedUnder && `side chat of "${parents.get(s.nestedUnder) ?? s.nestedUnder}"`,
      ].filter(Boolean),
    })),
    unmatched: sessions.filter((s) => !found.has(s.sessionId)).map((s) => ({ appId: s.sessionId, title: s.title, folder: s.cwd })),
  };
}

export function transcripts(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap((dir) =>
    readdirSync(join(root, dir.name)).filter((f) => f.endsWith(".jsonl")).map((f) => {
      const file = join(root, dir.name, f);
      return { file, changed: statSync(file).mtimeMs };
    }));
}

async function inParallel(items, count, work) {
  const results = []; let next = 0;
  await Promise.all(Array.from({ length: count }, async () => {
    while (next < items.length) { const i = next++; results[i] = await work(items[i]); }
  }));
  return results;
}

const short = (text, length) => (text.length > length ? `${text.slice(0, length)}…` : text);

function options(args) {
  const found = { rest: [] };
  for (let i = 0; i < args.length; i += 1) {
    if (["--days", "--project", "--limit", "--last", "--root", "--app-list", "--handoff"].includes(args[i])) {
      const key = args[i].slice(2);
      found[key] = args[++i];
      if (key === "handoff" && found[key] === undefined) throw new Error("--handoff needs a file name");
    }
    else if (args[i].startsWith("--")) found[args[i].slice(2)] = true;
    else found.rest.push(args[i]);
  }
  for (const name of ["days", "limit", "last"]) {
    if (found[name] !== undefined && !(Number(found[name]) > 0)) throw new Error(`--${name} needs a number above 0`);
  }
  return found;
}

export async function scan(root, opts = {}) {
  handoffNames(opts.handoff);
  const sessions = opts["app-list"] ? readAppList(readFileSync(opts["app-list"], "utf8")) : null;
  let files = transcripts(root);
  if (opts.days) files = files.filter((f) => Date.now() - f.changed < opts.days * 86_400_000);
  const all = await inParallel(files, 4, (f) => readChat(f.file));
  // A chat started by a task has no typed request but can still hold work.
  let chats = addFullness(all).filter((c) => c.asked.length + c.answers.length > 0);
  let unmatched = [];
  if (sessions) ({ matched: chats, unmatched } = matchApp(sessions, chats));
  if (opts.project) chats = chats.filter((c) => c.folder.toLowerCase().includes(String(opts.project).toLowerCase()));
  chats.sort((a, b) => b.last.localeCompare(a.last));
  const total = chats.length;
  if (opts.limit) chats = chats.slice(0, Number(opts.limit));
  const names = [...new Set(chats.map((c) => c.folder))];
  const states = await inParallel(names, 4, (folder) => folderState(folder, !opts["no-git"], opts.handoff));
  return { total, chats, unmatched, folders: Object.fromEntries(names.map((name, i) => [name, states[i]])) };
}

function report({ total, chats, unmatched, folders }) {
  const out = [`${total} chats, ${chats.length} shown. "full" means ${FULL_AT * 100}% or more of a window whose size is estimated.`];
  for (const [folder, state] of Object.entries(folders)) {
    const facts = [...state.notes, state.handoff.length ? `handoff: ${state.handoff.join(", ")}` : "no handoff file"];
    out.push(`\n# ${folder || "(unknown folder)"} | ${facts.join("; ")}`);
    for (const chat of chats.filter((c) => c.folder === folder)) {
      const marks = [`${Math.round(chat.tokens / 1000)}k (${Math.round(chat.fullness * 100)}%)`];
      if (chat.full) marks.push("FULL");
      if (chat.compactions) marks.push(`compacted ${chat.compactions}x`);
      marks.push(...(chat.marks ?? []));
      const ids = [chat.appId, chat.id.slice(0, 8)].filter(Boolean).join(" | ");
      out.push(`- ${chat.title || "(no title)"} | ${ids} | ${chat.last.slice(0, 16)} | ${marks.join(", ")}`);
      out.push(`  asked: ${pick(chat.asked, 5).map((t) => short(t, 80)).join(" / ") || "(started by a task, nothing typed)"}`);
      out.push(`  ended: ${short(chat.answers.filter((t) => t.length > 100).at(-1) ?? chat.answers.at(-1) ?? "", 200)}`);
    }
  }
  if (unmatched.length) out.push("\n# In the app's list, but no transcript was found", ...unmatched.map((s) => `- ${s.title} | ${s.appId} | ${s.folder}`));
  return out.join("\n");
}

async function main(argv) {
  const [command, ...args] = argv;
  const opts = options(args);
  const root = resolve(opts.root ?? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects"));
  if (command === "scan") {
    const result = await scan(root, opts);
    if (!opts.json) return console.log(report(result));
    const chats = result.chats.map(({ asked, answers, file, visited, ...c }) => ({ ...c, asked: pick(asked, 5), ended: answers.at(-1) ?? "" }));
    return console.log(JSON.stringify({ ...result, chats }, null, 2));
  }
  if (command === "show" && opts.rest[0]) {
    const found = transcripts(root).filter((f) => basename(f.file).startsWith(opts.rest[0]));
    if (found.length === 0) throw new Error(`No chat starts with "${opts.rest[0]}"`);
    // Moving a project leaves a copy of its chats under the old folder name, so the newest copy is the real one.
    found.sort((a, b) => b.changed - a.changed);
    const ids = new Set(found.map((f) => basename(f.file)));
    if (ids.size > 1) throw new Error(`"${opts.rest[0]}" matches ${ids.size} chats, give more characters`);
    const chat = await readChat(found[0].file);
    const last = Number(opts.last ?? 5);
    console.log(`${chat.title || "(no title)"}\nfolder: ${chat.folder}\n${chat.first} to ${chat.last}\n\n## All requests`);
    chat.asked.forEach((text, i) => console.log(`${i + 1}. ${short(text, 300)}`));
    console.log(`\n## Last ${last} long answers`);
    for (const text of chat.answers.filter((t) => t.length > 200).slice(-last)) console.log(`\n${short(text, 4000)}`);
    return undefined;
  }
  console.log("Usage:\n  chats.mjs scan [--days N] [--project TEXT] [--limit N] [--app-list FILE] [--handoff NAME] [--no-git] [--json]\n  chats.mjs show <id> [--last N]");
  process.exitCode = 1;
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
