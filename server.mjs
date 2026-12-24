#!/usr/bin/env node
// Photoshop MCP server, no dependencies.
// MCP client <-stdio-> this process <-HTTP on 127.0.0.1-> "Layer Relay" UXP plugin inside Photoshop.
// The plugin only runs the fixed operations in plugin/main.js; there is no run-any-script tool.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 47614; // keep in sync with setup.mjs; Sequence Relay (the sister project) uses 47613
const IDLE_MS = 5 * 60_000; // free the port after this long without Photoshop commands, so other chats can use it
const HOLD_MS = 10_000; // how long a plugin poll waits for a command
const CONNECT_WAIT_MS = Number(process.env.LAYER_RELAY_CONNECT_WAIT_MS || 8000);
const LAUNCH_WAIT_MS = 4 * 60_000; // Photoshop's cold start plus the plugin's first poll
const AUTO_LAUNCH = process.env.LAYER_RELAY_NO_LAUNCH !== '1';
// Close Photoshop after IDLE_MS without commands, but only if this server started it and nothing is unsaved.
const AUTO_QUIT = process.env.LAYER_RELAY_NO_AUTO_QUIT !== '1';
const readSecret = (f) => { try { return fs.readFileSync(path.join(HERE, f), 'utf8').trim(); } catch { return ''; } };
const TOKEN = readSecret('.bridge-token');
// The plugin only obeys a reply carrying this second secret, so another program squatting the port can't drive it.
const SERVER_TOKEN = readSecret('.bridge-server-token');
const log = (...a) => process.stderr.write(`[layer-relay] ${a.join(' ')}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- bridge to the plugin
const bridge = { server: null, starting: null, waiter: null, queue: [], pending: new Map(), inflight: null, lastSeen: 0, idle: null };
// The plugin runs one step at a time and does not poll meanwhile, so a step that was sent means "busy", not "gone".
const busy = () => !!bridge.inflight && Date.now() < bridge.inflight.until;

function startBridge() {
  if (bridge.server) return Promise.resolve();
  if (bridge.starting) return bridge.starting;
  if (!TOKEN || !SERVER_TOKEN) return Promise.reject(new Error('No bridge token yet. Run: node setup.mjs'));
  bridge.starting = new Promise((resolve, reject) => {
    const srv = http.createServer(onRequest);
    srv.once('error', (err) => {
      bridge.starting = null;
      reject(err.code === 'EADDRINUSE'
        ? new Error(`Port ${PORT} is busy: another chat (it frees up after 5 minutes without Photoshop commands) or another program holds it. Use that chat or try again later.`)
        : err);
    });
    srv.listen(PORT, '127.0.0.1', () => {
      bridge.server = srv;
      bridge.starting = null;
      log(`bridge listening on 127.0.0.1:${PORT}`);
      resolve();
    });
  });
  return bridge.starting;
}

function stopBridge() {
  if (!bridge.server) return;
  if (bridge.waiter) bridge.waiter.writeHead(204).end();
  bridge.waiter = null;
  bridge.server.close();
  bridge.server.closeAllConnections();
  bridge.server = null;
  bridge.lastSeen = 0;
  log('bridge closed (idle)');
}

function touch() {
  clearTimeout(bridge.idle);
  bridge.idle = setTimeout(() => {
    if (bridge.pending.size || busy()) return touch();
    if (!weLaunched || !AUTO_QUIT) return stopBridge();
    weLaunched = false; // one try: if it stays open (unsaved work), leave it to the user
    quitPhotoshop().then((r) => log(`idle: ${r.closed ? 'closed Photoshop' : r.note}`), (e) => log(`idle: left Photoshop open: ${e.message}`)).finally(stopBridge);
  }, IDLE_MS);
  bridge.idle.unref();
}

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function onRequest(req, res) {
  // Host check stops DNS-rebinding web pages; the custom token header stops plain cross-site requests.
  const host = req.headers.host;
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return res.writeHead(421).end();
  if (!safeEqual(String(req.headers['x-bridge-token'] || ''), TOKEN)) return res.writeHead(401).end();
  bridge.lastSeen = Date.now();
  if (req.method === 'GET' && req.url === '/next') return onNext(res);
  if (req.method === 'POST' && req.url === '/result') return onResult(req, res);
  res.writeHead(404).end();
}

function sendJson(res, obj) {
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...obj, server: SERVER_TOKEN }));
}
function dispatch(res, cmd) {
  const p = bridge.pending.get(cmd.id);
  if (p) { clearTimeout(p.timer); p.timer = setTimeout(p.expire, p.timeoutMs); } // time spent queued does not count against the run
  bridge.inflight = { op: cmd.op, until: Date.now() + 2 * (p ? p.timeoutMs : 60_000) };
  sendJson(res, cmd);
}

function onNext(res) {
  bridge.inflight = null; // the plugin only polls between steps
  const cmd = bridge.queue.shift();
  if (cmd) return dispatch(res, cmd);
  if (bridge.waiter) bridge.waiter.writeHead(204).end();
  bridge.waiter = res;
  const t = setTimeout(() => {
    if (bridge.waiter === res) {
      bridge.waiter = null;
      res.writeHead(204).end();
    }
  }, HOLD_MS);
  res.on('close', () => {
    clearTimeout(t);
    if (bridge.waiter === res) bridge.waiter = null;
    bridge.lastSeen = Date.now();
  });
}

function onResult(req, res) {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 32e6) req.destroy();
    else chunks.push(c);
  });
  req.on('end', () => {
    let msg;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!msg || typeof msg !== 'object') throw new Error('not an object');
    } catch {
      return res.writeHead(400).end();
    }
    res.writeHead(204).end();
    const p = bridge.pending.get(msg.id);
    if (!p) return;
    bridge.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'Photoshop reported an error'));
  });
}

function flush() {
  if (!bridge.waiter || !bridge.queue.length) return;
  const res = bridge.waiter;
  bridge.waiter = null;
  dispatch(res, bridge.queue.shift());
}

// ---------- start Photoshop when a chat needs it
const MAC = process.platform === 'darwin';
function photoshopRunning() {
  try {
    if (MAC) return execFileSync('pgrep', ['-i', '^Adobe Photoshop'], { encoding: 'utf8', timeout: 10_000 }).trim() !== '';
    return execFileSync('tasklist', ['/FI', 'IMAGENAME eq Photoshop.exe', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }).includes('Photoshop.exe');
  } catch {
    return false; // pgrep exits 1 when nothing matches
  }
}
// Newest "Adobe Photoshop <year>" install: Photoshop.exe on Windows, the .app on macOS.
function photoshopExe() {
  if (process.env.PHOTOSHOP_EXE) return process.env.PHOTOSHOP_EXE;
  const root = MAC ? '/Applications' : 'C:\\Program Files\\Adobe';
  const dirs = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => /^Adobe Photoshop \d{4}$/.test(d)).sort().reverse() : [];
  const hit = dirs.map((d) => path.join(root, d, MAC ? `${d}.app` : 'Photoshop.exe')).find((f) => fs.existsSync(f));
  if (!hit) throw new Error(`Photoshop is not installed in ${root} (set PHOTOSHOP_EXE to its path)`);
  return hit;
}
// Over SSH on Windows this process has no desktop, so Photoshop would start unseen and could not be closed normally.
// A one-off scheduled task, deleted as soon as it has started, runs the program in the user's signed-in desktop instead.
const OVER_SSH = process.platform === 'win32' && !!process.env.SSH_CONNECTION;
const DESKTOP_PS = `$ErrorActionPreference = 'Stop'
$n = 'layer-relay-' + [guid]::NewGuid()
$a = @{ Execute = $env:DESKTOP_EXE }
if ($env:DESKTOP_ARGS) { $a.Argument = $env:DESKTOP_ARGS }
$p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -Priority 4 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $n -Action (New-ScheduledTaskAction @a) -Principal $p -Settings $s | Out-Null
try {
  Start-ScheduledTask -TaskName $n
  $end = (Get-Date).AddSeconds(15)
  while ((Get-ScheduledTaskInfo -TaskName $n).LastTaskResult -eq 267011) {
    if ((Get-Date) -gt $end) { exit 3 }
    Start-Sleep -Milliseconds 300
  }
} finally { Unregister-ScheduledTask -TaskName $n -Confirm:$false }`;
function onDesktop(exe, args = '') {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(DESKTOP_PS, 'utf16le').toString('base64')],
    { stdio: 'ignore', windowsHide: true, env: { ...process.env, DESKTOP_EXE: exe, DESKTOP_ARGS: args } });
  child.done = new Promise((resolve) => child.on('exit', (code) => {
    if (code) child.emit('error', new Error(code === 3 ? 'nobody is signed in to the desktop of this PC' : `the desktop start task failed (code ${code})`));
    resolve();
  }));
  return child;
}
let launchedAt = 0, weLaunched = false;
function launchPhotoshop() {
  const exe = photoshopExe();
  log(`starting ${exe}`);
  launchedAt = Date.now();
  weLaunched = true;
  const child = OVER_SSH ? onDesktop(exe) : MAC ? spawn('open', ['-a', exe], { detached: true, stdio: 'ignore' })
    : spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
  // A bad path or a refused start arrives as an 'error' event; unhandled, it would kill this server.
  child.on('error', (e) => { launchedAt = 0; child.failed = e.message; log(`could not start Photoshop: ${e.message}`); });
  child.unref();
  return child;
}

// Close Photoshop the normal way (as File > Exit would), never while a document has unsaved changes.
async function quitPhotoshop() {
  if (!photoshopRunning()) return { closed: false, note: 'Photoshop is not running' };
  const docs = await callPhotoshop('list_documents', {}, 20_000);
  const unsaved = docs.filter((d) => !d.saved).map((d) => d.name);
  if (unsaved.length) throw new Error(`Not closing Photoshop: unsaved changes in ${unsaved.join(', ')}. Save or close them first (save_psd, export_image, close_document).`);
  stopBridge(); // the plugin stops polling once Photoshop goes away
  try {
    if (MAC) execFileSync('osascript', ['-e', 'tell application id "com.adobe.Photoshop" to quit'], { timeout: 30_000 });
    else if (OVER_SSH) {
      const child = onDesktop('C:\\Windows\\System32\\taskkill.exe', '/IM Photoshop.exe');
      let failed;
      child.on('error', (e) => { failed = e; });
      await child.done;
      if (failed) throw failed;
    } else execFileSync('taskkill', ['/IM', 'Photoshop.exe'], { windowsHide: true, timeout: 30_000 }); // no /F: a normal close
  } catch (e) {
    if (photoshopRunning()) throw new Error(`Could not ask Photoshop to close: ${e.message}`);
  }
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(1000)) if (!photoshopRunning()) return { closed: true };
  return { closed: false, note: 'Photoshop was asked to close but is still running; a dialog in Photoshop may be waiting.' };
}

const connected = () => !!bridge.waiter || busy() || Date.now() - bridge.lastSeen < HOLD_MS + 5000;

async function callPhotoshop(op, args = {}, timeoutMs = 60_000) {
  await startBridge();
  touch();
  if (busy() && !photoshopRunning()) bridge.inflight = null; // Photoshop quit mid-step
  let wait = CONNECT_WAIT_MS, child = null;
  if (!connected() && AUTO_LAUNCH) {
    if (Date.now() - launchedAt > LAUNCH_WAIT_MS && !photoshopRunning()) child = launchPhotoshop();
    wait = Math.max(wait, launchedAt + LAUNCH_WAIT_MS - Date.now()); // a start we began is still loading: give it the rest of its time
  }
  const deadline = Date.now() + wait;
  while (!connected() && Date.now() < deadline && !(child && child.failed)) await sleep(250);
  if (!connected()) {
    throw new Error(child && child.failed ? `Could not start Photoshop (${child.failed}); check PHOTOSHOP_EXE.`
      : photoshopRunning() ? 'Photoshop is running but the Layer Relay plugin did not connect. In Photoshop open Plugins > Layer Relay and check what it says.'
      : 'Photoshop is not running and did not start. Start it, then try again.');
  }
  const id = crypto.randomUUID();
  try {
    return await new Promise((resolve, reject) => {
      const expire = () => {
        const queued = bridge.queue.some((c) => c.id === id);
        bridge.pending.delete(id);
        bridge.queue = bridge.queue.filter((c) => c.id !== id);
        reject(new Error(queued
          ? `Photoshop is still busy with ${bridge.inflight ? bridge.inflight.op : 'another step'}; this step was not started. Try again when it finishes.`
          : `Photoshop did not answer within ${Math.round(timeoutMs / 1000)} s; the step may still finish in Photoshop (a dialog open in Photoshop also blocks it).`));
      };
      bridge.pending.set(id, { resolve, reject, expire, timeoutMs, timer: setTimeout(expire, timeoutMs) });
      bridge.queue.push({ id, op, args });
      flush();
    });
  } finally {
    touch();
  }
}

// ---------- input checks (done here, before anything reaches Photoshop)
function num(v, name, { min = 0, max = 1e6 } = {}) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN; // no true -> 1, [3] -> 3
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
  return n;
}
const optNum = (v, name, o) => (v === undefined || v === null ? undefined : num(v, name, o));
function str(v, name, max = 500) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error(`${name} must be text (1-${max} characters)`);
  return v;
}
const optStr = (v, name, max) => (v === undefined || v === null || v === '' ? undefined : str(v, name, max));
const optBool = (v) => (typeof v === 'boolean' ? v : undefined);
const oneOf = (v, name, opts, dflt) => {
  if (v === undefined || v === null) return dflt;
  if (!opts.includes(v)) throw new Error(`${name} must be one of: ${opts.join(', ')}`);
  return v;
};
function localPath(p, name) {
  str(p, name, 1000);
  if (/^[\\/]{2}/.test(p)) throw new Error(`${name}: network paths (\\\\server\\... or //server/...) are not allowed`);
  if (MAC) {
    if (!p.startsWith('/')) throw new Error(`${name} must be a full path like /Users/you/Pictures/file.png`);
    if (/[\u0000-\u001f]/.test(p)) throw new Error(`${name} contains control characters`);
    return path.posix.normalize(p);
  }
  if (!/^[A-Za-z]:[\\/]/.test(p)) throw new Error(`${name} must be a full path like C:\\folder\\file`);
  // After "C:" a colon is an NTFS stream (taken.png:x writes inside an existing file).
  if (/[:<>"|?*\u0000-\u001f]/.test(p.slice(2))) throw new Error(`${name} contains characters Windows paths cannot have (: * ? " < > |)`);
  return path.win32.normalize(p);
}
function existingFile(p, name, exts) {
  p = localPath(p, name);
  if (!exts.includes(path.extname(p).toLowerCase())) throw new Error(`${name} must end in ${exts.join(', ')}`);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new Error(`${name}: file not found: ${p}`);
  return p;
}
const writing = new Set(); // output paths a call in this session may still write
function newFile(p, name, exts) {
  p = localPath(p, name);
  if (!exts.includes(path.extname(p).toLowerCase())) throw new Error(`${name} must end in ${exts.join(', ')}`);
  if (!fs.existsSync(path.dirname(p))) throw new Error(`${name}: folder does not exist: ${path.dirname(p)}`);
  if (fs.existsSync(p) || writing.has(p.toLowerCase())) throw new Error(`${name} already exists or another call is writing it; pick a new file name (this tool never overwrites)`);
  return p;
}
// Hold the name while the call runs, and keep holding it if Photoshop may still write it later (timeout).
async function writeOnce(out, fn) {
  const key = out.toLowerCase();
  writing.add(key);
  let keep = false;
  try { return await fn(); }
  catch (e) { keep = /did not answer/.test(e.message) && !fs.existsSync(out); throw e; }
  finally { if (!keep) writing.delete(key); }
}
// Documents and layers: a number is an id (from list_documents / get_layers), text is an exact name.
function ref(v, name) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return Math.round(num(v, name, { min: 1, max: 1e9 }));
  return str(v, name, 255);
}
function color(c, name = 'color') {
  if (typeof c === 'string') {
    const m = /^#?([0-9a-f]{6})$/i.exec(c.trim());
    if (!m) throw new Error(`${name} must be a hex colour like "#ff8800" or {red, green, blue}`);
    const n = parseInt(m[1], 16);
    return { red: n >> 16, green: (n >> 8) & 255, blue: n & 255 };
  }
  const in255 = (x) => (typeof x === 'number' || (typeof x === 'string' && x.trim() !== '')) && Number(x) >= 0 && Number(x) <= 255;
  const ok = c && typeof c === 'object' && ['red', 'green', 'blue'].every((k) => in255(c[k]));
  if (!ok) throw new Error(`${name} must be a hex colour like "#ff8800" or {red, green, blue} with values 0-255`);
  return { red: Math.round(c.red), green: Math.round(c.green), blue: Math.round(c.blue) };
}
const optColor = (c, name) => (c === undefined || c === null ? undefined : color(c, name));
function rect(a) {
  const r = {};
  for (const k of ['left', 'top', 'right', 'bottom']) r[k] = num(a[k], k, { min: -1e5, max: 1e6 });
  if (r.right <= r.left || r.bottom <= r.top) throw new Error('right must be greater than left and bottom greater than top');
  return r;
}

// Photoshop can report a save that never happened (for example while a popup blocks it), so check the file.
function written(p, res) {
  const st = fs.existsSync(p) ? fs.statSync(p) : null;
  if (!st || !st.size) throw new Error(`Photoshop reported success but ${p} was not written. A popup or dialog in Photoshop may be blocking it: dismiss it and try again.`);
  return { ...res, file_kb: Math.round(st.size / 1024) };
}

// ---------- tools
const OPEN_EXTS = ['.psd', '.psb', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.gif', '.bmp', '.webp'];
const PLACE_EXTS = ['.psd', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.gif', '.bmp', '.webp', '.svg'];
const S = (description) => ({ type: 'string', description });
const N = (description) => ({ type: 'number', description });
const B = (description) => ({ type: 'boolean', description });
const E = (values, description) => ({ type: 'string', enum: values, description });
const COLOR = { type: ['string', 'object'], description: 'Hex like "#ff8800", or {red, green, blue} 0-255' };
const DOC = { document: { type: ['string', 'number'], description: 'Document id or exact name. Leave out for the active document.' } };
const LAYER = { layer: { type: ['string', 'number'], description: 'Layer id (from get_layers) or exact name. Leave out for the selected layer.' } };
const RECT = { left: N('Pixels from the left edge'), top: N('Pixels from the top'), right: N('Pixels from the left edge'), bottom: N('Pixels from the top') };
const RO = { readOnlyHint: true };
const base = (a) => ({ document: ref(a.document, 'document') });
const withLayer = (a) => ({ ...base(a), layer: ref(a.layer, 'layer') });

const RESAMPLE = ['bicubic_smoother', 'preserve_details', 'bicubic_sharper', 'bicubic', 'bilinear', 'nearest_neighbor'];

const TOOLS = [
  // ----- status and reading
  {
    name: 'photoshop_status',
    description: 'Check the link to Photoshop and show its version and the active document. Starts Photoshop if it is not running (can take a minute or two).',
    properties: {},
    annotations: RO,
    run: () => callPhotoshop('status', {}, 20_000),
  },
  {
    name: 'quit_photoshop',
    description: 'Close Photoshop when you are done with it. Refuses if any open document has unsaved changes (save or close them first). Photoshop also closes by itself 5 minutes after the last command if a chat started it and nothing is unsaved.',
    properties: {},
    run: () => quitPhotoshop(),
  },
  {
    name: 'list_documents',
    description: 'List the open documents with id, name, size in pixels, resolution, colour mode, file path and whether they have unsaved changes.',
    properties: {},
    annotations: RO,
    run: () => callPhotoshop('list_documents'),
  },
  {
    name: 'get_layers',
    description: 'Show the layer tree of a document, top layer first: id, name, kind (pixel, text, group, smartObject...), visibility, opacity, blend mode, bounds in pixels, and font/size/colour for text layers. Use the ids with the layer tools.',
    properties: { ...DOC, depth: N('How many group levels to open, 1-10 (default 4)') },
    annotations: RO,
    run: (a) => callPhotoshop('get_layers', { ...base(a), depth: Math.round(optNum(a.depth, 'depth', { min: 1, max: 10 }) ?? 4) }),
  },
  {
    name: 'list_fonts',
    description: 'List installed fonts, optionally filtered by text. add_text and edit_text take the "font" value (the PostScript name, like "ArialMT" or "Arial-BoldMT").',
    properties: { filter: S('Only fonts whose name contains this, like "arial" or "bold"'), limit: N('Max results, 1-500 (default 50)') },
    annotations: RO,
    run: (a) => callPhotoshop('list_fonts', { filter: optStr(a.filter, 'filter', 100), limit: Math.round(optNum(a.limit, 'limit', { min: 1, max: 500 }) ?? 50) }, 120_000),
  },
  {
    name: 'preview',
    description: 'Show you a downscaled picture of a document as it looks now (all visible layers), to check your work. Nothing is saved to disk.',
    properties: { ...DOC, max_size: N('Longest side in pixels, 64-2048 (default 1024)') },
    annotations: RO,
    run: async (a) => {
      const r = await callPhotoshop('preview', { ...base(a), max_size: Math.round(optNum(a.max_size, 'max_size', { min: 64, max: 2048 }) ?? 1024) }, 120_000);
      if (!r || typeof r.data !== 'string') throw new Error('Photoshop returned no image');
      return { content: [{ type: 'text', text: `${r.document}: preview ${r.width}x${r.height}` }, { type: 'image', data: r.data, mimeType: r.mime || 'image/jpeg' }] };
    },
  },
  // ----- documents
  {
    name: 'create_document',
    description: 'Create a new RGB document and make it active. Text sizes are in pixels, so the default 72 ppi keeps everything in pixels.',
    properties: {
      name: S('Document name'),
      width: N('Pixels'),
      height: N('Pixels'),
      resolution: N('Pixels per inch (default 72)'),
      fill: E(['white', 'transparent'], 'Background (default white)'),
      color: { ...COLOR, description: 'Fill the background with this colour instead' },
    },
    required: ['width', 'height'],
    run: (a) => callPhotoshop('create_document', {
      name: optStr(a.name, 'name', 200) ?? 'Untitled',
      width: Math.round(num(a.width, 'width', { min: 1, max: 30000 })),
      height: Math.round(num(a.height, 'height', { min: 1, max: 30000 })),
      resolution: optNum(a.resolution, 'resolution', { min: 1, max: 3000 }) ?? 72,
      fill: oneOf(a.fill, 'fill', ['white', 'transparent'], 'white'),
      color: optColor(a.color),
    }),
  },
  {
    name: 'open_document',
    description: `Open an image file (${OPEN_EXTS.join(' ')}) in Photoshop. Photoshop starts by itself if needed.`,
    properties: { path: S('Full path, like C:\\Pictures\\photo.jpg or /Users/you/Pictures/photo.jpg') },
    required: ['path'],
    run: (a) => callPhotoshop('open_document', { path: existingFile(a.path, 'path', OPEN_EXTS) }, 5 * 60_000),
  },
  {
    name: 'close_document',
    description: 'Close a document. Refuses if it has unsaved changes, unless discard_changes is true. Ask the user before discarding their changes.',
    properties: { ...DOC, discard_changes: B('Close even though unsaved changes will be lost') },
    annotations: { destructiveHint: true },
    run: (a) => callPhotoshop('close_document', { ...base(a), discard_changes: a.discard_changes === true }),
  },
  {
    name: 'save_psd',
    description: 'Save a document as a new layered .psd file. The document then belongs to that file (unless as_copy). Never overwrites an existing file.',
    properties: { ...DOC, path: S('Full path of the new .psd'), as_copy: B('Save a copy and keep working on the original') },
    required: ['path'],
    run: async (a) => {
      const p = newFile(a.path, 'path', ['.psd']);
      return writeOnce(p, async () => written(p, await callPhotoshop('save_psd', { ...base(a), path: p, as_copy: a.as_copy === true }, 5 * 60_000)));
    },
  },
  {
    name: 'export_image',
    description: 'Export a flattened copy of a document as a new .png or .jpg file. The document itself is unchanged. Never overwrites an existing file.',
    properties: { ...DOC, path: S('Full path of the new file, ending in .png, .jpg or .jpeg'), quality: N('JPEG quality 0-12 (default 10)') },
    required: ['path'],
    run: async (a) => {
      const p = newFile(a.path, 'path', ['.png', '.jpg', '.jpeg']);
      const quality = Math.round(optNum(a.quality, 'quality', { min: 0, max: 12 }) ?? 10);
      return writeOnce(p, async () => written(p, await callPhotoshop('export_image', { ...base(a), path: p, quality }, 5 * 60_000)));
    },
  },
  // ----- layers
  {
    name: 'add_layer',
    description: 'Add an empty pixel layer or a layer group.',
    properties: { ...DOC, name: S('Layer name'), kind: E(['pixel', 'group'], 'Default pixel'), above: { type: ['string', 'number'], description: 'Put it above this layer (id or name). Default: above the selected layer.' } },
    run: (a) => callPhotoshop('add_layer', { ...base(a), name: optStr(a.name, 'name', 255) ?? 'Layer', kind: oneOf(a.kind, 'kind', ['pixel', 'group'], 'pixel'), above: ref(a.above, 'above') }),
  },
  {
    name: 'edit_layer',
    description: 'Change a layer: rename, show/hide, opacity, fill opacity, blend mode (normal, multiply, screen, overlay, softLight, colorDodge...), or move it by some pixels.',
    properties: {
      ...DOC,
      ...LAYER,
      name: S('New name'),
      visible: B('Show (true) or hide (false)'),
      opacity: N('0-100'),
      fill_opacity: N('0-100'),
      blend_mode: S('Blend mode name, like multiply or softLight'),
      move_x: N('Move right by this many pixels (negative: left)'),
      move_y: N('Move down by this many pixels (negative: up)'),
    },
    run: (a) => callPhotoshop('edit_layer', {
      ...withLayer(a),
      name: optStr(a.name, 'name', 255),
      visible: optBool(a.visible),
      opacity: optNum(a.opacity, 'opacity', { min: 0, max: 100 }),
      fill_opacity: optNum(a.fill_opacity, 'fill_opacity', { min: 0, max: 100 }),
      blend_mode: a.blend_mode === undefined ? undefined : (() => {
        if (!/^[a-z _-]{3,30}$/i.test(String(a.blend_mode))) throw new Error('blend_mode must be a name like multiply or softLight');
        return a.blend_mode;
      })(),
      move_x: optNum(a.move_x, 'move_x', { min: -1e5, max: 1e5 }),
      move_y: optNum(a.move_y, 'move_y', { min: -1e5, max: 1e5 }),
    }),
  },
  {
    name: 'arrange_layer',
    description: 'Change a layer\'s place in the stack: to the top or bottom, above or below another layer, or inside a group.',
    properties: { ...DOC, ...LAYER, to: E(['top', 'bottom', 'above', 'below', 'inside'], 'Where to put it'), target: { type: ['string', 'number'], description: 'The other layer or group (for above, below, inside)' } },
    required: ['to'],
    run: (a) => {
      const to = oneOf(a.to, 'to', ['top', 'bottom', 'above', 'below', 'inside']);
      const target = ref(a.target, 'target');
      if (!['top', 'bottom'].includes(to) && target === undefined) throw new Error(`target is required for "${to}"`);
      return callPhotoshop('arrange_layer', { ...withLayer(a), to, target });
    },
  },
  {
    name: 'duplicate_layer',
    description: 'Copy a layer (it goes above the original).',
    properties: { ...DOC, ...LAYER, name: S('Name for the copy') },
    run: (a) => callPhotoshop('duplicate_layer', { ...withLayer(a), name: optStr(a.name, 'name', 255) }),
  },
  {
    name: 'delete_layer',
    description: 'Delete a layer. The undo tool (or Edit > Undo) brings it back.',
    properties: { ...DOC, ...LAYER },
    annotations: { destructiveHint: true },
    run: (a) => callPhotoshop('delete_layer', withLayer(a)),
  },
  {
    name: 'transform_layer',
    description: 'Scale (percent), rotate (degrees, clockwise) and/or flip a layer around its centre.',
    properties: { ...DOC, ...LAYER, scale_x: N('Width percent, 100 = unchanged'), scale_y: N('Height percent (default: same as scale_x)'), rotate: N('Degrees, -360 to 360'), flip: E(['horizontal', 'vertical', 'both'], 'Mirror the layer') },
    run: (a) => callPhotoshop('transform_layer', {
      ...withLayer(a),
      scale_x: optNum(a.scale_x, 'scale_x', { min: 0.1, max: 10000 }),
      scale_y: optNum(a.scale_y, 'scale_y', { min: 0.1, max: 10000 }),
      rotate: optNum(a.rotate, 'rotate', { min: -360, max: 360 }),
      flip: oneOf(a.flip, 'flip', ['horizontal', 'vertical', 'both']),
    }),
  },
  {
    name: 'add_text',
    description: 'Add a text layer. (x, y) is where the first line\'s baseline starts, in pixels. New lines in text start new lines.',
    properties: { ...DOC, text: S('The text'), x: N('Pixels from the left'), y: N('Pixels from the top to the baseline'), font: S('PostScript font name from list_fonts, like "ArialMT" (default: Photoshop\'s)'), size: N('Font size in pixels (default 48)'), color: COLOR, name: S('Layer name (default: the text)') },
    required: ['text', 'x', 'y'],
    run: (a) => callPhotoshop('add_text', {
      ...base(a),
      text: str(a.text, 'text', 5000),
      x: num(a.x, 'x', { min: -1e5, max: 1e6 }),
      y: num(a.y, 'y', { min: -1e5, max: 1e6 }),
      font: optStr(a.font, 'font', 200),
      size: optNum(a.size, 'size', { min: 0.1, max: 5000 }) ?? 48,
      color: optColor(a.color),
      name: optStr(a.name, 'name', 255),
    }),
  },
  {
    name: 'edit_text',
    description: 'Change a text layer\'s words, font, size (pixels) or colour. Applies to all of its text.',
    properties: { ...DOC, ...LAYER, text: S('New text'), font: S('PostScript font name'), size: N('Pixels'), color: COLOR },
    run: (a) => callPhotoshop('edit_text', {
      ...withLayer(a),
      text: a.text === undefined ? undefined : str(a.text, 'text', 5000),
      font: optStr(a.font, 'font', 200),
      size: optNum(a.size, 'size', { min: 0.1, max: 5000 }),
      color: optColor(a.color),
    }),
  },
  // ----- painting
  {
    name: 'fill',
    description: 'Fill the current selection on a pixel layer with a colour, or the whole layer if nothing is selected.',
    properties: { ...DOC, ...LAYER, color: COLOR, opacity: N('0-100 (default 100)') },
    required: ['color'],
    run: (a) => callPhotoshop('fill', { ...withLayer(a), color: color(a.color), opacity: optNum(a.opacity, 'opacity', { min: 1, max: 100 }) ?? 100 }),
  },
  {
    name: 'content_aware_fill',
    description: 'Content-Aware Fill (Edit > Fill > Content-Aware): rebuild the current selection on a pixel layer from the pixels around it, to remove an object. Select the area first.',
    properties: { ...DOC, ...LAYER },
    run: (a) => callPhotoshop('content_aware_fill', withLayer(a), 5 * 60_000),
  },
  {
    name: 'draw_shape',
    description: 'Draw a filled rectangle or ellipse on a new pixel layer. Clears the current selection.',
    properties: { ...DOC, shape: E(['rectangle', 'ellipse'], 'Default rectangle'), ...RECT, color: COLOR, opacity: N('0-100 (default 100)'), name: S('Layer name') },
    required: ['left', 'top', 'right', 'bottom', 'color'],
    run: (a) => callPhotoshop('draw_shape', {
      ...base(a),
      shape: oneOf(a.shape, 'shape', ['rectangle', 'ellipse'], 'rectangle'),
      ...rect(a),
      color: color(a.color),
      opacity: optNum(a.opacity, 'opacity', { min: 1, max: 100 }) ?? 100,
      name: optStr(a.name, 'name', 255),
    }),
  },
  // ----- whole image
  {
    name: 'resize_image',
    description: 'Resize the whole image (resample). Give width or height alone to keep the proportions. method: bicubic_smoother (best for enlarging without adding detail), preserve_details (sharper, invents some detail), bicubic_sharper (shrinking), bicubic, bilinear, nearest_neighbor; default is Photoshop\'s automatic choice.',
    properties: { ...DOC, width: N('Pixels'), height: N('Pixels'), resolution: N('Pixels per inch'), method: E(RESAMPLE, 'Resampling method') },
    run: (a) => {
      const args = { ...base(a), width: optNum(a.width, 'width', { min: 1, max: 30000 }), height: optNum(a.height, 'height', { min: 1, max: 30000 }), resolution: optNum(a.resolution, 'resolution', { min: 1, max: 3000 }), method: a.method === undefined ? undefined : oneOf(a.method, 'method', RESAMPLE) };
      if (args.width === undefined && args.height === undefined && args.resolution === undefined) throw new Error('give width, height or resolution');
      return callPhotoshop('resize_image', args, 5 * 60_000);
    },
  },
  {
    name: 'resize_canvas',
    description: 'Change the canvas size without scaling the image (adds or cuts edges).',
    properties: { ...DOC, width: N('Pixels'), height: N('Pixels'), anchor: E(['top-left', 'top-center', 'top-right', 'middle-left', 'middle-center', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'], 'Which part stays fixed (default middle-center)') },
    required: ['width', 'height'],
    run: (a) => callPhotoshop('resize_canvas', {
      ...base(a),
      width: Math.round(num(a.width, 'width', { min: 1, max: 30000 })),
      height: Math.round(num(a.height, 'height', { min: 1, max: 30000 })),
      anchor: oneOf(a.anchor, 'anchor', ['top-left', 'top-center', 'top-right', 'middle-left', 'middle-center', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'], 'middle-center'),
    }),
  },
  {
    name: 'crop',
    description: 'Crop the document to a rectangle (pixels).',
    properties: { ...DOC, ...RECT },
    required: ['left', 'top', 'right', 'bottom'],
    annotations: { destructiveHint: true },
    run: (a) => callPhotoshop('crop', { ...base(a), ...rect(a) }),
  },
  {
    name: 'rotate_canvas',
    description: 'Rotate the whole canvas by an angle in degrees (clockwise; 90, 180, -90 or any angle).',
    properties: { ...DOC, angle: N('Degrees, -360 to 360') },
    required: ['angle'],
    run: (a) => callPhotoshop('rotate_canvas', { ...base(a), angle: num(a.angle, 'angle', { min: -360, max: 360 }) }),
  },
  // ----- adjustments and filters
  {
    name: 'adjust',
    description: 'Apply a colour adjustment directly to a pixel layer (inside the selection if there is one). kind brightness_contrast uses brightness (-150..150) and contrast (-50..100); levels uses input_black, input_white, gamma (0.1-9.99), output_black, output_white (0-255); curves uses points [[input, output], ...] (0-255, 2-16 points); hue_saturation uses hue (-180..180), saturation and lightness (-100..100).',
    properties: {
      ...DOC,
      ...LAYER,
      kind: E(['brightness_contrast', 'levels', 'curves', 'hue_saturation'], 'Which adjustment'),
      brightness: N('-150 to 150'),
      contrast: N('-50 to 100'),
      input_black: N('0-253'),
      input_white: N('2-255'),
      gamma: N('0.1-9.99'),
      output_black: N('0-255'),
      output_white: N('0-255'),
      points: { type: 'array', items: { type: 'array', items: { type: 'number' } }, description: 'Curve points [[0,0],[128,150],[255,255]]' },
      hue: N('-180 to 180'),
      saturation: N('-100 to 100'),
      lightness: N('-100 to 100'),
    },
    required: ['kind'],
    run: (a) => {
      const kind = oneOf(a.kind, 'kind', ['brightness_contrast', 'levels', 'curves', 'hue_saturation']);
      const args = { ...withLayer(a), kind };
      if (kind === 'brightness_contrast') {
        Object.assign(args, { brightness: optNum(a.brightness, 'brightness', { min: -150, max: 150 }) ?? 0, contrast: optNum(a.contrast, 'contrast', { min: -50, max: 100 }) ?? 0 });
      } else if (kind === 'levels') {
        Object.assign(args, {
          input_black: Math.round(optNum(a.input_black, 'input_black', { min: 0, max: 253 }) ?? 0),
          input_white: Math.round(optNum(a.input_white, 'input_white', { min: 2, max: 255 }) ?? 255),
          gamma: optNum(a.gamma, 'gamma', { min: 0.1, max: 9.99 }) ?? 1,
          output_black: Math.round(optNum(a.output_black, 'output_black', { min: 0, max: 255 }) ?? 0),
          output_white: Math.round(optNum(a.output_white, 'output_white', { min: 0, max: 255 }) ?? 255),
        });
        if (args.input_white - args.input_black < 2) throw new Error('input_white must be at least 2 above input_black');
      } else if (kind === 'curves') {
        if (!Array.isArray(a.points) || a.points.length < 2 || a.points.length > 16) throw new Error('points must be a list of 2-16 [input, output] pairs');
        args.points = a.points.map((p) => {
          if (!Array.isArray(p) || p.length !== 2) throw new Error('each point must be [input, output]');
          return p.map((v) => Math.round(num(v, 'curve value', { min: 0, max: 255 })));
        }).sort((x, y) => x[0] - y[0]);
        if (new Set(args.points.map((p) => p[0])).size !== args.points.length) throw new Error('curve points need different input values');
      } else {
        Object.assign(args, { hue: optNum(a.hue, 'hue', { min: -180, max: 180 }) ?? 0, saturation: optNum(a.saturation, 'saturation', { min: -100, max: 100 }) ?? 0, lightness: optNum(a.lightness, 'lightness', { min: -100, max: 100 }) ?? 0 });
      }
      return callPhotoshop('adjust', args, 2 * 60_000);
    },
  },
  {
    name: 'apply_filter',
    description: 'Apply a filter to a pixel layer (inside the selection if there is one): gaussian_blur (radius 0.1-250 px), motion_blur (angle -360..360, distance 1-2000 px), sharpen, sharpen_more, unsharp_mask (amount 1-500 %, radius 0.1-1000 px, threshold 0-255), high_pass (radius 0.1-1000 px).',
    properties: {
      ...DOC,
      ...LAYER,
      filter: E(['gaussian_blur', 'motion_blur', 'sharpen', 'sharpen_more', 'unsharp_mask', 'high_pass'], 'Which filter'),
      radius: N('Pixels'),
      angle: N('Degrees (motion_blur)'),
      distance: N('Pixels (motion_blur)'),
      amount: N('Percent (unsharp_mask)'),
      threshold: N('Levels (unsharp_mask)'),
    },
    required: ['filter'],
    run: (a) => {
      const filter = oneOf(a.filter, 'filter', ['gaussian_blur', 'motion_blur', 'sharpen', 'sharpen_more', 'unsharp_mask', 'high_pass']);
      const rmax = filter === 'gaussian_blur' ? 250 : 1000;
      return callPhotoshop('apply_filter', {
        ...withLayer(a),
        filter,
        radius: optNum(a.radius, 'radius', { min: 0.1, max: rmax }),
        angle: optNum(a.angle, 'angle', { min: -360, max: 360 }),
        distance: optNum(a.distance, 'distance', { min: 1, max: 2000 }),
        amount: optNum(a.amount, 'amount', { min: 1, max: 500 }),
        threshold: optNum(a.threshold, 'threshold', { min: 0, max: 255 }),
      }, 5 * 60_000);
    },
  },
  // ----- selection
  {
    name: 'select',
    description: 'Change the selection: all, none, invert, or a rectangle/ellipse (pixels, optional feather). Fills, adjustments and filters then apply only inside it.',
    properties: { ...DOC, mode: E(['all', 'none', 'invert', 'rectangle', 'ellipse'], 'What to select'), ...RECT, feather: N('Soft edge in pixels, 0-250') },
    required: ['mode'],
    run: (a) => {
      const mode = oneOf(a.mode, 'mode', ['all', 'none', 'invert', 'rectangle', 'ellipse']);
      const shape = mode === 'rectangle' || mode === 'ellipse';
      return callPhotoshop('select', { ...base(a), mode, ...(shape ? rect(a) : {}), feather: optNum(a.feather, 'feather', { min: 0, max: 250 }) });
    },
  },
  // ----- place
  {
    name: 'place_image',
    description: `Place an image file (${PLACE_EXTS.join(' ')}) into a document as a new smart object layer, optionally moving its top-left corner to (x, y). Photoshop may scale big images down to fit.`,
    properties: { ...DOC, path: S('Full path of the image'), name: S('Layer name'), x: N('Left edge in pixels'), y: N('Top edge in pixels') },
    required: ['path'],
    run: (a) => callPhotoshop('place_image', {
      ...base(a),
      path: existingFile(a.path, 'path', PLACE_EXTS),
      name: optStr(a.name, 'name', 255),
      x: optNum(a.x, 'x', { min: -1e5, max: 1e6 }),
      y: optNum(a.y, 'y', { min: -1e5, max: 1e6 }),
    }, 2 * 60_000),
  },
  // ----- history
  {
    name: 'undo',
    description: 'Step back in a document\'s history (each tool edit is one step, named "MCP: ...").',
    properties: { ...DOC, steps: N('How many steps, 1-50 (default 1)') },
    run: (a) => callPhotoshop('undo', { ...base(a), steps: Math.round(optNum(a.steps, 'steps', { min: 1, max: 50 }) ?? 1) }),
  },
];

async function callTool(name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  try {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
    const extra = Object.keys(args).filter((k) => !Object.hasOwn(tool.properties, k));
    if (extra.length) throw new Error(`unknown argument ${extra.join(', ')}; this tool takes ${Object.keys(tool.properties).join(', ') || 'no arguments'}`);
    for (const k of tool.required || []) if (args[k] === undefined) throw new Error(`${k} is required`);
    const out = await tool.run(args);
    if (out && Array.isArray(out.content)) return out;
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

// ---------- MCP over stdio (newline-delimited JSON-RPC)
const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const listed = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: { type: 'object', properties: t.properties, required: t.required || [], additionalProperties: false },
  annotations: t.annotations || {},
}));

async function handle(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notification
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  try {
    if (method === 'initialize') {
      return reply({
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'layer-relay', version: '1.0.0' },
        instructions: 'Controls Adobe Photoshop through the Layer Relay plugin; Photoshop starts by itself when a tool needs it. Read get_layers before editing layers and use preview to see the result. Every edit is one undo step in Photoshop. Outputs never overwrite files; work on a new document or save under a new name rather than changing the user\'s originals.',
      });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: listed });
    if (method === 'tools/call') return reply(await callTool(params?.name, params?.arguments || {}));
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim()) handle(line).catch((e) => log(e.stack || e));
});
rl.on('close', () => process.exit(0));
