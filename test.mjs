#!/usr/bin/env node
// Self-check without Photoshop: talks to server.mjs over stdio like an MCP client does, and plays the plugin over HTTP.
// Run after setup.mjs, while no chat is using the Photoshop link (it needs port 47614).
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = fs.readFileSync(path.join(HERE, '.bridge-token'), 'utf8').trim();
const SERVER_TOKEN = fs.readFileSync(path.join(HERE, '.bridge-server-token'), 'utf8').trim();
const BASE = 'http://127.0.0.1:47614';
const JPEG_B64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AN//Z';

const srv = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
  env: { ...process.env, LAYER_RELAY_CONNECT_WAIT_MS: '1500', LAYER_RELAY_NO_LAUNCH: '1' },
  stdio: ['pipe', 'pipe', 'inherit'],
});
let buf = '';
let nextId = 1;
const waiting = new Map();
srv.stdout.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
    const m = JSON.parse(buf.slice(0, i));
    waiting.get(m.id)?.(m);
  }
});
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  srv.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
const textOf = (r) => r.content[0].text;
const fails = (r, re) => assert.ok(r.isError && re.test(textOf(r)), textOf(r));

// fake plugin: same protocol as plugin/main.js
let pluginOn = false;
const seen = [];
async function plugin(handler) {
  while (pluginOn) {
    try {
      const r = await fetch(`${BASE}/next`, { headers: { 'x-bridge-token': TOKEN } });
      if (r.status !== 200) continue;
      const cmd = await r.json();
      assert.equal(cmd.server, SERVER_TOKEN, 'replies carry the server secret');
      seen.push(cmd);
      let out;
      try {
        out = { id: cmd.id, ok: true, result: await handler(cmd) };
      } catch (e) {
        out = { id: cmd.id, ok: false, error: e.message };
      }
      await fetch(`${BASE}/result`, { method: 'POST', headers: { 'x-bridge-token': TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(out) });
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
const statusWithHost = (host) => new Promise((resolve) => {
  http.get({ host: '127.0.0.1', port: 47614, path: '/next', headers: { host, 'x-bridge-token': TOKEN } }, (r) => {
    r.resume();
    resolve(r.statusCode);
  });
});

let code = 0;
try {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'layer-relay');
  const { tools } = (await rpc('tools/list')).result;
  assert.ok(tools.length >= 25, `only ${tools.length} tools`);
  assert.ok(!tools.some((t) => /(^|_)(script|jsx|eval|execute|run_code|batch_?play|delete_file)(_|$)/i.test(t.name)), 'a script or file-delete tool slipped in');

  // No plugin yet: clear error, and the bridge is now listening.
  fails(await call('photoshop_status'), /did not connect|not running/);

  // The bridge refuses requests without the token or from a foreign Host (DNS rebinding).
  assert.equal((await fetch(`${BASE}/next`)).status, 401);
  assert.equal((await fetch(`${BASE}/next`, { headers: { 'x-bridge-token': 'wrong' } })).status, 401);
  assert.equal(await statusWithHost('evil.example:47614'), 421);

  // Input checks happen before anything reaches Photoshop.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'psmcp-'));
  const existing = path.join(tmp, 'taken.png');
  fs.writeFileSync(existing, '');
  fails(await call('export_image', { path: '\\\\server\\share\\a.png' }), /network/);
  fails(await call('export_image', { path: existing }), /already exists/);
  fails(await call('export_image', { path: path.join(tmp, 'a.exe') }), /must end in/);
  fails(await call('export_image', { path: 'relative.png' }), /full path/);
  if (process.platform === 'win32') fails(await call('export_image', { path: path.join(tmp, 'a?.png') }), /characters/);
  fails(await call('export_image', { path: '//server/share/a.png' }), /network/);
  fails(await call('save_psd', { path: path.join(tmp, 'nope', 'x.psd') }), /folder does not exist/);
  fails(await call('save_psd', { path: path.join(tmp, 'x.png') }), /must end in \.psd/);
  fails(await call('open_document', { path: path.join(tmp, 'missing.psd') }), /not found/);
  fails(await call('open_document', { path: path.join(tmp, 'a.txt') }), /must end in/);
  fails(await call('place_image', { path: existing.replace('.png', '.lnk') }), /must end in/);
  fails(await call('create_document', { width: 0, height: 100 }), /width must be/);
  fails(await call('create_document', { height: 100 }), /width is required/);
  fails(await call('add_text', { text: 'hi', x: 1, y: 2, color: '#12345' }), /hex colour/);
  fails(await call('fill', { color: { red: 300, green: 0, blue: 0 } }), /0-255/);
  fails(await call('resize_image', { width: 100, method: 'lanczos' }), /method must be one of/);
  assert.ok(tools.some((t) => t.name === 'content_aware_fill'), 'content_aware_fill listed');
  const q = await call('quit_photoshop'); // Photoshop is closed during the self-check
  assert.ok(!q.isError && /not running/.test(textOf(q)), textOf(q));
  fails(await call('draw_shape', { left: 10, top: 10, right: 5, bottom: 20, color: '#ff0000' }), /greater than left/);
  fails(await call('adjust', { kind: 'curves', points: [[0, 0]] }), /2-16/);
  fails(await call('adjust', { kind: 'levels', input_black: 200, input_white: 201 }), /at least 2/);
  fails(await call('adjust', { kind: 'posterize' }), /kind must be one of/);
  if (process.platform === 'win32') fails(await call('export_image', { path: `${existing}:x.png` }), /characters/);
  fails(await call('export_image', { path: path.join(tmp, 'b.png'), qualty: 5 }), /unknown argument qualty/);
  fails(await call('create_document', { width: true, height: 100 }), /width must be/);
  fails(await call('apply_filter', { filter: 'gaussian_blur', radius: 9999 }), /radius must be/);
  fails(await call('arrange_layer', { to: 'above' }), /target is required/);
  fails(await call('edit_layer', { blend_mode: 'x; alert(1)' }), /blend_mode/);
  fails(await call('select', { mode: 'rectangle', left: 0, top: 0 }), /right must be/);
  fails(await call('undo', { steps: 999 }), /steps must be/);
  fails(await call('no_such_tool'), /Unknown tool/);

  // Round trips through the fake plugin.
  pluginOn = true;
  plugin(async (cmd) => {
    if (cmd.op === 'list_documents') return [{ id: 7, name: 'Scratch', active: true }];
    if (cmd.op === 'preview') return { document: 'Scratch', width: 1, height: 1, mime: 'image/jpeg', data: JPEG_B64 };
    if (cmd.op === 'crop') throw new Error('boom from Photoshop');
    if (cmd.op === 'export_image' && !cmd.args.path.includes('silent')) fs.writeFileSync(cmd.args.path, 'img');
    return {};
  });
  let r = await call('list_documents');
  assert.ok(!r.isError, textOf(r));
  assert.equal(JSON.parse(textOf(r))[0].name, 'Scratch');
  fails(await call('crop', { left: 0, top: 0, right: 10, bottom: 10 }), /boom from Photoshop/);
  r = await call('preview', { max_size: 300 });
  assert.equal(r.content[1]?.type, 'image', JSON.stringify(r).slice(0, 300));
  assert.equal(seen.at(-1).args.max_size, 300);
  fails(await call('add_text', { text: 'Hello', x: 10, y: 50, layer: 'ignored' }), /unknown argument layer/);
  await call('add_text', { text: 'Hello', x: 10, y: 50, color: '#ff8800' });
  assert.deepEqual(seen.at(-1).args.color, { red: 255, green: 136, blue: 0 });
  await call('edit_layer', { layer: 12, opacity: 50 });
  assert.equal(seen.at(-1).args.layer, 12);
  await call('edit_layer', { layer: '2023', visible: false });
  assert.equal(seen.at(-1).args.layer, '2023', 'a numeric-looking name stays a name');
  await call('adjust', { kind: 'curves', points: [[255, 255], [0, 0], [128, 160]] });
  assert.deepEqual(seen.at(-1).args.points, [[0, 0], [128, 160], [255, 255]]);
  const out = path.join(tmp, 'out.png');
  r = await call('export_image', { path: out });
  assert.ok(!r.isError && JSON.parse(textOf(r)).file_kb === 0, textOf(r));
  assert.equal(seen.at(-1).args.path, out);
  // Photoshop says it saved but wrote nothing (e.g. a popup blocked it): the tool must say so.
  fails(await call('export_image', { path: path.join(tmp, 'silent.png') }), /was not written/);
  const both = await Promise.all([call('list_documents'), call('get_layers')]);
  assert.ok(both.every((x) => !x.isError), 'parallel calls');
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`all checks passed (${tools.length} tools)`);
} catch (e) {
  console.error('FAILED:', e.message);
  code = 1;
} finally {
  pluginOn = false;
  srv.kill();
  setTimeout(() => process.exit(code), 200);
}
