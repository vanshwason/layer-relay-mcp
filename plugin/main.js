// Layer Relay: the plug-in half. It polls the local MCP server and runs only the operations in OPS below.
// There is deliberately no way to run script text or raw batchPlay descriptors sent from outside:
// the few batchPlay descriptors here are fixed, built from checked numbers.
const ps = require('photoshop');
const uxp = require('uxp');
const { app, core, action, imaging } = ps;
const K = ps.constants || {};
const lfs = uxp.storage.localFileSystem;
const { port, token, serverToken } = window.BRIDGE; // written by setup.mjs
const BASE = `http://127.0.0.1:${port}`;

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function setStatus(msg, ok) {
  $('status').textContent = msg;
  $('status').className = ok ? 'ok' : 'wait';
}
function logLine(msg) {
  const row = document.createElement('div');
  row.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  $('log').prepend(row);
  while ($('log').childElementCount > 40) $('log').lastElementChild.remove();
}

// ---------- helpers
function need(obj, fn, what) {
  if (!obj || typeof obj[fn] !== 'function') throw new Error(`${what} is not available in this Photoshop version (${uxp.host.version})`);
}
function activeDoc() {
  try {
    return app.documents.length ? app.activeDocument : null;
  } catch {
    return null;
  }
}
function docOf(ref) {
  if (ref === undefined || ref === null || ref === '') {
    const d = activeDoc();
    if (!d) throw new Error('No document is open in Photoshop');
    return d;
  }
  const hits = [];
  const docs = app.documents;
  for (let i = 0; i < docs.length; i++) if (typeof ref === 'number' ? docs[i].id === ref : docs[i].name === ref) hits.push(docs[i]);
  if (hits.length !== 1) throw new Error(hits.length ? `${hits.length} documents are called "${ref}"; use its id from list_documents` : `No open document ${typeof ref === 'number' ? `with id ${ref}` : `called "${ref}"`}`);
  return hits[0];
}
function allLayers(doc) {
  const out = [];
  const walk = (layers) => {
    for (let i = 0; i < layers.length; i++) {
      out.push(layers[i]);
      if (layers[i].layers) walk(layers[i].layers);
    }
  };
  walk(doc.layers);
  return out;
}
function layerOf(doc, ref) {
  if (ref === undefined || ref === null || ref === '') {
    const act = doc.activeLayers;
    if (act && act.length === 1) return act[0];
    throw new Error(act && act.length ? 'Several layers are selected; pass layer' : 'No layer is selected; pass layer');
  }
  const hits = allLayers(doc).filter((l) => (typeof ref === 'number' ? l.id === ref : l.name === ref));
  if (hits.length !== 1) throw new Error(hits.length ? `${hits.length} layers are called "${ref}"; use its id from get_layers` : `No layer ${typeof ref === 'number' ? `with id ${ref}` : `called "${ref}"`} in "${doc.name}"`);
  return hits[0];
}
const round = (n) => Math.round(Number(n) * 100) / 100;
const box = (b) => (b ? { left: round(b.left), top: round(b.top), right: round(b.right), bottom: round(b.bottom) } : null);

function docInfo(d) {
  let path = null;
  try {
    path = d.path || null;
  } catch {}
  const act = activeDoc();
  return {
    id: d.id,
    name: d.name,
    width: d.width,
    height: d.height,
    resolution: d.resolution,
    mode: String(d.mode),
    bits: d.bitsPerChannel,
    saved: d.saved,
    path,
    active: !!act && act.id === d.id,
    selected_layers: (d.activeLayers || []).map((l) => ({ id: l.id, name: l.name })),
  };
}
function layerInfo(l) {
  const info = { id: l.id, name: l.name, kind: String(l.kind), visible: l.visible, opacity: round(l.opacity), blend: String(l.blendMode) };
  try {
    info.bounds = box(l.bounds);
  } catch {}
  if (l.isBackgroundLayer) info.background = true;
  if (l.allLocked) info.locked = true;
  if (info.kind === 'text') {
    try {
      const t = l.textItem;
      const cs = t.characterStyle;
      info.text = String(t.contents).slice(0, 500);
      info.font = cs.font;
      const size = cs.size;
      info.size_px = round(size && typeof size === 'object' ? size.value ?? size._value : size);
      info.color = `#${cs.color.rgb.hexValue}`;
    } catch {}
  }
  return info;
}

// Every edit is one undo step ("MCP: ..."). If it fails part-way, the step is rolled back.
// Photoshop's DOM calls can silently do nothing while a popup blocks Photoshop, so edits that must
// change the document (check: true) are verified by the new history step they leave.
const modal = (label, fn) => core.executeAsModal(fn, { commandName: `MCP: ${label}` });
const BLOCKED = 'A popup or dialog in Photoshop may be blocking it: dismiss it and try again. If this document keeps ignoring edits, save a copy and reopen it.';
function edit(doc, label, fn, { check = true } = {}) {
  return modal(label, async (ctx) => {
    const act = activeDoc();
    if (!act || act.id !== doc.id) app.activeDocument = doc;
    const before = doc.activeHistoryState.id;
    const h = ctx.hostControl;
    const sid = await h.suspendHistory({ documentID: doc.id, name: `MCP: ${label}` });
    let ok = false;
    let out;
    try {
      out = await fn();
      ok = true;
    } finally {
      await h.resumeHistory(sid, ok);
    }
    if (check && doc.activeHistoryState.id === before) throw new Error(`Photoshop did not apply "${label}". ${BLOCKED}`);
    return out;
  });
}
// batchPlay reports failures in its results instead of throwing.
async function play(descs) {
  const res = await action.batchPlay(descs, {});
  for (const r of res || []) if (r && r._obj === 'error') throw new Error(r.message || `Photoshop error ${r.result}`);
  return res;
}
const selectLayer = (l) => play([{ _obj: 'select', _target: [{ _ref: 'layer', _id: l.id }], makeVisible: false }]);
function solid(c) {
  const s = new app.SolidColor();
  s.rgb.red = c.red;
  s.rgb.green = c.green;
  s.rgb.blue = c.blue;
  return s;
}
const fillDesc = (c, opacity = 100) => ({
  _obj: 'fill',
  using: { _enum: 'fillContents', _value: 'color' },
  color: { _obj: 'RGBColor', red: c.red, grain: c.green, blue: c.blue },
  opacity: { _unit: 'percentUnit', _value: opacity },
  mode: { _enum: 'blendMode', _value: 'normal' },
});
function pixelLayer(l) {
  if (!['pixel', 'normal'].includes(String(l.kind))) throw new Error(`"${l.name}" is a ${l.kind} layer; this needs a pixel layer (add_layer, or pick another layer)`);
  return l;
}
function enumValue(table, name, what) {
  const key = String(name).replace(/[^a-z]/gi, '').toUpperCase();
  if (table && table[key]) return table[key];
  throw new Error(`Unknown ${what} "${name}". Use one of: ${Object.keys(table || {}).join(', ').toLowerCase()}`);
}

// ---------- files (the server checks paths first; checked again here)
// Windows (C:\...) or macOS (/Users/...) full paths; never network paths (\\server, //server).
const PATH = /^(?:[A-Za-z]:[\\/]|\/(?!\/))[^<>"|?*\u0000-\u001f]*$/;
function checkPath(p, exts) {
  if (typeof p !== 'string' || p.length > 1000 || !PATH.test(p)) throw new Error(`Not a full local path: ${p}`);
  const ext = (/\.[^.\\/]+$/.exec(p) || [''])[0].toLowerCase();
  if (!exts.includes(ext)) throw new Error(`File must end in ${exts.join(', ')}`);
  return p;
}
async function entryAt(p) {
  const fwd = p.replace(/\\/g, '/');
  const urls = fwd.startsWith('/') ? [`file://${fwd}`, `file://${encodeURI(fwd)}`] // macOS
    : [`file:/${fwd}`, `file:///${fwd}`, `file:///${encodeURI(fwd)}`];
  let last;
  for (const url of urls) {
    try {
      return await lfs.getEntryWithUrl(url);
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`Photoshop cannot reach ${p}: ${(last && last.message) || last}`);
}
async function inputFile(p, exts) {
  const e = await entryAt(checkPath(p, exts));
  if (!e.isFile) throw new Error(`Not a file: ${p}`);
  return e;
}
async function outputFile(p, exts) {
  checkPath(p, exts);
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  const folder = await entryAt(i === 2 && p[1] === ':' ? p.slice(0, 3) : i === 0 ? '/' : p.slice(0, i));
  const name = p.slice(i + 1);
  if (!folder.isFolder) throw new Error(`Not a folder: ${p.slice(0, i)}`);
  let exists = true;
  try {
    await folder.getEntry(name);
  } catch {
    exists = false;
  }
  if (exists) throw new Error(`${p} already exists; this bridge never overwrites files`);
  return folder.createFile(name, { overwrite: false });
}
const OPEN_EXTS = ['.psd', '.psb', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.gif', '.bmp', '.webp'];
const PLACE_EXTS = ['.psd', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.gif', '.bmp', '.webp', '.svg'];

// ---------- the only operations the plugin will run
const FILTERS = {
  gaussian_blur: (l, a) => l.applyGaussianBlur(a.radius ?? 2),
  motion_blur: (l, a) => l.applyMotionBlur(a.angle ?? 0, a.distance ?? 10),
  sharpen: (l) => l.applySharpen(),
  sharpen_more: (l) => l.applySharpenMore(),
  unsharp_mask: (l, a) => l.applyUnSharpMask(a.amount ?? 100, a.radius ?? 1, a.threshold ?? 0),
  high_pass: (l, a) => l.applyHighPass(a.radius ?? 10),
};
const PRESET = { _enum: 'presetKindType', _value: 'presetKindCustom' };
const COMPOSITE = { _ref: 'channel', _enum: 'channel', _value: 'composite' };
const ADJUST = {
  brightness_contrast: (a) => ({ _obj: 'brightnessEvent', brightness: a.brightness ?? 0, center: a.contrast ?? 0, useLegacy: false }),
  levels: (a) => ({
    _obj: 'levels',
    presetKind: PRESET,
    adjustment: [{ _obj: 'levelsAdjustment', channel: COMPOSITE, input: [a.input_black ?? 0, a.input_white ?? 255], gamma: a.gamma ?? 1, output: [a.output_black ?? 0, a.output_white ?? 255] }],
  }),
  curves: (a) => ({
    _obj: 'curves',
    presetKind: PRESET,
    adjustment: [{ _obj: 'curvesAdjustment', channel: COMPOSITE, curve: a.points.map(([x, y]) => ({ _obj: 'paint', horizontal: x, vertical: y })) }],
  }),
  hue_saturation: (a) => ({
    _obj: 'hueSaturation',
    presetKind: PRESET,
    colorize: false,
    adjustment: [{ _obj: 'hueSatAdjustmentV2', hue: a.hue ?? 0, saturation: a.saturation ?? 0, lightness: a.lightness ?? 0 }],
  }),
};

const OPS = {
  async status() {
    const d = activeDoc();
    return {
      photoshop: uxp.host.version,
      documents: app.documents.length,
      active: d ? docInfo(d) : null,
      preview: !!imaging && typeof imaging.getPixels === 'function' && typeof imaging.encodeImageData === 'function',
    };
  },

  async list_documents() {
    const out = [];
    for (let i = 0; i < app.documents.length; i++) out.push(docInfo(app.documents[i]));
    return out;
  },

  async get_layers({ document: dref, depth }) {
    const d = docOf(dref);
    let count = 0;
    const walk = (layers, level) => {
      const out = [];
      for (let i = 0; i < layers.length && count < 1000; i++, count++) {
        const info = layerInfo(layers[i]);
        if (layers[i].layers) info.children = level < depth ? walk(layers[i].layers, level + 1) : `${layers[i].layers.length} layers (raise depth to see)`;
        out.push(info);
      }
      return out;
    };
    return { document: d.name, width: d.width, height: d.height, layers: walk(d.layers, 1), truncated: count >= 1000 };
  },

  async list_fonts({ filter, limit }) {
    const f = filter ? filter.toLowerCase() : '';
    const fonts = app.fonts;
    const out = [];
    for (let i = 0; i < fonts.length && out.length < limit; i++) {
      const x = fonts[i];
      if (!f || `${x.name} ${x.postScriptName}`.toLowerCase().includes(f)) out.push({ font: x.postScriptName, name: x.name, family: x.family, style: x.style });
    }
    return { fonts: out, installed: fonts.length };
  },

  async preview({ document: dref, max_size }) {
    need(imaging, 'getPixels', 'Preview images');
    need(imaging, 'encodeImageData', 'Preview images');
    const d = docOf(dref);
    const scale = Math.min(1, max_size / Math.max(d.width, d.height));
    const targetSize = { width: Math.max(1, Math.round(d.width * scale)), height: Math.max(1, Math.round(d.height * scale)) };
    return modal('preview', async () => {
      const px = await imaging.getPixels({ documentID: d.id, targetSize, componentSize: 8, applyAlpha: true, colorSpace: 'RGB' });
      try {
        const data = await imaging.encodeImageData({ imageData: px.imageData, base64: true });
        return { document: d.name, width: px.imageData.width, height: px.imageData.height, mime: 'image/jpeg', data };
      } finally {
        px.imageData.dispose();
      }
    });
  },

  // ----- documents
  async create_document({ name, width, height, resolution, fill, color }) {
    return modal('new document', async () => {
      const opts = { name, width, height, resolution, mode: (K.NewDocumentMode || {}).RGB || 'RGBColorMode' };
      if (color) {
        opts.fill = (K.DocumentFill || {}).COLOR || 'color';
        opts.fillColor = solid(color);
      } else {
        opts.fill = fill === 'transparent' ? (K.DocumentFill || {}).TRANSPARENT || 'transparent' : (K.DocumentFill || {}).WHITE || 'white';
      }
      const d = await app.createDocument(opts);
      if (!d) throw new Error('Photoshop did not create the document');
      return docInfo(d);
    });
  },

  async open_document({ path }) {
    const f = await inputFile(path, OPEN_EXTS);
    return modal('open', async () => docInfo(await app.open(f)));
  },

  async close_document({ document: dref, discard_changes }) {
    const d = docOf(dref);
    const name = d.name;
    if (!d.saved && !discard_changes) throw new Error(`"${name}" has unsaved changes. Save it with save_psd first, or pass discard_changes: true only if the user agreed to lose them.`);
    const id = d.id;
    await modal('close', async () => d.closeWithoutSaving());
    for (let i = 0; i < app.documents.length; i++) if (app.documents[i].id === id) throw new Error(`Photoshop did not close "${name}". ${BLOCKED}`);
    return { closed: name };
  },

  async save_psd({ document: dref, path, as_copy }) {
    const d = docOf(dref);
    const f = await outputFile(path, ['.psd']);
    await modal('save PSD', () => d.saveAs.psd(f, { layers: true, embedColorProfile: true }, !!as_copy));
    return { saved: path, document: d.name, as_copy: !!as_copy };
  },

  async export_image({ document: dref, path, quality }) {
    const d = docOf(dref);
    const f = await outputFile(path, ['.png', '.jpg', '.jpeg']);
    const png = /\.png$/i.test(path);
    await modal('export', () => (png ? d.saveAs.png(f, { compression: 6 }, true) : d.saveAs.jpg(f, { quality, embedColorProfile: true }, true)));
    return { exported: path, document: d.name, width: d.width, height: d.height };
  },

  // ----- layers
  async add_layer({ document: dref, name, kind, above }) {
    const d = docOf(dref);
    return edit(d, 'add layer', async () => {
      const l = kind === 'group' ? await d.createLayerGroup({ name }) : await d.createPixelLayer({ name });
      if (!l) throw new Error('Photoshop did not create the layer');
      if (above !== undefined) l.moveAbove(layerOf(d, above));
      return layerInfo(l);
    });
  },

  async edit_layer({ document: dref, layer, name, visible, opacity, fill_opacity, blend_mode, move_x, move_y }) {
    const d = docOf(dref);
    const l = layerOf(d, layer);
    return edit(d, 'edit layer', async () => {
      if (name !== undefined) l.name = name;
      if (visible !== undefined) l.visible = visible;
      if (opacity !== undefined) l.opacity = opacity;
      if (fill_opacity !== undefined) l.fillOpacity = fill_opacity;
      if (blend_mode !== undefined) l.blendMode = enumValue(K.BlendMode, blend_mode, 'blend mode');
      if (move_x || move_y) await l.translate(move_x || 0, move_y || 0);
      return layerInfo(l);
    }, { check: false });
  },

  async arrange_layer({ document: dref, layer, to, target }) {
    const d = docOf(dref);
    const l = layerOf(d, layer);
    const t = to === 'top' || to === 'bottom' ? null : layerOf(d, target);
    if (to === 'inside' && !t.layers) throw new Error(`"${t.name}" is not a group`);
    return edit(d, 'arrange layer', async () => {
      if (to === 'top') l.bringToFront();
      else if (to === 'bottom') l.sendToBack();
      else if (to === 'above') l.moveAbove(t);
      else if (to === 'below') l.moveBelow(t);
      else l.moveInside(t);
      return layerInfo(l);
    }, { check: false });
  },

  async duplicate_layer({ document: dref, layer, name }) {
    const d = docOf(dref);
    const l = layerOf(d, layer);
    return edit(d, 'duplicate layer', async () => {
      const c = await l.duplicate();
      if (name) c.name = name;
      return layerInfo(c);
    });
  },

  async delete_layer({ document: dref, layer }) {
    const d = docOf(dref);
    const l = layerOf(d, layer);
    const gone = { id: l.id, name: l.name };
    await edit(d, 'delete layer', async () => l.delete());
    return { deleted: gone, undo: 'use the undo tool or Edit > Undo in Photoshop' };
  },

  async transform_layer({ document: dref, layer, scale_x, scale_y, rotate, flip }) {
    const d = docOf(dref);
    const l = layerOf(d, layer);
    return edit(d, 'transform layer', async () => {
      if (scale_x !== undefined || scale_y !== undefined) await l.scale(scale_x ?? scale_y, scale_y ?? scale_x);
      if (rotate) await l.rotate(rotate);
      if (flip) await l.flip(flip);
      return layerInfo(l);
    });
  },

  async add_text({ document: dref, text, x, y, font, size, color, name }) {
    const d = docOf(dref);
    need(d, 'createTextLayer', 'Text layers');
    return edit(d, 'add text', async () => {
      const opts = { contents: text.replace(/\r?\n/g, '\r'), position: { x, y }, fontSize: size };
      if (font) opts.fontName = font;
      if (color) opts.textColor = solid(color);
      const l = await d.createTextLayer(opts);
      if (!l) throw new Error('Photoshop did not create the text layer');
      if (name) l.name = name;
      const info = layerInfo(l);
      if (font && info.font && info.font !== font) info.note = `Font "${font}" was not found, Photoshop used "${info.font}". Check names with list_fonts.`;
      return info;
    });
  },

  async edit_text({ document: dref, layer, text, font, size, color }) {
    const d = docOf(dref);
    const l = layerOf(d, layer);
    if (String(l.kind) !== 'text') throw new Error(`"${l.name}" is not a text layer`);
    return edit(d, 'edit text', async () => {
      const t = l.textItem;
      if (text !== undefined) t.contents = text.replace(/\r?\n/g, '\r');
      const cs = t.characterStyle;
      if (font) cs.font = font;
      if (size) cs.size = size;
      if (color) cs.color = solid(color);
      return layerInfo(l);
    }, { check: false });
  },

  // ----- painting
  async fill({ document: dref, layer, color, opacity }) {
    const d = docOf(dref);
    const l = pixelLayer(layerOf(d, layer));
    const inSelection = !!d.selection.bounds;
    await edit(d, 'fill', async () => {
      await selectLayer(l);
      await play([fillDesc(color, opacity)]);
    });
    return { filled: l.name, area: inSelection ? 'selection' : 'whole layer' };
  },

  // Edit > Fill > Content-Aware: rebuilds the selected area from the pixels around it.
  async content_aware_fill({ document: dref, layer }) {
    const d = docOf(dref);
    const l = pixelLayer(layerOf(d, layer));
    if (!d.selection.bounds) throw new Error('select the area to fill first (select tool)');
    await edit(d, 'content-aware fill', async () => {
      await selectLayer(l);
      await play([{
        _obj: 'fill',
        using: { _enum: 'fillContents', _value: 'contentAware' },
        contentAwareColorAdaptationFill: true,
        opacity: { _unit: 'percentUnit', _value: 100 },
        mode: { _enum: 'blendMode', _value: 'normal' },
      }]);
    });
    return { filled: l.name, area: 'selection' };
  },

  async draw_shape({ document: dref, shape, left, top, right, bottom, color, opacity, name }) {
    const d = docOf(dref);
    return edit(d, `draw ${shape}`, async () => {
      const l = await d.createPixelLayer({ name: name || shape });
      const b = { left, top, right, bottom };
      if (shape === 'ellipse') await d.selection.selectEllipse(b);
      else await d.selection.selectRectangle(b);
      await selectLayer(l);
      await play([fillDesc(color, opacity)]);
      await d.selection.deselect();
      return layerInfo(l);
    });
  },

  // ----- whole image
  async resize_image({ document: dref, width, height, resolution, method }) {
    const d = docOf(dref);
    const rm = method && enumValue(K.ResampleMethod, method, 'method');
    await edit(d, 'resize image', () => d.resizeImage(width, height, resolution, rm));
    return docInfo(d);
  },

  async resize_canvas({ document: dref, width, height, anchor }) {
    const d = docOf(dref);
    await edit(d, 'resize canvas', () => d.resizeCanvas(width, height, anchor));
    return docInfo(d);
  },

  async crop({ document: dref, left, top, right, bottom }) {
    const d = docOf(dref);
    await edit(d, 'crop', () => d.crop({ left, top, right, bottom }));
    return docInfo(d);
  },

  async rotate_canvas({ document: dref, angle }) {
    const d = docOf(dref);
    await edit(d, 'rotate canvas', () => d.rotate(angle));
    return docInfo(d);
  },

  // ----- adjustments and filters (inside the selection if there is one)
  async adjust({ document: dref, layer, kind, ...args }) {
    const d = docOf(dref);
    const l = pixelLayer(layerOf(d, layer));
    await edit(d, kind.replace('_', ' '), async () => {
      await selectLayer(l);
      await play([ADJUST[kind](args)]);
    });
    return { adjusted: l.name, kind, area: d.selection.bounds ? 'selection' : 'whole layer' };
  },

  async apply_filter({ document: dref, layer, filter, ...args }) {
    const d = docOf(dref);
    const l = pixelLayer(layerOf(d, layer));
    await edit(d, filter.replace('_', ' '), () => FILTERS[filter](l, args));
    return { filtered: l.name, filter, area: d.selection.bounds ? 'selection' : 'whole layer' };
  },

  // ----- selection
  async select({ document: dref, mode, left, top, right, bottom, feather }) {
    const d = docOf(dref);
    return edit(d, `select ${mode}`, async () => {
      const s = d.selection;
      if (mode === 'all') await s.selectAll();
      else if (mode === 'none') await s.deselect();
      else if (mode === 'invert') await s.inverse();
      else {
        const replace = (K.SelectionType || {}).REPLACE || 'set';
        if (mode === 'ellipse') await s.selectEllipse({ left, top, right, bottom }, replace, feather || 0);
        else await s.selectRectangle({ left, top, right, bottom }, replace, feather || 0);
      }
      return { selection: box(s.bounds) };
    }, { check: false });
  },

  // ----- place an image file as a new layer
  async place_image({ document: dref, path, name, x, y }) {
    const d = docOf(dref);
    const f = await inputFile(path, PLACE_EXTS);
    return edit(d, 'place image', async () => {
      const tok = await lfs.createSessionToken(f);
      await play([{
        _obj: 'placeEvent',
        null: { _path: tok, _kind: 'local' },
        freeTransformCenterState: { _enum: 'quadCenterState', _value: 'QCSAverage' },
        offset: { _obj: 'offset', horizontal: { _unit: 'pixelsUnit', _value: 0 }, vertical: { _unit: 'pixelsUnit', _value: 0 } },
      }]);
      const l = d.activeLayers[0];
      if (name) l.name = name;
      if (x !== undefined || y !== undefined) {
        const b = l.bounds;
        await l.translate((x ?? b.left) - b.left, (y ?? b.top) - b.top);
      }
      return layerInfo(l);
    });
  },

  // ----- history
  async undo({ document: dref, steps }) {
    const d = docOf(dref);
    return modal('undo', async () => {
      const act = activeDoc();
      if (!act || act.id !== d.id) app.activeDocument = d;
      const states = d.historyStates;
      const cur = d.activeHistoryState;
      let i = -1;
      for (let k = 0; k < states.length; k++) if (states[k].id === cur.id) i = k;
      if (i <= 0) throw new Error('Nothing to undo');
      const t = Math.max(0, i - steps);
      d.activeHistoryState = states[t];
      return { undone: i - t, now_at: states[t].name, note: 'Undone steps stay in the History panel until the next edit replaces them.' };
    });
  },
};

async function run(cmd) {
  if (!Object.prototype.hasOwnProperty.call(OPS, cmd.op)) return { id: cmd.id, ok: false, error: `Unknown operation ${cmd.op}` };
  try {
    const result = await OPS[cmd.op](cmd.args || {});
    logLine(`ok   ${cmd.op}`);
    return { id: cmd.id, ok: true, result };
  } catch (e) {
    const msg = String((e && e.message) || e);
    logLine(`fail ${cmd.op}: ${msg}`);
    return { id: cmd.id, ok: false, error: msg };
  }
}

let lastError = '';
async function loop() {
  console.log(`[layer-relay] polling ${BASE}`);
  const headers = { 'x-bridge-token': token };
  for (;;) {
    try {
      const r = await fetch(`${BASE}/next`, { headers });
      if (r.status === 401) {
        setStatus('Token mismatch: run node setup.mjs again, then restart Photoshop', false);
        await sleep(10000);
        continue;
      }
      if (r.status === 204) {
        if (lastError) console.log('[layer-relay] connected');
        lastError = '';
        setStatus('Connected to the MCP server', true);
        continue;
      }
      if (r.status !== 200) {
        setStatus(`Server answered ${r.status}`, false);
        await sleep(3000);
        continue;
      }
      const cmd = await r.json();
      // Only the real MCP server knows serverToken; anything else squatting the port is ignored.
      if (!serverToken || cmd.server !== serverToken) {
        if (lastError !== 'impostor') console.error('[layer-relay] a reply without the server secret was ignored');
        lastError = 'impostor';
        setStatus('Something else is answering on the relay port; ignoring it', false);
        await sleep(3000);
        continue;
      }
      setStatus('Connected to the MCP server', true);
      const out = await run(cmd);
      await fetch(`${BASE}/result`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(out) });
    } catch (e) {
      // Log each new error once so it shows in Photoshop's UXP log (Logs\UXPLogs_*.log).
      const why = String((e && e.message) || e);
      if (why !== lastError) console.error(`[layer-relay] ${BASE} unreachable: ${why}`);
      lastError = why;
      setStatus('Waiting for the MCP server (it starts when an assistant uses a Photoshop tool)', false);
      await sleep(3000);
    }
  }
}
loop();
