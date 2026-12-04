#!/usr/bin/env node
// grill-with-ui server. Plain Node, no dependencies, no build step.
//
//   new      --topic T [--intent I] [--doc P]         create a session folder under GRILL_HOME, print {session,key,project,id,doc,intent}
//   serve    --session DIR [--port N] [--host ADDR | --lan] [--open | --open-command P] [--detach]
//                                                   serve the page; append each Send to events.jsonl AND print the same
//                                                   line to stdout (this process is the agent's Monitor command).
//                                                   Without --port it retries the port it used last time, then falls
//                                                   back to an ephemeral one, so an open tab survives a restart.
//                                                   Loopback is the default: --lan listens on all interfaces and
//                                                   prints a LAN URL next to the localhost one; --host ADDR is the
//                                                   escape hatch. --open attempts to open the live page in a browser
//                                                   (best effort, never fails setup); --open-command P runs P with
//                                                   the URL as its argument instead of the OS opener.
//                                                   For --detach startup and reuse, see SKILL.md (Wait mode).
//   sessions [--all]                                list this project's sessions (newest first; --all adds finished ones)
//   pending  --session DIR                          print every Send past agent.handled (replay on resume)
//   wait     --session DIR [--after N] [--timeout S] block until a Send newer than seq N lands, print it, exit 0
//                                                   (exit 3 on timeout) — for agents without a Monitor tool
//   url      --session DIR [--timeout S] [--all]    print the running server's url (from server.json);
//                                                   --all also prints the LAN URL when the server exposes one
//   patch    --session DIR [--file P]               apply a JSON patch (stdin, or the file P) to state.json: merge,
//                                                   validate, write atomically, print one short summary line
//   servers  [--finished]                           list the grill servers running for every project under GRILL_HOME
//                                                   (--finished: only those whose grill is finished)
//   stop     --session DIR | --all [--finished]     stop a running server after checking its pid is that server;
//                                                   print one line per server stopped
//
// Session and global file inventory: README.md (Files).
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import tty from "node:tty";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const HOME = process.env.GRILL_HOME || path.join(os.homedir(), ".grill-with-ui");
// ui.json is global, not per session: the theme must survive a new grill on a new port.
const THEMES = ["system", "light", "dark"];
const uiFile = path.join(HOME, "ui.json");
const readTheme = () => {
  try { const t = JSON.parse(fs.readFileSync(uiFile, "utf8")).theme; return THEMES.includes(t) ? t : "system"; } catch { return "system"; }
};

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const k = a.slice(2), v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) o[k] = true; else { o[k] = v; i++; }
  }
  return o;
}
const print = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const die = (msg, code = 2) => { process.stderr.write(`grill: ${msg}\n`); process.exit(code); };
// Atomic: a temp file in the same folder, then rename, so a reader never sees half a file.
function writeJson(file, obj) {
  const text = JSON.stringify(obj, null, 2) + "\n";
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return Buffer.byteLength(text);
}
function mustSession(o) {
  if (!o.session || o.session === true) die("--session <dir> is required");
  const dir = path.resolve(o.session);
  if (!fs.existsSync(dir)) die(`no such session folder: ${dir}`);
  return dir;
}

// ---- session key: git common root (all worktrees share it), cwd outside git ----
function projectRoot(cwd) {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return fs.realpathSync(path.dirname(common));
  } catch { return fs.realpathSync(cwd); }
}
const keyOf = (root) => root.replace(/^[\\/]+/, "").replace(/[\\/:]+/g, "-");
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function cmdNew(o) {
  const project = projectRoot(process.cwd());
  const key = keyOf(project);
  const dir = path.join(HOME, "sessions", key);
  fs.mkdirSync(dir, { recursive: true });
  const id = stamp();
  let session = path.join(dir, id);
  for (let n = 2; fs.existsSync(session); n++) session = path.join(dir, `${id}-${n}`);
  fs.mkdirSync(session);
  const now = new Date().toISOString();
  writeJson(path.join(session, "state.json"), {
    topic: typeof o.topic === "string" ? o.topic : "",
    intent: typeof o.intent === "string" ? o.intent : "",
    doc: typeof o.doc === "string" ? o.doc : "",
    project, created: now, agent: { status: "working", since: now }, terms: [], questions: [],
  });
  fs.writeFileSync(path.join(session, "events.jsonl"), "");
  print({ session, key, project, id: path.basename(session), doc: typeof o.doc === "string" ? o.doc : "", intent: typeof o.intent === "string" ? o.intent : "" });
}

// ---- events.jsonl helpers ----
function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push({ line, ev: JSON.parse(line) }); } catch { /* partial or corrupt line: skip */ }
  }
  return out;
}
const lastSeq = (file) => readEvents(file).reduce((m, { ev }) => Math.max(m, Number(ev.seq) || 0), 0);
function readState(session) {
  try { return JSON.parse(fs.readFileSync(path.join(session, "state.json"), "utf8")); } catch { return null; }
}
const isOpen = (q) => q.status === "open" || q.status === "reopened";

// ---- sessions (for resume) ----
function cmdSessions(o) {
  const dir = path.join(HOME, "sessions", keyOf(projectRoot(process.cwd())));
  if (!fs.existsSync(dir)) return;
  const rows = [];
  for (const id of fs.readdirSync(dir)) {
    const session = path.join(dir, id);
    const st = readState(session);
    if (!st) continue;
    const qs = Array.isArray(st.questions) ? st.questions : [];
    rows.push({
      session, id, topic: st.topic || "", intent: st.intent || "", doc: st.doc || "", created: st.created || "", finished: st.finished || null,
      open: qs.filter(isOpen).length, answered: qs.filter((q) => q.status === "answered").length,
      handled: Number(st.agent && st.agent.handled) || 0, lastSeq: lastSeq(path.join(session, "events.jsonl")),
    });
  }
  rows.sort((a, b) => (b.created < a.created ? -1 : b.created > a.created ? 1 : b.id.localeCompare(a.id)));
  for (const r of rows) if (o.all || !r.finished) print(r);
}

// ---- pending (replay on resume) ----
function cmdPending(o) {
  const session = mustSession(o);
  const st = readState(session);
  const handled = Number(st && st.agent && st.agent.handled) || 0;
  for (const { line, ev } of readEvents(path.join(session, "events.jsonl"))) {
    if ((Number(ev.seq) || 0) > handled) process.stdout.write(line + "\n");
  }
}

// ---- listener: is an agent listening for sends? ----
// The page warns when no agent is listening, because sends then only queue. A sign of life is a
// heartbeat from a running `wait` (listener.json) or a patch (state.json's mtime: only the agent
// writes it). It counts for LISTENER_FRESH_MS: the wait loop re-runs `wait` every few seconds, so
// this spans the gap between one wait and the next, yet a listener that is gone shows within
// half a minute. A `serve` whose output a Monitor reads is itself the listener (see stdoutIsRead).
const LISTENER_FRESH_MS = 30_000;
const HEARTBEAT_MS = 2000;
// Does anything read what this process prints? Under a Monitor stdout is a pipe the harness
// reads. Detached (stdout is serve.log), sent to /dev/null or NUL, or left on a terminal, nobody
// is. If stdout cannot be inspected, assume a pipe: a false "nobody listening" is the worse error.
function stdoutIsRead() {
  if (tty.isatty(1)) return false;
  try { const s = fs.fstatSync(1); return !(s.isFile() || s.isCharacterDevice()); } catch { return true; }
}
function listenerOf(session, selfListening) {
  if (selfListening) return { listening: true, via: "serve", at: new Date().toISOString(), session };
  const signs = [];
  try { const t = Date.parse(JSON.parse(fs.readFileSync(path.join(session, "listener.json"), "utf8")).at); if (Number.isFinite(t)) signs.push({ via: "wait", t }); } catch { /* no wait has run */ }
  try { signs.push({ via: "patch", t: fs.statSync(path.join(session, "state.json")).mtimeMs }); } catch { /* no state */ }
  const last = signs.sort((a, b) => b.t - a.t)[0];
  if (!last) return { listening: false, via: null, at: null, session };
  return { listening: Date.now() - last.t <= LISTENER_FRESH_MS, via: last.via, at: new Date(last.t).toISOString(), session };
}

// ---- serve ----
// A printed URL is a promise the server keeps: the LAN URL is printed only
// when the server actually listens beyond loopback (--lan or an --host that
// binds all interfaces). The default stays loopback-only.
function lanIPv4All() {
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a && a.family === "IPv4" && !a.internal) out.push(a.address);
    }
  }
  return out;
}
// Prefer the Wi-Fi-style private ranges over VPN/carrier addresses: on a machine
// with Tailscale the first non-internal IPv4 can be 100.x, not the LAN one.
function isRFC1918(ip) {
  if (ip.startsWith("10.")) return true;
  if (ip.startsWith("192.168.")) return true;
  const m = ip.match(/^172\.(\d+)\./);
  if (m) { const n = Number(m[1]); return n >= 16 && n <= 31; }
  return false;
}
function lanIPv4() {
  const all = lanIPv4All();
  return all.find(isRFC1918) || all[0] || null;
}
// Loopback in the forms Node reports it: 127.0.0.1, ::1, and IPv4-mapped ::ffff:127.0.0.1.
function isLoopbackAddr(addr) {
  if (!addr) return true;
  if (addr === "::1") return true;
  const v4 = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return v4 === "127.0.0.1";
}
function isLoopbackHost(h) {
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1";
}
function defaultOpener(url) {
  if (process.platform === "darwin") return ["open", url];
  if (process.platform === "win32") return ["cmd", "/c", "start", "", url];
  if (process.platform === "linux" || process.platform === "freebsd" || process.platform === "openbsd") return ["xdg-open", url];
  return null;
}
// Best effort by contract: diagnostics go to stderr, stdout keeps the
// ready-plus-sends protocol untouched, and a failed launch never fails setup.
// Exactly one stderr line, once the outcome is known: a missing opener (ENOENT)
// and one that exits non-zero (xdg-open on a headless box) both say "open it by
// hand" — the URL the agent prints is then the way in.
function openPage(url, command) {
  const argv = command ? [command, url] : defaultOpener(url);
  if (!argv) { process.stderr.write(`grill: no browser opener on this platform; open ${url} by hand\n`); return; }
  let reported = false;
  const report = (ok) => {
    if (reported) return;
    reported = true;
    process.stderr.write(ok ? `grill: opened ${url} in the browser\n` : `grill: could not open ${url} automatically; open it by hand\n`);
  };
  let child;
  try {
    child = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore" });
  } catch {
    report(false);
    return;
  }
  child.on("error", () => report(false));
  child.on("exit", (code) => report(code === 0));
  child.unref();
}
function cmdServe(o) {
  const session = mustSession(o);
  const explicitHost = o.host !== undefined ? (o.host !== true ? String(o.host) : "") : null;
  if (o.lan && explicitHost !== null) die("use --lan or --host <addr>, not both");
  const openCommand = o["open-command"] !== undefined && o["open-command"] !== true ? String(o["open-command"]) : null;
  if (o["open-command"] === true) die("--open-command needs a program path");
  if (o.open && openCommand) die("use --open or --open-command <program>, not both");
  let host = "127.0.0.1";
  let needLanUrl = false;
  if (o.lan) {
    if (!lanIPv4()) die("--lan needs a LAN IPv4 interface and none was found");
    host = "0.0.0.0";
    needLanUrl = true;
  } else if (explicitHost !== null) {
    if (!explicitHost) die("--host needs an address");
    host = explicitHost;
  }
  // Flags are checked here, before detaching, so a bad combination fails in the foreground. The
  // detached child gets every other flag (--lan, --host, --open ...) and does the opening itself,
  // once it listens.
  if (o.detach) return serveDetached(session);
  const anyInterface = host === "0.0.0.0" || host === "::";
  // LAN exposure needs a per-serve secret: 128 bits minted fresh on every serve.
  // It travels in the printed LAN URL (?t=...) and is required on every request
  // whose socket is not loopback. Loopback keeps today's behavior untouched.
  const exposed = needLanUrl || anyInterface || !isLoopbackHost(host);
  const lanToken = exposed ? crypto.randomBytes(16).toString("hex") : null;
  const tokenOk = (got) => {
    if (!lanToken || typeof got !== "string" || !got) return false;
    const a = Buffer.from(got), b = Buffer.from(lanToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const events = path.join(session, "events.jsonl");
  const stateFile = path.join(session, "state.json");
  const serverFile = path.join(session, "server.json");
  const selfListening = stdoutIsRead();
  const page = path.join(HERE, "page.html");
  let seq = lastSeq(events);
  let lastGoodState = null;
  let selfHosts = [];
  let selfOrigins = [];

  const send = (res, code, body, type, headers = {}) => { res.writeHead(code, { "content-type": type, "cache-control": "no-store", ...headers }); res.end(body); };
  const json = (res, code, obj, headers) => send(res, code, JSON.stringify(obj), "application/json", headers);
  // A Send is a few KB even with long thread messages; 1 MB is generous and keeps a runaway
  // or hostile client from growing this process without bound. Rejects with TOO_LARGE.
  const MAX_BODY = 1024 * 1024;
  const TOO_LARGE = Symbol("too large");
  const readBody = (req) => new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"]) > MAX_BODY) return reject(TOO_LARGE);
    const chunks = []; let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > MAX_BODY) { req.removeAllListeners("data"); reject(TOO_LARGE); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
  // Closing the socket while the client is still writing makes the kernel reset the connection
  // and the client never sees the 413. So the rest is read and dropped (never kept), and a
  // client still sending 2 s later is cut off.
  const tooLarge = (req, res) => {
    req.resume();
    setTimeout(() => { if (!req.complete) req.socket.destroy(); }, 2000).unref();
    json(res, 413, { error: "request body too large (limit 1 MB)" });
  };
  // DNS rebinding: a web page whose hostname the attacker re-points at 127.0.0.1 becomes
  // "same-origin" with this server in the browser's eyes and could read /state, /events and
  // /visual. Its requests still carry the attacker's hostname in Host, so answer only requests
  // addressed to this server's own loopback names. A mode that listens beyond loopback adds
  // its own host:port to selfHosts (and so to selfOrigins). In LAN mode a non-loopback socket
  // that presents a valid token may use any Host (the page opened as http://<name>.local:<port>/?t=…):
  // the token is the authentication there, and a rebinding page cannot know it. A loopback
  // socket gets no such pass: a foreign Host on loopback is refused whatever the query says.
  const hostAllowed = (req, u) => selfHosts.includes(String(req.headers.host || "").toLowerCase())
    || (!!lanToken && !isLoopbackAddr(req.socket.remoteAddress) && tokenOk(u.searchParams.get("t")));
  // Browsers set Origin on every POST, same-origin or not; reject a mismatch so another tab (or
  // the sandboxed visual iframe, whose Origin is "null") can't forge a request. No Origin at all —
  // curl, wait mode, this project's own tests — is still allowed. http://localhost:<port> is this
  // same server, so that spelling passes too. In LAN mode a valid token is the authentication, so
  // it skips the allowlist (the page may be opened as http://<name>.local:<port>/?t=…), except for
  // the opaque "null" origin: the visual iframe's src carries the token too.
  const originOk = (req, u) => {
    const o = req.headers.origin;
    if (o === undefined || selfOrigins.includes(o)) return true;
    return o !== "null" && tokenOk(u.searchParams.get("t"));
  };

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const { pathname } = u;
    if (!hostAllowed(req, u)) return json(res, 403, { error: "unrecognized Host header" });
    // Without the token a LAN neighbor could curl a send into the agent's
    // monitor (no-Origin requests are allowed on loopback, where only local
    // processes can reach the port). Gate every non-loopback socket, all paths.
    if (lanToken && !isLoopbackAddr(req.socket.remoteAddress)) {
      if (!tokenOk(u.searchParams.get("t"))) return json(res, 403, { error: "missing or invalid LAN token" });
    }
    if (req.method === "GET" && pathname === "/") {
      const html = fs.readFileSync(page, "utf8").replace("__GRILL_THEME__", readTheme());
      return send(res, 200, html, "text/html; charset=utf-8");
    }
    if (req.method === "GET" && pathname === "/state") {
      // `patch` swaps state.json in atomically, but a hand-written file can be caught mid-write:
      // then serve the last parse that worked.
      try { const raw = fs.readFileSync(stateFile, "utf8"); JSON.parse(raw); lastGoodState = raw; } catch { /* keep lastGoodState */ }
      if (lastGoodState === null) return json(res, 404, { error: "no state" });
      return send(res, 200, lastGoodState, "application/json");
    }
    // pid: lets `stop` confirm that the pid in server.json is this server before it signals it.
    if (req.method === "GET" && pathname === "/listener") return json(res, 200, { ...listenerOf(session, selfListening), pid: process.pid });
    if (req.method === "GET" && pathname === "/events") return send(res, 200, fs.existsSync(events) ? fs.readFileSync(events) : "", "application/x-ndjson");
    if (req.method === "GET" && pathname === "/visual") {
      const visual = path.join(session, "visual.html"); // written only by the agent; shown by the page in a sandboxed iframe
      if (!fs.existsSync(visual)) return json(res, 404, { error: "no visual" });
      // The iframe's sandbox attribute only applies inside the page; this header sandboxes the
      // visual wherever it is opened (a new tab, a bookmark), so its scripts never get this
      // server's origin and with it /state, /events or a same-origin /send.
      return send(res, 200, fs.readFileSync(visual), "text/html; charset=utf-8", { "content-security-policy": "sandbox allow-scripts" });
    }
    if (req.method === "POST" && pathname === "/send") {
      if (!originOk(req, u)) return json(res, 403, { error: "cross-origin request rejected" });
      let parsed;
      try { parsed = JSON.parse(await readBody(req)); } catch (e) { return e === TOO_LARGE ? tooLarge(req, res) : json(res, 400, { error: "body must be JSON" }); }
      if (!parsed || !Array.isArray(parsed.actions) || parsed.actions.length === 0) return json(res, 400, { error: "actions must be a non-empty array" });
      const line = JSON.stringify({ type: "send", seq: ++seq, at: new Date().toISOString(), session, actions: parsed.actions });
      fs.appendFileSync(events, line + "\n");
      process.stdout.write(line + "\n"); // this is what wakes the agent
      return json(res, 200, { ok: true, seq });
    }
    if (req.method === "POST" && pathname === "/theme") {
      if (!originOk(req, u)) return json(res, 403, { error: "cross-origin request rejected" });
      let t;
      try { t = JSON.parse(await readBody(req)).theme; } catch (e) { if (e === TOO_LARGE) return tooLarge(req, res); }
      if (!THEMES.includes(t)) return json(res, 400, { error: "theme must be system, light or dark" });
      writeJson(uiFile, { theme: t });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: "not found" });
  });
  // Port choice: an explicit --port wins; otherwise retry last time's port (so an open tab
  // just resumes polling after a restart) and fall back to ephemeral if it is taken.
  const explicit = o.port !== undefined && o.port !== true;
  let attempt = explicit ? Number(o.port) : rememberedPort(serverFile);
  srv.on("error", (e) => {
    if (!srv.listening && !explicit && attempt !== 0 && e.code === "EADDRINUSE") { attempt = 0; srv.listen(0, host); return; }
    die(`server error: ${e.message}`, 1);
  });
  srv.on("listening", () => {
    const { port } = srv.address();
    const display = anyInterface ? "127.0.0.1" : host;
    let url = `http://${display}:${port}/`;
    let lanUrl = null;
    if (lanToken && (needLanUrl || anyInterface)) {
      const lan = lanIPv4();
      if (lan) lanUrl = `http://${lan}:${port}/?t=${lanToken}`;
    } else if (lanToken) {
      // Explicit --host with a non-loopback address: the primary URL is the LAN URL.
      url = `http://${display}:${port}/?t=${lanToken}`;
    }
    // Every URL printed above names a host this server answers to.
    selfHosts = ["127.0.0.1", "localhost", "[::1]"].map((h) => `${h}:${port}`);
    if (lanUrl) selfHosts.push(new URL(lanUrl).host);
    if (!anyInterface && display !== "127.0.0.1" && display !== "localhost") {
      const h = display.toLowerCase();
      selfHosts.push(`${h.includes(":") && !h.startsWith("[") ? `[${h}]` : h}:${port}`);
    }
    selfOrigins = selfHosts.map((h) => `http://${h}`);
    writeJson(serverFile, { url, port, pid: process.pid, started: new Date().toISOString(), host, ...(lanUrl ? { lanUrl } : {}) });
    print({ type: "ready", url, session, ...(lanUrl ? { lanUrl } : {}) });
    if (o.open || openCommand) openPage(url, openCommand);
  });
  srv.listen(attempt, host);
  // server.json stays on exit on purpose: it remembers the port for the next serve, and
  // `url` checks the pid before trusting it.
  const bye = () => process.exit(0);
  process.on("SIGINT", bye); process.on("SIGTERM", bye); process.on("SIGHUP", bye);
}

// ---- serve --detach (wait mode, every OS) ----
// A server started as a harness background task, or with a shell `&` that keeps the harness's
// pipes open, can hold the agent's turn so `wait` never runs (issue #33). Instead this process
// starts the same server as a detached child with its output in serve.log and no inherited pipes,
// waits until it is listening, prints its ready line, and exits.
async function runningServer(session) {
  let info;
  try { info = JSON.parse(fs.readFileSync(path.join(session, "server.json"), "utf8")); } catch { return null; }
  if (!info || !info.url || !info.pid || !alive(info.pid)) return null;
  try { // the pid may have been reused: trust it only if the server at that url answers for this session
    const probe = new URL(info.url); probe.pathname = "/listener"; // keeps a --host URL's ?t= token
    const r = await fetch(probe, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return null;
    const listener = await r.json();
    return listener.session === session ? { ...info, listener } : null;
  } catch { return null; }
}
async function serveDetached(session) {
  const serverFile = path.join(session, "server.json");
  const log = path.join(session, "serve.log");
  const running = await runningServer(session);
  if (running) return print({ type: "ready", url: running.url, session, ...(running.lanUrl ? { lanUrl: running.lanUrl } : {}), pid: running.pid, log, already: true });
  const out = fs.openSync(log, "w");
  // windowsHide: no console window on Windows. detached: its own process group (POSIX: a new
  // session, so a closing terminal's SIGHUP does not reach it).
  const child = spawn(process.execPath, [SELF, ...process.argv.slice(2).filter((a) => a !== "--detach")],
    { detached: true, stdio: ["ignore", out, out], windowsHide: true });
  fs.closeSync(out);
  let exited = null;
  child.on("exit", (code, signal) => { exited = signal || `exit ${code}`; });
  child.on("error", (e) => { exited = e.message; });
  const lastLogLine = () => {
    try { return (fs.readFileSync(log, "utf8").trim().split("\n").pop() || "").replace(/^grill: /, ""); } catch { return ""; }
  };
  const fail = (why) => { const last = oneLine(lastLogLine()); die(`serve --detach: ${why}${last ? `: ${last}` : ""}; see ${log}`, 1); };
  const deadline = Date.now() + 10_000;
  for (;;) {
    let info = null;
    try { info = JSON.parse(fs.readFileSync(serverFile, "utf8")); } catch { /* not written yet */ }
    if (info && info.pid === child.pid && info.url) {
      child.unref();
      return print({ type: "ready", url: info.url, session, ...(info.lanUrl ? { lanUrl: info.lanUrl } : {}), pid: child.pid, log });
    }
    if (exited) return fail(`the server stopped before it was ready (${exited})`);
    if (Date.now() > deadline) { try { process.kill(child.pid); } catch { /* already gone */ } return fail("the server did not start within 10s"); }
    await sleep(50);
  }
}

// ---- wait (blocking, for agents without a Monitor tool) ----
function cmdWait(o) {
  const session = mustSession(o);
  const events = path.join(session, "events.jsonl");
  // No --after: everything already on disk counts as seen, snapshotted here at startup. A send
  // that lands while this process is still booting is therefore waited past rather than
  // returned, which is why wait mode passes --after <agent.handled> explicitly.
  const after = o.after !== undefined && o.after !== true ? Number(o.after) : lastSeq(events);
  const deadline = Date.now() + Number(o.timeout !== undefined && o.timeout !== true ? o.timeout : 480) * 1000;
  // The heartbeat tells the page an agent is listening (see listenerOf). A failed write only
  // costs one beat, so it never stops the wait.
  const listenerFile = path.join(session, "listener.json");
  let beat = 0;
  const tick = () => {
    if (Date.now() - beat >= HEARTBEAT_MS) {
      beat = Date.now();
      try { writeJson(listenerFile, { via: "wait", pid: process.pid, at: new Date().toISOString() }); } catch { /* next beat */ }
    }
    for (const { line, ev } of readEvents(events)) {
      if ((Number(ev.seq) || 0) > after) { process.stdout.write(line + "\n"); process.exit(0); }
    }
    if (Date.now() >= deadline) process.exit(3);
    setTimeout(tick, 250);
  };
  tick();
}

function rememberedPort(serverFile) {
  try { const p = Number(JSON.parse(fs.readFileSync(serverFile, "utf8")).port); return Number.isInteger(p) && p > 0 ? p : 0; } catch { return 0; }
}

// ---- url ----
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function cmdUrl(o) {
  const session = mustSession(o);
  const serverFile = path.join(session, "server.json");
  const deadline = Date.now() + Number(o.timeout !== undefined && o.timeout !== true ? o.timeout : 5) * 1000;
  const tick = () => {
    try {
      const info = JSON.parse(fs.readFileSync(serverFile, "utf8"));
      if (info.url && (!info.pid || alive(info.pid))) {
        process.stdout.write(info.url + "\n");
        if (o.all && info.lanUrl) process.stdout.write(info.lanUrl + "\n");
        process.exit(0);
      }
    } catch { /* not there yet */ }
    if (Date.now() >= deadline) die(`no running server for ${session}`, 1);
    setTimeout(tick, 100);
  };
  tick();
}

// ---- servers / stop ----
// A detached server runs until something stops it, so a grill left without Finish keeps its
// process and port. Both commands look at every session under GRILL_HOME that has a server.json
// and count only a server that runningServer finds answering for that session. server.json stays
// after the server exits, so its pid may belong to another process by now: `stop` signals it only
// when the server's own /listener reports that same pid.
const dirsIn = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
function serverSessions() {
  const root = path.join(HOME, "sessions");
  return dirsIn(root).flatMap((key) => dirsIn(path.join(root, key)).map((id) => path.join(root, key, id)))
    .filter((session) => fs.existsSync(path.join(session, "server.json")));
}
async function cmdServers(o) {
  const rows = [];
  for (const session of serverSessions()) {
    const running = await runningServer(session);
    if (!running) continue;
    const st = readState(session) || {};
    if (o.finished && !st.finished) continue;
    rows.push({
      session, topic: st.topic || "", url: running.url, port: running.port, pid: running.pid, started: running.started || "",
      finished: st.finished || null, listening: running.listener.listening === true,
    });
  }
  rows.sort((a, b) => (b.started < a.started ? -1 : b.started > a.started ? 1 : 0));
  for (const r of rows) print(r);
}
// Returns { stopped } or { error }; idle marks "no server is running here", which --all skips.
async function stopServer(session) {
  const running = await runningServer(session);
  if (!running) {
    let pid = null;
    try { pid = JSON.parse(fs.readFileSync(path.join(session, "server.json"), "utf8")).pid; } catch { /* no server.json */ }
    return pid && alive(pid)
      ? { idle: true, error: `pid ${pid} in server.json does not answer as the server for ${session}; not stopping it` }
      : { idle: true, error: `no running server for ${session}` };
  }
  const { pid } = running;
  if (running.listener.pid !== pid) {
    return { error: `the server for ${session} reports pid ${running.listener.pid ?? "(none)"}, not pid ${pid} from server.json; not stopping it` };
  }
  try { process.kill(pid); } catch (e) { return { error: `could not stop pid ${pid}: ${e.code || oneLine(e.message)}` }; }
  const deadline = Date.now() + 5000;
  while (alive(pid)) {
    if (Date.now() > deadline) return { error: `pid ${pid} did not exit within 5s` };
    await sleep(50);
  }
  return { stopped: { type: "stopped", session, pid, url: running.url } };
}
async function cmdStop(o) {
  if (!o.session === !o.all) die("stop needs --session <dir> or --all");
  if (o.finished && !o.all) die("--finished goes with --all");
  if (o.session) {
    const r = await stopServer(mustSession(o));
    if (r.error) die(r.error, 1);
    return print(r.stopped);
  }
  let failed = false;
  for (const session of serverSessions()) {
    if (o.finished && !(readState(session) || {}).finished) continue;
    const r = await stopServer(session);
    if (r.stopped) print(r.stopped);
    else if (!r.idle) { process.stderr.write(`grill: ${r.error}\n`); failed = true; }
  }
  if (failed) process.exit(1);
}

// ---- patch (the agent's only way to write state.json) ----
// The agent sends only what changed, so the whole state never passes through its context.
//   null deletes a key, at any level
//   agent, visual: merge one level (visual.thread and visual.queued append)
//   questions: keyed by id. A known id merges one level (its thread appends). An unknown id
//     with a title is a new question, appended with defaults; without a title it is an error.
//   terms: keyed by term; a known term is replaced whole, a new one appended
//   any other key: replaced whole
// Before the merge, the server stamps the times the agent leaves out (see stampTimes).
class PatchError extends Error {}
const bad = (msg) => { throw new PatchError(msg); };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();
const fieldsOf = (p, where) => {
  if (Object.hasOwn(p, "__proto__")) bad(`"__proto__" in ${where} is not a state.json field`);
  return Object.entries(p);
};
// A value written whole carries no null-valued keys: null means "delete" everywhere.
const clean = (v) => (Array.isArray(v) ? v.map(clean)
  : isObj(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, clean(x)])) : v);
const newQuestionDefaults = () => ({ status: "open", deps: [], options: [], thread: [], durable: false, updated: false });
const THREAD = ["thread"];
const VISUAL_APPENDS = ["thread", "queued"];

// Agents do not reliably know the current time, so the server stamps every time the patch
// leaves out (or gives as null); an explicit time in the patch always wins:
//   agent.since          when the patch gives agent.status
//   <q>.explore.at       when the patch gives a question's explore
//   visual.at            when the patch changes visual.version
//   visual.drawing.since when the patch gives visual.drawing
//   finished.at          when the patch gives finished
//   at on each appended message in a question's thread or visual.thread
// Returns a stamped copy of the patch; shapes it does not recognise are left for the merge
// and validation to reject.
function stampTimes(p, state, now) {
  const fill = (o, k) => (isObj(o) && o[k] == null ? { ...o, [k]: now } : o);
  const messages = (list) => (Array.isArray(list) ? list.map((m) => fill(m, "at")) : list);
  const out = { ...p };
  if (isObj(out.agent) && out.agent.status != null) out.agent = fill(out.agent, "since");
  if (isObj(out.finished)) out.finished = fill(out.finished, "at");
  if (Array.isArray(out.questions)) {
    out.questions = out.questions.map((q) => {
      if (!isObj(q)) return q;
      const s = { ...q };
      if (isObj(s.explore)) s.explore = fill(s.explore, "at");
      if ("thread" in s) s.thread = messages(s.thread);
      return s;
    });
  }
  if (isObj(out.visual)) {
    let v = { ...out.visual };
    const current = isObj(state) && isObj(state.visual) ? state.visual.version : undefined;
    if (v.version != null && v.version !== current) v = fill(v, "at");
    if (isObj(v.drawing)) v.drawing = fill(v.drawing, "since");
    if ("thread" in v) v.thread = messages(v.thread);
    out.visual = v;
  }
  return out;
}

function appendTo(current, added, where) {
  if (!Array.isArray(added)) bad(`${where} in a patch must be an array of the new entries to append`);
  if (current !== undefined && !Array.isArray(current)) bad(`${where} in state.json is not an array`);
  return [...(current || []), ...added.map(clean)];
}
// One level: each key given replaces that key (null deletes it); keys in `appends` append.
function mergeOne(current, p, where, appends = []) {
  if (!isObj(p)) bad(`${where} in a patch must be an object`);
  const out = isObj(current) ? { ...current } : {};
  for (const [k, v] of fieldsOf(p, where)) {
    if (v === null) delete out[k];
    else if (appends.includes(k)) out[k] = appendTo(out[k], v, `${where}.${k}`);
    else out[k] = clean(v);
  }
  return out;
}
function patchQuestions(current, list) {
  if (!Array.isArray(list)) bad("questions in a patch must be an array of entries, each with an id");
  if (!Array.isArray(current)) bad("questions in state.json is not an array");
  const qs = current.slice();
  for (const p of list) {
    if (!isObj(p) || typeof p.id !== "string" || !p.id) bad("every question entry in a patch needs a string id");
    const i = qs.findIndex((q) => isObj(q) && q.id === p.id);
    if (i >= 0) { qs[i] = mergeOne(qs[i], p, p.id, THREAD); continue; }
    if (p.title == null) {
      const ids = qs.map((q) => q && q.id).join(", ") || "none yet";
      bad(`no question ${JSON.stringify(p.id)} in state.json (ids: ${ids}); a new question needs round, title, and rec`);
    }
    const missing = ["round", "rec"].filter((k) => p[k] == null);
    if (missing.length) bad(`new question ${p.id} needs ${missing.join(" and ")}`);
    const q = mergeOne({}, p, p.id, THREAD);
    for (const [k, d] of Object.entries(newQuestionDefaults())) if (!(k in q)) q[k] = d;
    qs.push(q);
  }
  return qs;
}
function patchTerms(current, list) {
  if (!Array.isArray(list)) bad("terms in a patch must be an array of entries, each with a term");
  if (current != null && !Array.isArray(current)) bad("terms in state.json is not an array");
  const ts = (current || []).slice();
  for (const t of list) {
    if (!isObj(t) || typeof t.term !== "string" || !t.term) bad("every term entry in a patch needs a string term");
    const i = ts.findIndex((x) => isObj(x) && x.term === t.term);
    if (i >= 0) ts[i] = clean(t); else ts.push(clean(t));
  }
  return ts;
}
function applyPatch(state, p, now) {
  if (!isObj(p)) bad("the patch must be a JSON object shaped like state.json");
  const out = { ...state };
  for (const [k, v] of fieldsOf(stampTimes(p, state, now), "the patch")) {
    if (v === null) delete out[k];
    else if (k === "agent") out.agent = mergeOne(out.agent, v, "agent");
    else if (k === "visual") out.visual = mergeOne(out.visual, v, "visual", VISUAL_APPENDS);
    else if (k === "questions") out.questions = patchQuestions(out.questions, v);
    else if (k === "terms") out.terms = patchTerms(out.terms, v);
    else out[k] = clean(v);
  }
  return out;
}

// The shape the page and SKILL.md rely on (the schema at the end of SKILL.md). Every field the
// page reads is checked for the type the render uses it as: a list it maps is an array, and text
// it shows is a string. Text goes through String() on the page, which throws on an object whose
// own toString is not a function, so "any value" is not safe there. Optional fields stay optional.
const STATUSES = ["open", "answered", "deferred", "reopened"];
const ANSWER_KINDS = ["accept", "option", "text"];
// Importance levels and option ratings. A grill without `axes` uses these four; a question
// without `level` and an option without `ratings` render as before (no pill, no chips).
const LEVELS = ["skim", "check", "careful", "yours"];
const RATINGS = ["good", "mixed", "poor", "na"];
const DEFAULT_AXES = [{ key: "ux", name: "User experience" }, { key: "correct", name: "Technical correctness" }, { key: "risk", name: "Risk" }, { key: "cost", name: "Cost" }];
function validateState(s) {
  const need = (ok, msg) => { if (!ok) bad(msg); };
  const str = (v) => typeof v === "string";
  const strs = (v) => Array.isArray(v) && v.every(str);
  const bool = (v) => typeof v === "boolean";
  const count = (v) => Number.isInteger(v) && v >= 0;
  const check = (o, k, ok, msg) => { if (k in o) need(ok(o[k]), msg); };
  const texts = (o, keys, where) => { for (const k of keys) check(o, k, str, `${where}.${k} must be a string`); };
  const messages = (list, where) => {
    need(Array.isArray(list), `${where} must be an array`);
    list.forEach((m, i) => need(isObj(m) && (m.who === "user" || m.who === "agent") && str(m.text) && (m.at === undefined || str(m.at)),
      `${where}[${i}] must be {"who":"user"|"agent","text":"…","at":"ISO"}`));
  };
  for (const k of ["topic", "intent", "doc", "project", "created", "note"]) check(s, k, str, `${k} must be a string`);
  if ("finished" in s) {
    need(isObj(s.finished), 'finished must be an object ({"doc","visual","at"})');
    texts(s.finished, ["doc", "visual", "at"], "finished");
  }
  if ("agent" in s) {
    need(isObj(s.agent), "agent must be an object");
    check(s.agent, "status", (v) => v === "waiting" || v === "working", 'agent.status must be "waiting" or "working"');
    check(s.agent, "since", str, "agent.since must be an ISO time string");
    check(s.agent, "handled", count, "agent.handled must be a whole number (the seq of the last handled send)");
  }
  if ("terms" in s) {
    need(Array.isArray(s.terms), "terms must be an array");
    s.terms.forEach((t, i) => {
      need(isObj(t) && str(t.term), `terms[${i}] needs a string term`);
      const w = `term ${JSON.stringify(t.term)}`;
      check(t, "def", str, `${w}: def must be a string`);
      check(t, "avoid", strs, `${w}: avoid must be an array of strings`);
    });
  }
  let axisKeys = DEFAULT_AXES.map((a) => a.key);
  if ("axes" in s) {
    need(Array.isArray(s.axes) && s.axes.length > 0, 'axes must be a non-empty array of {"key","name"}; leave it out (patch null) for the default four');
    const seen = new Set();
    s.axes.forEach((a, i) => {
      need(isObj(a) && str(a.key) && a.key.trim() !== "" && str(a.name) && a.name.trim() !== "", `axes[${i}] must be {"key","name"} with a non-empty string key and name`);
      need(!seen.has(a.key), `axis key ${a.key} appears twice in axes`); seen.add(a.key);
    });
    axisKeys = s.axes.map((a) => a.key);
  }
  need(Array.isArray(s.questions), "questions must be an array");
  const ids = new Set();
  s.questions.forEach((q, i) => {
    need(isObj(q) && str(q.id) && q.id !== "", `questions[${i}] needs a string id`);
    const w = q.id;
    need(!ids.has(w), `question id ${w} appears twice`); ids.add(w);
    need(Number.isFinite(q.round), `${w}.round must be a number`);
    need(str(q.title), `${w}.title must be a string`);
    need(STATUSES.includes(q.status), `${w}.status must be one of ${STATUSES.join("|")}`);
    need(isObj(q.rec), `${w}.rec must be an object ({"option","why"}, {"options","why"} or {"text","why"})`);
    texts(q.rec, ["option", "text", "why"], `${w}.rec`);
    check(q.rec, "options", strs, `${w}.rec.options must be an array of option letters`);
    check(q, "multi", bool, `${w}.multi must be true or false`);
    check(q, "body", str, `${w}.body must be a string`);
    check(q, "deps", strs, `${w}.deps must be an array of question ids`);
    check(q, "options", (v) => Array.isArray(v) && v.every((x) => isObj(x) && str(x.k) && (!("text" in x) || str(x.text))),
      `${w}.options must be an array of {"k","text"} with string k and text`);
    check(q, "level", (v) => LEVELS.includes(v), `${w}.level must be one of ${LEVELS.join("|")}`);
    check(q, "levelReason", str, `${w}.levelReason must be a string`);
    if ("level" in q) need(str(q.levelReason) && q.levelReason.trim() !== "", `${w}.levelReason is required with a level: a short line saying what drove it ("high stakes, close call")`);
    (q.options || []).forEach((o, i) => {
      if (!("ratings" in o)) return;
      const where = `${w}.options[${i}].ratings`;
      // Your call means the axes do not separate the options, so ratings there would be noise.
      need(q.level !== "yours", `${w} is a Your-call question (level "yours"), so its options carry no ratings: drop ${where}`);
      need(isObj(o.ratings), `${where} must be an object from axis key to ${RATINGS.join("|")}`);
      for (const [k, v] of Object.entries(o.ratings)) {
        need(axisKeys.includes(k), `${where}: ${k} is not an axis of this grill (axes: ${axisKeys.join(", ")})`);
        need(RATINGS.includes(v), `${where}.${k} must be one of ${RATINGS.join("|")}`);
      }
    });
    if ("answer" in q) {
      need(isObj(q.answer) && ANSWER_KINDS.includes(q.answer.kind), `${w}.answer.kind must be one of ${ANSWER_KINDS.join("|")}`);
      texts(q.answer, ["option", "text"], `${w}.answer`);
      check(q.answer, "options", strs, `${w}.answer.options must be an array of option letters`);
    }
    if ("explore" in q) {
      const e = q.explore;
      need(isObj(e) && Array.isArray(e.rows), `${w}.explore must be {"at","rows":[…]}`);
      check(e, "at", str, `${w}.explore.at must be an ISO time string`);
      e.rows.forEach((r, i) => {
        const where = `${w}.explore.rows[${i}]`;
        need(isObj(r), `${where} must be {"option","pros":[…],"cons":[…]}`);
        check(r, "option", str, `${where}.option must be a string`);
        for (const k of ["pros", "cons"]) check(r, k, strs, `${where}.${k} must be an array of strings`);
      });
    }
    for (const k of ["durable", "updated"]) check(q, k, bool, `${w}.${k} must be true or false`);
    if ("thread" in q) messages(q.thread, `${w}.thread`);
  });
  if ("visual" in s) {
    const v = s.visual;
    need(isObj(v), "visual must be an object");
    check(v, "kind", (x) => x === "prototype" || x === "diagram", 'visual.kind must be "prototype" or "diagram"');
    check(v, "version", count, "visual.version must be a whole number");
    need("kind" in v && "version" in v, "visual needs kind and version; the first Visualize draw creates it (version 0)");
    check(v, "stale", bool, "visual.stale must be true or false");
    texts(v, ["note", "at"], "visual");
    check(v, "drawing", (x) => isObj(x) && (!("since" in x) || str(x.since)), 'visual.drawing must be {"since":"ISO","seq":N}');
    check(v, "queued", strs, "visual.queued must be an array of strings");
    if ("thread" in v) messages(v.thread, "visual.thread");
  }
}

function validateAxesChange(previous, next) {
  const hasRatings = (s) => Array.isArray(s.questions) && s.questions.some((q) => Array.isArray(q?.options)
    && q.options.some((o) => isObj(o?.ratings) && Object.keys(o.ratings).length > 0));
  if (!hasRatings(previous) || !hasRatings(next)) return;
  const axes = (s) => JSON.stringify((s.axes ?? DEFAULT_AXES).map(({ key, name }) => [key, name]));
  if (axes(previous) !== axes(next)) bad("axes cannot change while ratings remain; choose axes before rating options");
}

function cmdPatch(o) {
  const session = mustSession(o);
  const file = path.join(session, "state.json");
  let text;
  if (o.file !== undefined) {
    if (o.file === true) die("--file needs a path");
    try { text = fs.readFileSync(path.resolve(o.file), "utf8"); } catch (e) { die(`cannot read the patch file ${o.file}: ${e.code || oneLine(e.message)}`); }
  } else {
    // tty.isatty, not process.stdin.isTTY: touching process.stdin creates a stream that makes fd 0
    // non-blocking, and the read below would then fail with EAGAIN if the patch has not arrived yet.
    if (tty.isatty(0)) die("no patch: pipe a JSON patch on stdin or pass --file <path>");
    try { text = fs.readFileSync(0, "utf8"); } catch (e) { die(`cannot read the patch from stdin: ${e.code || oneLine(e.message)}`); }
  }
  if (!text.trim()) die("empty patch: send a JSON object shaped like state.json");
  let p;
  try { p = JSON.parse(text); } catch (e) { die(`the patch is not valid JSON (state.json unchanged): ${oneLine(e.message)}`); }
  if (!fs.existsSync(file)) die(`no state.json in ${session}; \`new\` creates it`);
  let state;
  try { state = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { die(`state.json in ${session} is not valid JSON, so it was not patched: ${oneLine(e.message)}`); }
  let next;
  try { next = applyPatch(state, p, new Date().toISOString()); validateState(next); validateAxesChange(state, next); } catch (e) {
    // Every failure owes the caller one line, never a stack trace: an error the merge never
    // expected (a patch nested deep enough to overflow clean, say) reports the same way.
    die(e instanceof PatchError ? `patch rejected (state.json unchanged): ${oneLine(e.message)}`
      : `could not apply the patch (state.json unchanged): ${oneLine(e.message)}`);
  }
  let bytes;
  try { bytes = writeJson(file, next); } catch (e) { die(`could not write state.json: ${e.code || oneLine(e.message)}`, 1); }
  // One short line, never the state itself: keeping the state out of the agent's context is the point.
  const qs = next.questions;
  print({ ok: true, questions: qs.length, open: qs.filter(isOpen).length, handled: Number(next.agent && next.agent.handled) || 0, bytes });
}

const o = parseArgs(process.argv.slice(2));
const cmds = { new: cmdNew, serve: cmdServe, sessions: cmdSessions, pending: cmdPending, wait: cmdWait, url: cmdUrl, patch: cmdPatch, servers: cmdServers, stop: cmdStop };
// own keys only: `toString` and friends are inherited, not subcommands
// serve --detach is async; an unexpected failure still owes the caller one line, not a stack trace.
Promise.resolve((Object.hasOwn(cmds, o._[0] ?? "") ? cmds[o._[0]]
  : () => die("usage: server.mjs new|serve|sessions|pending|wait|url|patch|servers|stop [--session DIR] ..."))(o))
  .catch((e) => die(oneLine(e && e.message ? e.message : e), 1));
