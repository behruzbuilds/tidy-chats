import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { addFullness, folderState, matchApp, pick, readAppList, readChat, redact, scan } from "../plugins/tidy-chats/scripts/chats.mjs";

const script = fileURLToPath(new URL("../plugins/tidy-chats/scripts/chats.mjs", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "tidy-chats-"));
after(() => rmSync(temp, { recursive: true, force: true }));

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });
const user = (text, extra = {}) => ({ type: "user", cwd: temp, timestamp: "2026-01-02T10:00:00Z", message: { content: text }, ...extra });
const answer = (text, tokens, extra = {}) => ({
  type: "assistant", cwd: temp, timestamp: "2026-01-02T11:00:00Z",
  message: { model: "model-a", content: [{ type: "text", text }], usage: { input_tokens: 10, cache_read_input_tokens: tokens - 10 } }, ...extra,
});

function save(root, id, rows) {
  const dir = join(root, "project"); mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n"));
  return file;
}

test("a chat is read: last title, tokens, compactions, only typed requests", async () => {
  const file = save(join(temp, "read"), "aaaa1111", [
    { type: "custom-title", customTitle: "Old" }, user("Build the page"), "not json {", user("<task-notification>x</task-notification>"),
    user("hidden", { isMeta: true }), user("subagent", { isSidechain: true }), answer("Done", 5000),
    { type: "system", subtype: "compact_boundary" }, user("summary", { isCompactSummary: true }),
    user("Now test it <system-reminder>secret rules</system-reminder>"), answer("Tested", 2000), { type: "custom-title", customTitle: "New" },
  ]);
  const chat = await readChat(file);
  assert.equal(chat.title, "New");
  assert.deepEqual(chat.asked, ["Build the page", "Now test it"]);
  assert.deepEqual(chat.answers, ["Done", "Tested"]);
  assert.deepEqual([chat.tokens, chat.peak, chat.compactions], [2000, 5000, 1]);
});

test("a short visit to a subfolder does not change the project", async () => {
  const file = save(join(temp, "folder"), "eeee5555", [user("One"), answer("Two", 10), user("Three", { cwd: join(temp, "sub") })]);
  assert.equal((await readChat(file)).folder, temp);
});

test("the window is estimated per model", () => {
  const chats = addFullness([
    { model: "big", peak: 900_000, tokens: 170_000 }, { model: "big", peak: 900_000, tokens: 900_000 }, { model: "small", peak: 170_000, tokens: 170_000 },
  ]);
  assert.deepEqual(chats.map((c) => c.full), [false, true, true]);
});

test("secrets are hidden, ordinary text stays", () => {
  // Joined at run time so that secret scanners do not flag this file.
  const bot = ["1234567890", "A".repeat(35)].join(":");
  for (const secret of [bot, `ghp_${"a".repeat(36)}`, "postgresql://app:hunter22@db:5432/x", "password: hunter22", "4111 1111 1111 1111"]) {
    const clean = redact(`before ${secret} after`);
    assert.ok(!clean.includes(secret) && !clean.includes("hunter22"), clean);
    assert.ok(clean.startsWith("before ") && clean.endsWith(" after"), clean);
  }
  const plain = "Open http://localhost:3000/admin at 10:30, version 0.24.2, 5 000 000 so'm";
  assert.equal(redact(plain), plain);
});

test("samples keep the first and the last request", () => {
  assert.deepEqual(pick([1, 2, 3, 4, 5, 6, 7, 8, 9], 3), [1, 5, 9]);
  assert.deepEqual(pick([1, 2], 5), [1, 2]);
});

test("folder state: unsaved work, handoff file, damaged and missing folders", async () => {
  const repo = join(temp, "repo"); mkdirSync(join(repo, "docs"), { recursive: true });
  git(repo, "init", "-q"); writeFileSync(join(repo, "a.txt"), "1"); git(repo, "add", "."); git(repo, "commit", "-qm", "first");
  writeFileSync(join(repo, "a.txt"), "2"); writeFileSync(join(repo, "b.txt"), "new"); writeFileSync(join(repo, "docs", "HOLAT.md"), "x");
  const state = await folderState(repo);
  assert.ok(state.notes.includes("1 changed, not committed"), state.notes.join());
  assert.ok(state.notes.includes("2 not in git"), state.notes.join());
  assert.ok(state.notes.includes("branch has no remote copy"));
  assert.deepEqual(state.handoff, [join("docs", "HOLAT.md")]);

  const broken = join(temp, "broken"); mkdirSync(join(broken, ".git"), { recursive: true });
  assert.deepEqual((await folderState(broken)).notes, ["git folder is damaged"]);
  assert.equal((await folderState(join(temp, "nowhere"))).missing, true);
});

const chat = (id, title, last, visited) => ({ id, title, last, visited, folder: visited[0] });
const session = (id, title, lastActivityAt, cwd, extra = {}) => ({ sessionId: `local_${id}`, title, lastActivityAt, cwd, ...extra });

test("app chats are found after a rename, by time and folder", () => {
  const { matched, unmatched } = matchApp(
    [
      session("1", "Shop: checkout", "2026-01-05T10:00:01Z", "C:\\shop"),
      session("2", "Blog: posts", "2026-01-04T10:00:00Z", "C:\\blog"),
      session("3", "Gone", "2026-01-01T10:00:00Z", "C:\\gone"),
    ],
    [
      chat("aaa", "continue", "2026-01-05T10:00:00Z", ["C:\\shop\\web", "c:\\shop"]),
      chat("bbb", "other project, same minute", "2026-01-05T10:00:00Z", ["C:\\other"]),
      chat("ccc", "Blog: posts", "2026-01-02T10:00:00Z", ["C:\\blog"]),
      chat("ddd", "Blog: posts", "2026-01-04T10:00:00Z", ["C:\\blog"]),
    ],
  );
  assert.deepEqual(matched.map((c) => [c.appId, c.id, c.title]), [["local_1", "aaa", "Shop: checkout"], ["local_2", "ddd", "Blog: posts"]]);
  assert.deepEqual(unmatched.map((s) => s.title), ["Gone"]);
});

test("a chat that went on after the list was made is found, unless a better match took it", () => {
  const live = { ...chat("live", "", "2026-01-05T12:00:00Z", ["C:\\a"]), first: "2026-01-05T09:00:00Z" };
  const now = session("1", "Tidy up", "2026-01-05T10:00:00Z", "C:\\a");
  assert.equal(matchApp([now], [live]).matched[0]?.id, "live");
  const exact = session("2", "Other", "2026-01-05T12:00:00Z", "C:\\a");
  assert.deepEqual(matchApp([now, exact], [live]).unmatched.map((s) => s.title), ["Tidy up"]);
});

test("one transcript is never given to two app chats, and marks are kept", () => {
  const { matched, unmatched } = matchApp(
    [
      session("p", "Same", "2026-01-05T10:00:00Z", "C:\\a", { state: "working", label: '"Same" (title set by the user)' }),
      session("q", "Same", "2026-01-03T10:00:00Z", "C:\\a", { nestedUnder: "local_p" }),
    ],
    [chat("x", "Same", "2026-01-05T10:00:00Z", ["C:\\a"]), chat("x", "Same", "2026-01-05T10:00:00Z", ["C:\\moved"])],
  );
  assert.deepEqual(matched.map((c) => c.marks), [["RUNNING", "title typed by the user"]]);
  assert.equal(unmatched.length, 1);
});

test("the app list is read even with text around it, and a wrong file is explained", () => {
  assert.equal(readAppList('Output:\n[{"sessionId":"local_1"}]\ndone').length, 1);
  for (const wrong of ["", "hello", '{"a":1}', "[1]"]) assert.throws(() => readAppList(wrong), /list_sessions/);
});

test("a chat started by a task is not lost", async () => {
  const root = join(temp, "task");
  save(root, "ffff6666", [user("<scheduled-task>check</scheduled-task>"), answer("Checked", 1000)]);
  assert.deepEqual((await scan(root, { "no-git": true })).chats.map((c) => c.id), ["ffff6666"]);
});

test("scan leaves out empty chats and changes no transcript", async () => {
  const root = join(temp, "scan");
  const file = save(root, "bbbb2222", [user("Hello there"), answer("Hi", 1000)]);
  save(root, "cccc3333", [{ type: "custom-title", customTitle: "Empty" }]);
  const before = readFileSync(file, "utf8");
  const result = await scan(root, { "no-git": true });
  assert.deepEqual(result.chats.map((c) => c.id), ["bbbb2222"]);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("the command line works and explains mistakes", () => {
  const root = join(temp, "cli"); save(root, "dddd4444", [user("Fix the menu"), answer("Fixed", 1000)]);
  const cli = (...args) => execFileSync(process.execPath, [script, ...args, "--root", root], { encoding: "utf8", stdio: "pipe" });
  assert.match(cli("scan", "--no-git"), /dddd4444[\s\S]*Fix the menu/);
  assert.equal(JSON.parse(cli("scan", "--no-git", "--json")).total, 1);
  assert.match(cli("show", "dddd"), /1\. Fix the menu/);
  assert.throws(() => cli("show", "zzzz"), /No chat starts with/);
  assert.throws(() => cli("scan", "--days", "x"), /needs a number/);
});

test("scan recognizes a custom handoff name alongside the defaults", () => {
  const root = join(temp, "handoff-scan"), project = join(temp, "handoff-project");
  mkdirSync(join(project, "docs"), { recursive: true });
  save(root, "aaaa8888", [user("Continue", { cwd: project })]);
  writeFileSync(join(project, "HANDOFF.md"), "default");
  writeFileSync(join(project, "docs", "NOTES.md"), "custom");
  const cli = (...args) => execFileSync(process.execPath, [script, "scan", "--root", root, "--no-git", "--json", ...args], { encoding: "utf8", stdio: "pipe" });
  assert.deepEqual(JSON.parse(cli("--handoff", "NOTES.md")).folders[project].handoff, ["HANDOFF.md", join("docs", "NOTES.md")]);
  assert.deepEqual(JSON.parse(cli()).folders[project].handoff, ["HANDOFF.md"]);
  assert.deepEqual(JSON.parse(cli("--handoff", "HANDOFF.md")).folders[project].handoff, ["HANDOFF.md"]);
  assert.throws(() => cli("--handoff", "../NOTES.md"), /file name/);
  assert.throws(() => cli("--handoff"), /file name/);
});
