/* AeroFrame geometry editor: static, no server, works on desktop and phones.
 *
 * Model: a "part" = list of primitives (box / cylinder / sphere, centred, mm, CAD Z-up) combined left to right with
 * union / subtract / intersect. Saved in the same JSON shape as src/drone_demo/custom_parts.json.
 * Preview is approximate (no CSG in the browser): subtract / intersect shapes are drawn as translucent ghosts.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';

const $ = (id) => document.getElementById(id);
const STORE = 'aeroframe_editor_v1';
const MATERIALS = ['al6061', 'al5052', 'cfrp_tube', 'cfrp_plate', 'pa12cf', 'tpu', 'nylon_gf', 'steel_a2', 'cots'];
const PROCESSES = ['cnc', 'sheet_metal', 'fdm', 'injection', 'composite_cut', 'stock', 'purchased'];
const DIMS = {
  box: { length_mm: 20, width_mm: 20, height_mm: 5 },
  cylinder: { radius_mm: 5, height_mm: 10 },
  sphere: { radius_mm: 5 },
};
const COL = { union: 0x4da3ff, subtract: 0xff5a52, intersect: 0xffb347 };

// ------------------------------------------------------------------ state --
let parts = [];            // array of part specs (custom_parts.json shape, plus _prims for editing)
let cur = null;            // current part
let sel = null;            // selected primitive
let idSeq = 1;

function newPart(n = parts.length + 1) {
  return {
    key: `my_part_${n}`, name: `My part ${n}`, material_key: 'al6061', process_key: 'cnc', quantity: 1, critical: false,
    mass_override_g: null, summary: '', design_notes: [],
    placement: { group: 'custom', position_mm: [0, 0, 0], rotation_deg: [0, 0, 0], explode_dir: [0, 0, 1], explode_rank: 1 },
    prims: [],
  };
}
const newPrim = (type) => ({ id: idSeq++, type, dims: { ...DIMS[type] }, pos: [0, 0, 0], rot: [0, 0, 0], op: 'union' });

// ---------------------------------------------------------- shape tree I/O --
function primNode(p) {
  return { op: p.type, ...p.dims, transform: { translate_mm: [...p.pos], rotate_deg: [...p.rot] } };
}
function toSpec(part) {
  const { prims, ...rest } = part;
  let shape = null;
  if (prims.length) {
    shape = primNode(prims[0]);
    for (let i = 1; i < prims.length; i++) shape = { op: prims[i].op, children: [shape, primNode(prims[i])] };
  }
  return { ...rest, shape };
}
function fromSpec(spec) {
  const prims = [];
  const chain = [];
  let n = spec.shape;
  while (n && !(n.op in DIMS)) { const [l, r] = n.children || []; if (!r) break; chain.unshift([r, n.op]); n = l; }
  const mk = (node, op) => ({
    id: idSeq++, type: node.op, op,
    dims: Object.fromEntries(Object.keys(DIMS[node.op]).map((k) => [k, node[k] ?? DIMS[node.op][k]])),
    pos: [...(node.transform?.translate_mm ?? [0, 0, 0])], rot: [...(node.transform?.rotate_deg ?? [0, 0, 0])],
  });
  if (n && n.op in DIMS) prims.push(mk(n, 'union'));
  for (const [node, op] of chain) if (node.op in DIMS) prims.push(mk(node, op));
  const { shape, ...rest } = spec;
  const base = newPart();
  return { ...base, ...rest, placement: { ...base.placement, ...(rest.placement || {}) }, prims };
}

// ------------------------------------------------------------------ scene --
const canvas = $('view');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
} catch (e) {
  showBanner('This browser could not start WebGL, so the 3D view cannot be drawn. Try Chrome, Safari, or Firefox with hardware acceleration enabled. (' + e.message + ')');
  throw e;
}
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setClearColor(0x0e1013, 1);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); showBanner('The graphics context was lost. Reload the page — your parts are saved automatically.'); });

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.001, 50);
camera.position.set(0.09, 0.07, 0.11);
scene.add(new THREE.HemisphereLight(0xffffff, 0x303844, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 2.2); sun.position.set(0.5, 1, 0.7); scene.add(sun);
const fill = new THREE.DirectionalLight(0x88aaff, 0.6); fill.position.set(-0.6, 0.3, -0.5); scene.add(fill);

const grid = new THREE.GridHelper(0.6, 60, 0x3a4250, 0x232830); scene.add(grid);
const axes = new THREE.AxesHelper(0.03); scene.add(axes);

// CAD frame (Z-up, mm) -> viewer frame (Y-up, metres): children use metres, group rotated -90deg about X.
const cad = new THREE.Group(); cad.rotation.x = -Math.PI / 2; scene.add(cad);
const partGroup = new THREE.Group(); cad.add(partGroup);   // placement of the whole part
const meshes = new Map();                                    // prim.id -> Object3D

const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true; orbit.target.set(0, 0, 0);
orbit.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

const gizmo = new TransformControls(camera, canvas);
gizmo.setSize(0.9);
gizmo.addEventListener('dragging-changed', (e) => { orbit.enabled = !e.value; });
gizmo.addEventListener('objectChange', () => {
  if (!sel) return;
  const o = meshes.get(sel.id);
  sel.pos = [o.position.x * 1000, o.position.y * 1000, o.position.z * 1000].map(round);
  sel.rot = [o.rotation.x, o.rotation.y, o.rotation.z].map((r) => round(THREE.MathUtils.radToDeg(r)));
  refreshPrimEditor(); save();
});
scene.add(gizmo.getHelper ? gizmo.getHelper() : gizmo);
const round = (v) => Math.round(v * 100) / 100;

function geometryFor(p) {
  const d = p.dims, m = (v) => Math.max(1e-6, v) / 1000;
  if (p.type === 'box') return new THREE.BoxGeometry(m(d.length_mm), m(d.width_mm), m(d.height_mm));
  if (p.type === 'sphere') return new THREE.SphereGeometry(m(d.radius_mm), 40, 24);
  const g = new THREE.CylinderGeometry(m(d.radius_mm), m(d.radius_mm), m(d.height_mm), 48);
  g.rotateX(Math.PI / 2);   // CAD cylinders run along Z
  return g;
}
function buildMesh(p) {
  const g = geometryFor(p);
  const solid = p.op === 'union';
  const mat = new THREE.MeshStandardMaterial({
    color: COL[p.op], metalness: solid ? 0.25 : 0, roughness: 0.5, transparent: !solid, opacity: solid ? 1 : 0.32,
    depthWrite: solid, side: solid ? THREE.FrontSide : THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(g, mat);
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g, 30), new THREE.LineBasicMaterial({ color: solid ? 0x0b2a47 : COL[p.op], transparent: true, opacity: 0.85 }));
  mesh.add(edges);
  mesh.userData.prim = p;
  mesh.position.set(...p.pos.map((v) => v / 1000));
  mesh.rotation.set(...p.rot.map((v) => THREE.MathUtils.degToRad(v)), 'XYZ');
  return mesh;
}
function rebuildScene() {
  gizmo.detach();
  for (const o of meshes.values()) { partGroup.remove(o); o.traverse((c) => { c.geometry?.dispose(); c.material?.dispose(); }); }
  meshes.clear();
  for (const p of cur.prims) { const m = buildMesh(p); meshes.set(p.id, m); partGroup.add(m); }
  applyPlacement(); highlight();
}
function applyPlacement() {
  const pl = cur.placement;
  partGroup.position.set(...pl.position_mm.map((v) => v / 1000));
  partGroup.rotation.set(...pl.rotation_deg.map((v) => THREE.MathUtils.degToRad(v)), 'XYZ');
}
function highlight() {
  for (const [id, o] of meshes) {
    const on = sel && sel.id === id;
    o.material.emissive?.setHex(on ? 0x1a3c5e : 0x000000);
    o.children[0].material.color.setHex(on ? 0xffffff : (o.userData.prim.op === 'union' ? 0x0b2a47 : COL[o.userData.prim.op]));
  }
  const m = sel && meshes.get(sel.id);
  if (m && gizmoMode !== 'off') { gizmo.attach(m); gizmo.setMode(gizmoMode); } else gizmo.detach();
}

function resize() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(canvas); addEventListener('resize', resize); resize();
// The canvas size depends on the (animated) bottom sheet, so keep checking for a few frames after layout changes.
(function loop() { requestAnimationFrame(loop); orbit.update(); renderer.render(scene, camera); })();

function fit() {
  const box = new THREE.Box3().setFromObject(partGroup);
  if (box.isEmpty() || !isFinite(box.min.x)) { orbit.target.set(0, 0, 0); camera.position.set(0.09, 0.07, 0.11); return; }
  const c = box.getCenter(new THREE.Vector3()), r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.01);
  const dir = camera.position.clone().sub(orbit.target).normalize();
  const dist = r / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.15;
  orbit.target.copy(c); camera.position.copy(c).addScaledVector(dir, dist);
  camera.near = dist / 500; camera.far = dist * 200; camera.updateProjectionMatrix();
}

// tap-to-select (ignore drags)
let down = null;
canvas.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY, performance.now()]; });
canvas.addEventListener('pointerup', (e) => {
  if (!down || gizmo.dragging) return;
  const moved = Math.hypot(e.clientX - down[0], e.clientY - down[1]);
  if (moved > 6 || performance.now() - down[2] > 500) return;
  const r = canvas.getBoundingClientRect();
  const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  const ray = new THREE.Raycaster(); ray.setFromCamera(ndc, camera);
  const hit = ray.intersectObjects([...meshes.values()], false)[0];
  select(hit ? hit.object.userData.prim : null);
});

// ------------------------------------------------------------------- UI ----
function showBanner(msg) { const b = $('banner'); b.textContent = msg; b.hidden = false; }
addEventListener('error', (e) => showBanner('Something went wrong: ' + (e.message || e.error)));
addEventListener('unhandledrejection', (e) => showBanner('Something went wrong: ' + (e.reason?.message || e.reason)));

function numField(label, val, on, step = 'any') {
  const l = document.createElement('label'); l.textContent = label;
  const i = document.createElement('input'); i.type = 'number'; i.step = step; i.inputMode = 'decimal'; i.value = val;
  i.addEventListener('input', () => { const v = parseFloat(i.value); if (!isNaN(v)) on(v); });
  l.appendChild(i); return l;
}
let gizmoMode = 'off';
function select(p) { sel = p; renderPrimList(); refreshPrimEditor(); highlight(); if (p) $('tab-shapes').scrollTop = 0; }
function renderPrimList() {
  const ul = $('prim-list'); ul.innerHTML = '';
  cur.prims.forEach((p, i) => {
    const li = document.createElement('li');
    li.textContent = `${i + 1} ${p.type}${i ? ' · ' + p.op : ''}`;
    li.className = (sel === p ? 'sel ' : '') + (p.op === 'subtract' ? 'sub' : p.op === 'intersect' ? 'int' : '');
    li.onclick = () => select(p); ul.appendChild(li);
  });
  $('empty-note').hidden = cur.prims.length > 0;
}
function refreshPrimEditor() {
  const box = $('prim-editor'); box.hidden = !sel;
  if (!sel) return;
  const idx = cur.prims.indexOf(sel);
  $('p-op').value = sel.op; $('p-op').disabled = idx === 0;
  const dims = $('p-dims'); dims.innerHTML = '';
  for (const k of Object.keys(sel.dims)) dims.appendChild(numField(k.replace('_mm', ' (mm)'), sel.dims[k], (v) => { sel.dims[k] = v; updatePrim(true); }));
  const mk = (id, arr, step) => { const c = $(id); c.innerHTML = ''; ['X', 'Y', 'Z'].forEach((a, i) => c.appendChild(numField(a, arr[i], (v) => { arr[i] = v; updatePrim(false); }, step))); };
  mk('p-pos', sel.pos); mk('p-rot', sel.rot);
}
function updatePrim(geometry) {
  const o = meshes.get(sel.id);
  if (geometry) { const wasSel = sel; const m = buildMesh(sel); partGroup.remove(o); o.traverse((c) => { c.geometry?.dispose(); c.material?.dispose(); }); meshes.set(sel.id, m); partGroup.add(m); sel = wasSel; highlight(); }
  else { o.position.set(...sel.pos.map((v) => v / 1000)); o.rotation.set(...sel.rot.map((v) => THREE.MathUtils.degToRad(v)), 'XYZ'); }
  save();
}
function addPrim(type) {
  const p = newPrim(type); cur.prims.push(p);
  if (cur.prims.length > 1) p.op = 'union';
  const m = buildMesh(p); meshes.set(p.id, m); partGroup.add(m);
  select(p); save(); if (cur.prims.length === 1) fit();
  $('sheet').parentElement.classList.remove('collapsed'); showTab('shapes');
}
document.querySelectorAll('[data-add]').forEach((b) => (b.onclick = () => addPrim(b.dataset.add)));
$('p-op').onchange = () => { sel.op = $('p-op').value; rebuildKeepSel(); };
$('p-del').onclick = () => { cur.prims = cur.prims.filter((p) => p !== sel); sel = null; rebuildScene(); renderPrimList(); refreshPrimEditor(); save(); };
$('p-dup').onclick = () => { const c = JSON.parse(JSON.stringify(sel)); c.id = idSeq++; c.pos[0] += 5; cur.prims.push(c); rebuildScene(); select(c); save(); };
function rebuildKeepSel() { const s = sel; rebuildScene(); sel = s; renderPrimList(); highlight(); save(); }
document.querySelectorAll('[data-gizmo]').forEach((b) => (b.onclick = () => {
  gizmoMode = b.dataset.gizmo;
  document.querySelectorAll('[data-gizmo]').forEach((x) => x.classList.toggle('on', x === b)); highlight();
}));
$('fit-btn').onclick = fit;
$('handle').onclick = () => { $('app').classList.toggle('collapsed'); setTimeout(resize, 220); };

function showTab(t) {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  document.querySelectorAll('.tab').forEach((x) => (x.hidden = x.id !== 'tab-' + t));
}
document.querySelectorAll('#tabs button').forEach((b) => (b.onclick = () => { showTab(b.dataset.tab); $('app').classList.remove('collapsed'); }));

// part tab
for (const [id, list] of [['m-material', MATERIALS], ['m-process', PROCESSES]]) for (const v of list) $(id).add(new Option(v, v));
const bindMeta = (id, fn, ev = 'input') => $(id).addEventListener(ev, () => { fn($(id)); save(); });
bindMeta('m-key', (e) => (cur.key = e.value.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_')));
bindMeta('m-name', (e) => (cur.name = e.value));
bindMeta('m-material', (e) => (cur.material_key = e.value), 'change');
bindMeta('m-process', (e) => (cur.process_key = e.value), 'change');
bindMeta('m-qty', (e) => (cur.quantity = Math.max(1, parseInt(e.value) || 1)));
bindMeta('m-critical', (e) => (cur.critical = e.checked), 'change');
bindMeta('m-summary', (e) => (cur.summary = e.value));
bindMeta('m-notes', (e) => (cur.design_notes = e.value.split('\n').map((s) => s.trim()).filter(Boolean)));
function loadMeta() {
  $('m-key').value = cur.key; $('m-name').value = cur.name; $('m-material').value = cur.material_key; $('m-process').value = cur.process_key;
  $('m-qty').value = cur.quantity; $('m-critical').checked = !!cur.critical; $('m-summary').value = cur.summary || '';
  $('m-notes').value = (cur.design_notes || []).join('\n');
  for (const [id, arr] of [['m-pos', cur.placement.position_mm], ['m-rot', cur.placement.rotation_deg]]) {
    const c = $(id); c.innerHTML = '';
    ['X', 'Y', 'Z'].forEach((a, i) => c.appendChild(numField((id === 'm-pos' ? 'Pos ' : 'Rot ') + a, arr[i], (v) => { arr[i] = v; applyPlacement(); save(); })));
  }
}
// drone backdrop
let drone = null;
$('show-drone').onchange = () => { if (drone) drone.visible = $('show-drone').checked; };
function onDrone(g) {
  drone = g.scene;
  drone.traverse((o) => { if (o.isMesh) { o.material = new THREE.MeshStandardMaterial({ color: 0x6b7480, metalness: 0.3, roughness: 0.7, transparent: true, opacity: 0.14, depthWrite: false }); } });
  scene.add(drone); drone.visible = $('show-drone').checked;
}
const noDrone = () => { $('show-drone').parentElement.hidden = true; };   // no drone model reachable -> hide the option
try {
  if (window.EDITOR_DRONE_B64) {
    const bin = atob(window.EDITOR_DRONE_B64); const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    new GLTFLoader().parse(u8.buffer, '', onDrone, noDrone);
  } else new GLTFLoader().load('../web/assets/drone.glb', onDrone, undefined, noDrone);
} catch (e) { noDrone(); }

// ------------------------------------------------------------ persistence --
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(STORE, JSON.stringify({ parts: parts.map(toSpec), current: parts.indexOf(cur) }));
      $('save-status').textContent = 'Saved in this browser ' + new Date().toLocaleTimeString();
    } catch (e) { $('save-status').textContent = 'Could not save in this browser (private mode?). Use Download.'; }
  }, 250);
}
function refreshPartSelect() {
  const s = $('part-select'); s.innerHTML = '';
  parts.forEach((p, i) => s.add(new Option(`${p.name} (${p.key})`, i)));
  s.value = parts.indexOf(cur);
}
function setCurrent(p) {
  cur = p; sel = null; rebuildScene(); renderPrimList(); refreshPrimEditor(); loadMeta(); refreshPartSelect(); fit();
}
$('part-select').onchange = () => setCurrent(parts[+$('part-select').value]);
$('new-part').onclick = () => { const p = newPart(); parts.push(p); setCurrent(p); save(); showTab('shapes'); };
$('del-part').onclick = () => {
  if (!confirm(`Delete part "${cur.name}"?`)) return;
  parts = parts.filter((p) => p !== cur); if (!parts.length) parts.push(newPart());
  setCurrent(parts[0]); save();
};
async function download(name, data, type) {
  const blob = new Blob([data], { type });
  try {   // inside the Claude artifact viewer plain <a download> is blocked; its `downloads` capability is used when present
    const d = window.claude && (await window.claude.use('downloads'));
    if (d) { await d.save({ filename: name, data: blob }); return; }
  } catch (e) { /* fall through to the normal browser download */ }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1500);
}
const allJson = () => JSON.stringify({ schema_version: '1.0', parts: parts.map(toSpec) }, null, 2);
$('copy-json').onclick = async () => {
  try { await navigator.clipboard.writeText(allJson()); $('save-status').textContent = 'Copied all parts as JSON to the clipboard.'; }
  catch (e) { $('paste-box').value = allJson(); $('paste-box').select(); $('save-status').textContent = 'Copy blocked here: the JSON is in the box below — select it and copy manually.'; }
};
function importJson(text) {
  try {
    const d = JSON.parse(text);
    const list = (d.parts || (d.shape ? [d] : [])).filter((s) => s && s.key);
    if (!list.length) throw new Error('no parts found');
    const loaded = list.map(fromSpec);
    for (const p of loaded) { const i = parts.findIndex((q) => q.key === p.key); if (i >= 0) parts[i] = p; else parts.push(p); }
    setCurrent(loaded[0]); save(); showTab('shapes'); $('banner').hidden = true;
  } catch (err) { showBanner('Could not open that JSON: ' + err.message); }
}
$('paste-load').onclick = () => importJson($('paste-box').value);
$('dl-json').onclick = () => download('custom_parts.json', allJson(), 'application/json');
$('open-json').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  importJson(await f.text()); e.target.value = '';
};
function exportScene() { const g = new THREE.Group(); const c = partGroup.clone(true); c.traverse((o) => { if (o.isLineSegments) o.parent.remove(o); }); const w = new THREE.Group(); w.rotation.x = -Math.PI / 2; w.add(c); g.add(w); g.updateMatrixWorld(true); return g; }
$('dl-glb').onclick = () => new GLTFExporter().parse(exportScene(), (buf) => download(cur.key + '.glb', buf, 'model/gltf-binary'), (e) => showBanner('GLB export failed: ' + e), { binary: true });
$('dl-stl').onclick = () => download(cur.key + '.stl', new STLExporter().parse(exportScene(), { binary: true }), 'model/stl');

// ------------------------------------------------------------------- boot --
try {
  const raw = localStorage.getItem(STORE);
  if (raw) { const d = JSON.parse(raw); parts = (d.parts || []).map(fromSpec); cur = parts[d.current] || parts[0]; }
} catch (e) { /* corrupt storage -> start fresh */ }
if (!parts.length) { parts = [newPart()]; cur = parts[0]; }
setCurrent(cur);
if (!cur.prims.length) { /* first run: give something to look at */ addPrimFirstRun(); }
function addPrimFirstRun() {
  const b = newPrim('box'); b.dims = { length_mm: 40, width_mm: 24, height_mm: 8 };
  const h = newPrim('cylinder'); h.op = 'subtract'; h.dims = { radius_mm: 4, height_mm: 20 }; h.pos = [10, 0, 0];
  cur.prims.push(b, h); rebuildScene(); renderPrimList(); select(b); fit(); save();
}
window.__editor = { get parts() { return parts.map(toSpec); }, THREE, scene, camera };   // debugging / tests
