import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import * as WEBIFC from 'web-ifc';

/* 한양빌딩 IFC 뷰어
   - Revit에서 내보낸 IFC 파일을 web-ifc로 읽어 그대로 표시 (형상을 코드로 다시 그리지 않음)
   - 부재 연결: IFC GlobalId(부재 데이터의 ifcGuid) 우선, 없으면 IFC Tag(= Revit Element ID)
     커튼월처럼 형상이 하위 요소(IfcPlate·IfcMember)에 있으면 IfcRelAggregates로 상위 부재를 찾아 연결
   - 좌표: 화면(three.js, Y-up, m) ↔ IFC 모델 좌표(Z-up, m). 저장·표시하는 XYZ는 IFC 모델 좌표(m)
   - 상태 색: def 하자 발생 / sim 유사 하자 점검 대상 / done 보수 완료·후속 점검 / ok 기본(IFC 원래 색)
   - 표시 단위: 부재(색) + 점·선·면 오버레이 (marks)
   - 위치 지정: startPick({ kind: 'element'|'point'|'line'|'area' }) */

const COL = { def: 0xE5534B, sim: 0xF2C200, done: 0x3FAE6A };
const MARK = { open: '#D93A35', done: '#2B9A57', closed: '#7F93AD', sel: '#2F7CF6', draft: '#2F7CF6' };
const toIfc = v => [+(v.x).toFixed(3), +(-v.z).toFixed(3), +(v.y).toFixed(3)];
const toThree = p => new THREE.Vector3(p[0], p[2], -p[1]);

const host = document.getElementById('v3d');
const tip = document.getElementById('v3dTip');
const msg = document.getElementById('v3dMsg');
const say = t => { if (msg) { msg.classList.remove('hide'); msg.innerHTML = `<span class="box">${t}</span>`; } };

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance', preserveDrawingBuffer: false });
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.localClippingEnabled = false;
host.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const cam = new THREE.PerspectiveCamera(34, 1, 0.3, 900);
const ctl = new OrbitControls(cam, renderer.domElement);
ctl.enableDamping = true; ctl.dampingFactor = 0.08; ctl.maxPolarAngle = Math.PI * 0.52; ctl.minDistance = 4; ctl.maxDistance = 220;
const HOME = { pos: new THREE.Vector3(46, 34, 56), tgt: new THREE.Vector3(18, 11, -9) };

const hemi = new THREE.HemisphereLight(0xffffff, 0xcfd6df, 1.15); scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffffff, 1.5); sun.position.set(-30, 60, 40); scene.add(sun);
const fill = new THREE.DirectionalLight(0xffffff, 0.45); fill.position.set(40, 20, -30); scene.add(fill);
/* 부재 단독 보기(입면·평면): 레이어 1에 올린 부재만 정사영 카메라로 그림 */
const SOLO = 1;
[hemi, sun, fill].forEach(l => l.layers.enable(SOLO));
const ocam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 600); ocam.layers.set(SOLO);

const ghostMat = new THREE.MeshStandardMaterial({ color: 0xC9CDD3, roughness: 0.9, transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide });
const stMat = {}; for (const k of Object.keys(COL)) stMat[k] = new THREE.MeshStandardMaterial({ color: COL[k], roughness: 0.4, metalness: 0.05, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
const edgeMat = new THREE.LineBasicMaterial({ color: 0x5C636D, transparent: true, opacity: 0.45 });
const outlineMat = new THREE.LineBasicMaterial({ color: 0xD93A35, transparent: true, opacity: 0.95 });
const xrayMat = new THREE.LineBasicMaterial({ color: 0xD93A35, depthTest: false, transparent: true, opacity: 0.55 });
const matCache = new Map();
function ifcMat(c){
  const k = [c.x, c.y, c.z, c.w].map(v => v.toFixed(3)).join(',');
  if (!matCache.has(k)) matCache.set(k, new THREE.MeshStandardMaterial({ color: new THREE.Color(c.x, c.y, c.z), roughness: 0.75, metalness: 0.05, transparent: c.w < 0.99, opacity: c.w, side: THREE.DoubleSide, depthWrite: c.w >= 0.99 }));
  return matCache.get(k);
}
const ground = new THREE.Mesh(new THREE.PlaneGeometry(220, 180), new THREE.MeshStandardMaterial({ color: 0xF1F1EE, roughness: 1 }));
ground.rotation.x = -Math.PI / 2; ground.position.y = -0.06; scene.add(ground);

const selBox = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x2F7CF6, transparent: true, opacity: 0.18, depthTest: false }));
selBox.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), new THREE.LineBasicMaterial({ color: 0x2F7CF6, depthTest: false })));
selBox.renderOrder = 9; selBox.visible = false; scene.add(selBox);

/* ---------- IFC 모델 ---------- */
const model = { ok: false, file: '', schema: '', elems: new Map(), byGuid: new Map(), byTag: new Map(), storeys: [], bbox: new THREE.Box3(), count: 0, site: null };
// elems: expressID -> { id, guid, tag, name, cls, parent, group(THREE.Group), meshes:[], bb(Box3), storey }
const root = new THREE.Group(); scene.add(root);
const members = new Map();    // eid -> { el, f, ... }
let pickables = [];

function b64ToBytes(b64){ const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
async function loadIfc(){
  try {
    say('IFC 모델을 불러오는 중…');
    const api = new WEBIFC.IfcAPI();
    api.SetWasmPath(window.HJ_WEBIFC_PATH || 'https://cdn.jsdelivr.net/npm/web-ifc@0.0.81/', true);
    await api.Init(undefined, true);
    let bytes;
    if (window.HJ_IFC_DATA) { bytes = b64ToBytes(window.HJ_IFC_DATA); model.file = window.HJ_IFC_NAME || 'hanyang.ifc (내장)'; }
    else { const url = window.HJ_IFC_URL || 'model/hanyang.ifc'; const r = await fetch(url, { cache: 'no-cache' }); if (!r.ok) throw new Error('IFC 파일 없음 (' + url + ')'); bytes = new Uint8Array(await r.arrayBuffer()); model.file = url.split('/').pop(); }
    const mid = api.OpenModel(bytes, { COORDINATE_TO_ORIGIN: false });
    model.schema = api.GetModelSchema(mid) || '';
    // 상위 부재 관계 (커튼월 → 패널·멀리언, 벽 → 분할 부재)
    const parentOf = new Map();
    const rels = api.GetLineIDsWithType(mid, WEBIFC.IFCRELAGGREGATES);
    for (let i = 0; i < rels.size(); i++) { const r = api.GetLine(mid, rels.get(i)); const p = r.RelatingObject && r.RelatingObject.value; (r.RelatedObjects || []).forEach(o => parentOf.set(o.value, p)); }
    // 층
    const sts = api.GetLineIDsWithType(mid, WEBIFC.IFCBUILDINGSTOREY); const raw = [];
    for (let i = 0; i < sts.size(); i++) { const s = api.GetLine(mid, sts.get(i)); raw.push({ id: s.expressID, name: s.Name ? s.Name.value : '', elev: s.Elevation ? +s.Elevation.value : 0 }); }
    const scale = raw.some(s => Math.abs(s.elev) > 300) ? 0.001 : 1;      // mm 단위 파일
    model.storeys = raw.map(s => ({ ...s, elev: s.elev * scale })).sort((a, b) => a.elev - b.elev);
    // 대지 위치 (IfcSite 위도·경도·표고) + 진북 방향 (표현 컨텍스트 TrueNorth) → 사이트가 모델 좌표를 지구 좌표로 바꿀 때 기준점
    try {
      const num = v => v == null ? null : typeof v === 'object' ? +(v.value ?? v._representationValue) : +v;
      const ang = a => { if (a && !Array.isArray(a) && Array.isArray(a.value)) a = a.value; if (!a || !a.length) return null; const n = a.map(num); const sg = n.some(x => x < 0) ? -1 : 1; const [d, m = 0, sec = 0, mic = 0] = n.map(Math.abs); return sg * (d + m / 60 + (sec + mic / 1e6) / 3600); };
      const sites = api.GetLineIDsWithType(mid, WEBIFC.IFCSITE);
      if (sites.size()) {
        const st = api.GetLine(mid, sites.get(0));
        const lat = ang(st.RefLatitude), lon = ang(st.RefLongitude);
        let north = 0, shared = null;
        const ctx = api.GetLineIDsWithType(mid, WEBIFC.IFCGEOMETRICREPRESENTATIONCONTEXT);
        for (let i = 0; i < ctx.size(); i++) {
          const c = api.GetLine(mid, ctx.get(i));
          const tn = c.TrueNorth && c.TrueNorth.value ? api.GetLine(mid, c.TrueNorth.value) : null; const r = tn && tn.DirectionRatios ? tn.DirectionRatios.map(num) : null;
          // 레빗 공유좌표: 표현 컨텍스트 원점(WorldCoordinateSystem)에 공유좌표 E·N·표고가 들어옴 (내부 좌표 기준 내보내기)
          try { const w = c.WorldCoordinateSystem && c.WorldCoordinateSystem.value ? api.GetLine(mid, c.WorldCoordinateSystem.value) : null; const lc = w && w.Location ? api.GetLine(mid, w.Location.value) : null; const q = lc && lc.Coordinates ? lc.Coordinates.map(num) : null; if (q && (Math.abs(q[0]) > 1 || Math.abs(q[1]) > 1)) shared = { e: q[0] * scale, n: q[1] * scale, h: (q[2] || 0) * scale }; } catch {}
          if (r && r.length >= 2) { north = Math.atan2(r[0], r[1]) * 180 / Math.PI; break; }
        }
        if (lat != null && lon != null) model.site = { lat, lon, elev: (num(st.RefElevation) || 0) * scale, north: Math.round(north * 1e6) / 1e6, shared, name: st.Name ? st.Name.value : '' };
      }
    } catch (e) { console.warn('IFC 대지 위치를 읽지 못했습니다', e); }
    const storeyOf = new Map();
    const cont = api.GetLineIDsWithType(mid, WEBIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE);
    for (let i = 0; i < cont.size(); i++) { const r = api.GetLine(mid, cont.get(i)); const s = r.RelatingStructure && r.RelatingStructure.value; (r.RelatedElements || []).forEach(o => storeyOf.set(o.value, s)); }
    const info = id => {
      if (model.elems.has(id)) return model.elems.get(id);
      let l = null; try { l = api.GetLine(mid, id); } catch {}
      const e = { id, guid: l && l.GlobalId ? l.GlobalId.value : '', tag: l && l.Tag ? String(l.Tag.value) : '', name: l && l.Name ? l.Name.value : '', cls: l ? api.GetNameFromTypeCode(l.type) : '', parent: parentOf.get(id) || null, group: null, meshes: [], storey: storeyOf.get(id) || null };
      model.elems.set(id, e); if (e.guid) model.byGuid.set(e.guid, id); if (e.tag) model.byTag.set(e.tag, id);
      return e;
    };
    api.StreamAllMeshes(mid, fm => {
      const e = info(fm.expressID);
      if (/PROXY/i.test(e.cls) && /HJ-\d{4}-\d{3}/.test(e.name)) return;   // 레빗 안의 예전 하자 표시 객체는 사이트가 직접 그리므로 숨김
      const g = new THREE.Group(); g.userData.ifc = fm.expressID; e.group = g;
      for (let i = 0; i < fm.geometries.size(); i++) {
        const pg = fm.geometries.get(i);
        const geo = api.GetGeometry(mid, pg.geometryExpressID);
        const v = api.GetVertexArray(geo.GetVertexData(), geo.GetVertexDataSize());
        const ix = api.GetIndexArray(geo.GetIndexData(), geo.GetIndexDataSize());
        const pos = new Float32Array(v.length / 2), nor = new Float32Array(v.length / 2);
        for (let k = 0, j = 0; k < v.length; k += 6, j += 3) { pos[j] = v[k]; pos[j + 1] = v[k + 1]; pos[j + 2] = v[k + 2]; nor[j] = v[k + 3]; nor[j + 1] = v[k + 4]; nor[j + 2] = v[k + 5]; }
        const bg = new THREE.BufferGeometry(); bg.setAttribute('position', new THREE.BufferAttribute(pos, 3)); bg.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); bg.setIndex(new THREE.BufferAttribute(new Uint32Array(ix), 1));
        bg.applyMatrix4(new THREE.Matrix4().fromArray(pg.flatTransformation));
        const base = ifcMat(pg.color);
        const m = new THREE.Mesh(bg, base); m.userData.base = base; m.userData.ifc = fm.expressID;
        const ed = new THREE.LineSegments(new THREE.EdgesGeometry(bg, 35), edgeMat); ed.userData.edge = 1; m.add(ed);
        g.add(m); e.meshes.push(m);
        geo.delete && geo.delete();
      }
      root.add(g);
    });
    // 상위 부재를 거슬러 올라가 층 정보 채우기
    for (const e of model.elems.values()) { let p = e; while (!p.storey && p.parent) { p = info(p.parent); } if (p.storey) e.storey = p.storey; }
    model.bbox.setFromObject(root); model.count = [...model.elems.values()].filter(e => e.meshes.length).length;
    api.CloseModel(mid);
    const c = model.bbox.getCenter(new THREE.Vector3()), sz = model.bbox.getSize(new THREE.Vector3());
    HOME.tgt.set(c.x, sz.y * 0.42, c.z); HOME.pos.set(c.x + sz.x * 0.78, sz.y * 1.3, c.z + Math.max(sz.x, sz.z) * 1.55);
    ground.position.set(c.x, model.bbox.min.y - 0.06, c.z);
    model.ok = true; home(); needs = true;
    if (msg) msg.classList.add('hide');
    window.dispatchEvent(new Event('hj3d-ready'));
  } catch (err) {
    console.error('[IFC]', err);
    model.err = String(err && err.message || err);
    say('IFC 모델을 불러오지 못했습니다. ' + (/IFC 파일 없음/.test(model.err) ? 'model/hanyang.ifc 파일이 있는지 확인해 주세요.' : '네트워크를 확인한 뒤 새로고침해 주세요.'));
    window.dispatchEvent(new Event('hj3d-ready'));
  }
}
/* 부재(eid) ↔ IFC 요소 연결 */
function elemFor(m){
  if (m.ifcGuid && model.byGuid.has(m.ifcGuid)) return model.elems.get(model.byGuid.get(m.ifcGuid));
  if (model.byTag.has(String(m.eid))) return model.elems.get(model.byTag.get(String(m.eid)));
  return null;
}
function descendants(e){
  const out = [e]; for (const x of model.elems.values()) { let p = x.parent, guard = 0; while (p && guard++ < 6) { if (p === e.id) { out.push(x); break; } const pe = model.elems.get(p); p = pe ? pe.parent : null; } }
  return out;
}
function storeyIndex(e){ const k = model.storeys.findIndex(s => s.id === e.storey); return k; }
function floorFromY(y){ let k = 0; model.storeys.forEach((s, i) => { if (y >= s.elev - 0.05) k = i; }); return k; }

/* ---------- 상태 반영 ---------- */
const cur = { floor: 'all', sel: null, iso: null, marks: [], markSel: null };
let lastMembers = null;
function linkMembers(ms){
  for (const [eid, o] of members) if (!ms.has(eid)) { o.meshes.forEach(mm => { mm.userData.eid = null; }); members.delete(eid); }
  for (const m of ms.values()) {
    const eid = String(m.eid); const e = elemFor(m); if (!e) { members.delete(eid); continue; }
    const old = members.get(eid); if (old && old.el === e) continue;
    const meshes = descendants(e).flatMap(x => x.meshes);
    meshes.forEach(mm => { mm.userData.eid = eid; mm.userData.mark = m.mark; });
    const bb = new THREE.Box3(); meshes.forEach(mm => bb.expandByObject(mm));
    const outl = [], xr = [];
    meshes.forEach(mm => { const eg = new THREE.EdgesGeometry(mm.geometry, 30); const a = new THREE.LineSegments(eg, outlineMat); a.renderOrder = 7; a.visible = false; a.userData.hj = 1; mm.add(a); outl.push(a); const b = new THREE.LineSegments(eg, xrayMat); b.renderOrder = 8; b.visible = false; b.userData.hj = 1; mm.add(b); xr.push(b); });
    const si = storeyIndex(e); members.set(eid, { el: e, meshes, bb, f: bb.max.y - bb.min.y > 6 ? null : (si >= 0 ? si : floorFromY(bb.min.y + 0.1)), outl, xr, pin: null, pinN: 0, mark: m.mark });
  }
  pickables = []; for (const e of model.elems.values()) e.meshes.forEach(mm => pickables.push(mm));
}
function outward(bb){
  const c = bb.getCenter(new THREE.Vector3()), mc = model.bbox.getCenter(new THREE.Vector3());
  const d = new THREE.Vector3(c.x - mc.x, 0, c.z - mc.z); const sx = model.bbox.max.x - model.bbox.min.x, sz = model.bbox.max.z - model.bbox.min.z;
  if (Math.abs(d.x) / sx > Math.abs(d.z) / sz) return new THREE.Vector3(Math.sign(d.x) || 1, 0, 0);
  return new THREE.Vector3(0, 0, Math.sign(d.z) || 1);
}
/* info: Map eid -> { st, n }, sel: eid|null, iso: 상태키|null, marks: [{ id, kind, pts:[[x,y,z]](IFC m), tone:'open'|'done'|'closed', n, eid }] */
function update({ members: ms, info, sel, iso, marks, markSel }){
  lastMembers = ms; if (zoomEid && String(sel) !== zoomEid) zoomEid = null;
  if (solo && String(sel) !== solo.eid) soloOff();
  if (!model.ok) { cur.sel = sel; cur.iso = iso; cur.marks = marks || []; cur.markSel = markSel || null; return; }
  linkMembers(ms);
  const focusMode = !!(sel || iso || markSel);
  for (const e of model.elems.values()) for (const mm of e.meshes) {
    if (mm.userData.eid) continue;
    mm.material = focusMode ? ghostMat : mm.userData.base;
    mm.children.forEach(c => { if (c.userData.edge) c.visible = !focusMode; });
  }
  for (const [eid, o] of members) {
    const it = info.get(eid) || { st: 'ok', n: 0 };
    const emph = !!(!focusMode || eid === String(sel) || (iso && it.st === iso));
    o.meshes.forEach(mm => { mm.material = !emph ? ghostMat : stMat[it.st] || mm.userData.base; mm.children.forEach(c => { if (c.userData.edge) c.visible = emph; }); });
    o.outl.forEach(l => { l.visible = it.st === 'def' && emph; });
    o.xr.forEach(l => { l.visible = it.st === 'def' && eid === String(sel); });
    const n = it.st === 'def' ? it.n : 0;
    if (o.pinN !== n) {
      if (o.pin) { scene.remove(o.pin); o.pin = null; }
      if (n > 0) { const p = pinSprite(n); const c = o.bb.getCenter(new THREE.Vector3()); const out = outward(o.bb); const tall = o.bb.max.y - o.bb.min.y > 6; p.position.copy(c).add(out.multiplyScalar(0.9)); if (tall) p.position.y = o.bb.min.y + 3; if (o.bb.max.y - o.bb.min.y < 1.6) p.position.y = o.bb.max.y + 0.9; scene.add(p); o.pin = p; }
      o.pinN = n;
    }
    if (o.pin) o.pin.visible = emph && clipVisible(o.pin.position.y) && zoomEid !== eid;
  }
  const so = sel != null && members.get(String(sel));
  if (so) { so.bb.getCenter(selBox.position); const sz = so.bb.getSize(new THREE.Vector3()); selBox.scale.set(sz.x + 0.4, sz.y + 0.4, sz.z + 0.4); selBox.visible = true; }
  else selBox.visible = false;
  cur.sel = sel; cur.iso = iso; cur.marks = marks || []; cur.markSel = markSel || null;
  drawMarks(); needs = true;
}

/* ---------- 점·선·면 오버레이 ---------- */
const markGroup = new THREE.Group(); scene.add(markGroup);
const draftGroup = new THREE.Group(); scene.add(draftGroup);
function clear(g){ while (g.children.length) { const c = g.children.pop(); c.traverse(x => { if (x.geometry) x.geometry.dispose(); if (x.material && x.material.map) {} }); } }
function nrm(p){ return p.n ? toThree(p.n).normalize() : null; }
function liftPts(pts, n, d){ return pts.map(p => { const v = toThree(p); if (n) v.addScaledVector(n, d); return v; }); }
function tube(points, color, r, opacity = 1, onTop = false){
  const g = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial({ color, transparent: opacity < 1 || onTop, opacity, depthTest: !onTop });
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1], len = a.distanceTo(b); if (len < 1e-4) continue;
    const cyl = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 10), mat); cyl.position.copy(a).add(b).multiplyScalar(0.5);
    cyl.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize()); cyl.renderOrder = onTop ? 11 : 6; g.add(cyl);
  }
  points.forEach(p => { const s = new THREE.Mesh(new THREE.SphereGeometry(r * 1.05, 10, 8), mat); s.position.copy(p); s.renderOrder = onTop ? 11 : 6; g.add(s); });
  return g;
}
function polygon(points, n, color, opacity){
  if (points.length < 3) return null;
  const nn = n || new THREE.Vector3().crossVectors(points[1].clone().sub(points[0]), points[2].clone().sub(points[0])).normalize();
  const u = Math.abs(nn.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0).cross(nn).normalize(), w = new THREE.Vector3().crossVectors(nn, u);
  const o = points[0]; const p2 = points.map(p => new THREE.Vector2(p.clone().sub(o).dot(u), p.clone().sub(o).dot(w)));
  const tri = THREE.ShapeUtils.triangulateShape(p2, []);
  const pos = []; points.forEach(p => pos.push(p.x, p.y, p.z));
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(tri.flat());
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false })); m.renderOrder = 5;
  return m;
}
function drawMarks(){
  clear(markGroup);
  for (const mk of cur.marks) {
    if (!mk.pts || !mk.pts.length || mk.kind === 'element') continue;
    const n = mk.n ? toThree(mk.n).normalize() : null;
    const isSel = cur.markSel && mk.id === cur.markSel;
    const col = isSel ? MARK.sel : MARK[mk.tone] || MARK.open;
    const dim = cur.markSel && !isSel ? 0.35 : 1;
    const pts = liftPts(mk.pts, n, 0.06);
    if (!(solo && String(mk.eid) === solo.eid) && !pts.every(p => clipVisible(p.y))) continue;
    if (mk.kind === 'point') {
      const g = new THREE.Group(); const s = new THREE.Mesh(new THREE.SphereGeometry(isSel ? 0.26 : 0.2, 18, 14), new THREE.MeshBasicMaterial({ color: col, transparent: dim < 1, opacity: dim })); s.position.copy(pts[0]); g.add(s);
      if (n) { const ring = new THREE.Mesh(new THREE.RingGeometry(0.34, 0.44, 32), new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide, transparent: true, opacity: 0.8 * dim })); ring.position.copy(pts[0]); ring.lookAt(pts[0].clone().add(n)); g.add(ring); }
      g.userData.markId = mk.id; markGroup.add(g);
    } else if (mk.kind === 'line') {
      const g = tube(pts, col, isSel ? 0.07 : 0.05, dim); g.userData.markId = mk.id; markGroup.add(g);
    } else if (mk.kind === 'area') {
      const g = new THREE.Group(); const poly = polygon(pts, n, col, 0.38 * dim); if (poly) g.add(poly);
      g.add(tube([...pts, pts[0]], col, isSel ? 0.05 : 0.035, dim)); g.userData.markId = mk.id; markGroup.add(g);
    }
    if (solo && String(mk.eid) === solo.eid) { const last = markGroup.children[markGroup.children.length - 1]; if (last) last.traverse(x => x.layers.enable(SOLO)); }
    if (mk.label) { const sp = labelSprite(mk.label, col); const c = pts.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / pts.length); sp.position.copy(c).add(n ? n.clone().multiplyScalar(0.7) : new THREE.Vector3(0, 0.7, 0)); sp.material.opacity = dim; markGroup.add(sp); }
  }
}
const pinTex = new Map();
function pinSprite(n){
  if (!pinTex.has(n)) {
    const c = document.createElement('canvas'); c.width = c.height = 128; const g = c.getContext('2d');
    g.beginPath(); g.arc(64, 64, 54, 0, 7); g.fillStyle = '#fff'; g.fill(); g.lineWidth = 12; g.strokeStyle = '#A82A26'; g.stroke();
    g.fillStyle = '#A82A26'; g.font = 'bold 64px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(String(n), 64, 68);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; pinTex.set(n, t);
  }
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: pinTex.get(n), depthTest: false, transparent: true })); s.scale.set(1.7, 1.7, 1); s.renderOrder = 10; return s;
}
function labelSprite(text, color){
  const c = document.createElement('canvas'); const g = c.getContext('2d'); g.font = 'bold 40px sans-serif'; const w = Math.ceil(g.measureText(text).width) + 36; c.width = w; c.height = 64;
  const g2 = c.getContext('2d'); g2.fillStyle = 'rgba(255,255,255,.94)'; g2.strokeStyle = color; g2.lineWidth = 5; g2.beginPath(); g2.roundRect(3, 3, w - 6, 58, 14); g2.fill(); g2.stroke();
  g2.fillStyle = color; g2.font = 'bold 40px sans-serif'; g2.textBaseline = 'middle'; g2.fillText(text, 18, 34);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, depthTest: false, transparent: true })); s.scale.set(w / 64 * 0.62, 0.62, 1); s.renderOrder = 12; return s;
}

/* ---------- 층 보기 (높이 구간으로 잘라 보기) ---------- */
const clipLo = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), clipHi = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
let band = null;
function clipVisible(y){ return !band || (y >= band[0] - 0.01 && y <= band[1] + 0.01); }
function setFloor(v){
  if (solo) soloOff();
  cur.floor = String(v);
  if (cur.floor === 'all' || !model.storeys.length) { band = null; renderer.clippingPlanes = []; fly(HOME.tgt, HOME.pos); }
  else {
    const i = Math.min(+cur.floor, model.storeys.length - 1), s = model.storeys;
    const lo = s[i].elev - 0.35, hi = i + 1 < s.length ? s[i + 1].elev - 0.02 : model.bbox.max.y + 1;
    band = [lo, hi]; clipLo.constant = -lo; clipHi.constant = hi; renderer.clippingPlanes = [clipLo, clipHi];
    const c = model.bbox.getCenter(new THREE.Vector3()), y = (lo + Math.min(hi, model.bbox.max.y)) / 2;
    fly(new THREE.Vector3(c.x, y, c.z), new THREE.Vector3(c.x + 16, y + 30, c.z + 44));
  }
  ground.visible = !band || band[0] < 0.5;
  if (lastMembers) for (const o of members.values()) if (o.pin) o.pin.visible = clipVisible(o.pin.position.y);
  drawMarks(); needs = true;
}
/* 카메라 이동 */
let tw = null;
function fly(tgt, pos, ms = 550){ tw = { t0: performance.now(), ms, a: { t: ctl.target.clone(), p: cam.position.clone() }, b: { t: tgt.clone(), p: pos.clone() } }; needs = true; }
function home(){ cam.position.copy(HOME.pos); ctl.target.copy(HOME.tgt); ctl.update(); needs = true; }
function focusTarget(o){
  const c = o.bb.getCenter(new THREE.Vector3()), size = o.bb.getSize(new THREE.Vector3());
  if (size.y > 6) c.y = Math.min(c.y, model.bbox.min.y + 9);
  return c;
}
function focus(eid, opt = {}){
  const o = members.get(String(eid)); if (!o) return false;
  const c = focusTarget(o); const size = o.bb.getSize(new THREE.Vector3()); const sz = size.length();
  const out = outward(o.bb); const top = size.y < 1.6;
  const dir = top ? out.clone().multiplyScalar(0.35).add(new THREE.Vector3(0, 0.9, 0)) : out.clone().add(new THREE.Vector3(0.3 * Math.abs(out.z), 0.25, 0.3 * Math.abs(out.x)));
  // opt.close = 선택한 부재를 한 번 더 눌러 크게 보기 → 부재가 화면을 채우도록 가깝게
  const dist = opt.close ? (top ? Math.max(8, Math.min(sz, 30) * 0.95) : Math.max(5.5, Math.min(sz, 30) * 1.05)) : (top ? Math.max(22, sz * 1.8) : Math.max(14, Math.min(sz, 30) * 1.9));
  fly(c, c.clone().add(dir.normalize().multiplyScalar(Math.max(ctl.minDistance + 1, dist))), opt.ms || 650);
  zoomEid = opt.close ? String(eid) : null;
  if (o.pin) o.pin.visible = !opt.close && clipVisible(o.pin.position.y);   // 크게 볼 때는 번호 핀이 부재를 가리지 않게
  return true;
}
/* 위치 표시 말풍선: 부재 위에 붙어 화면을 돌려도 따라감 */
const loc = document.createElement('div'); loc.className = 'v3loc'; loc.style.display = 'none'; host.appendChild(loc);
const lead = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); lead.setAttribute('class', 'v3lead'); host.appendChild(lead);
let locAt = null, locEid = null, zoomEid = null;
/* 위치 정보 카드: 부재 위에 띄우지 않고 화면 모서리에 두고, 부재 윗변의 작은 점과 가는 선으로만 연결 (하자 부위를 가리지 않게) */
function locate(eid, html){
  const o = eid != null && members.get(String(eid));
  if (!o || !html) { locAt = null; locEid = null; loc.style.display = 'none'; lead.innerHTML = ''; return false; }
  locEid = String(eid); loc.innerHTML = html; loc.style.display = 'block'; anchorFor(o); placeLoc(); needs = true; return true;
}
function anchorFor(o){
  if (solo && solo.o === o) { locAt = solo.c.clone().add(solo.up.clone().multiplyScalar(solo.fh / 2)); return; }
  const c = focusTarget(o), size = o.bb.getSize(new THREE.Vector3()), top = size.y < 1.6;
  locAt = top ? c.clone().setY(o.bb.max.y + 0.05) : c.clone().add(outward(o.bb).multiplyScalar(0.2)).setY(Math.min(o.bb.max.y, c.y + 1.6));
}
const _lv = new THREE.Vector3();
const prj = v => { _lv.copy(v).project(solo ? ocam : cam); return [(_lv.x + 1) / 2 * host.clientWidth, (1 - _lv.y) / 2 * host.clientHeight, _lv.z]; };
function placeLoc(){
  let svg = '';
  const w = host.clientWidth, h = host.clientHeight;
  if (solo) svg += soloDims(w, h);
  if (!locAt) { lead.innerHTML = svg; return; }
  const o = members.get(locEid);
  const vis = o && (solo ? solo.o === o : (o.meshes.some(m => visibleDeep(m)) && clipVisible(locAt.y)));
  const [ax, ay, az] = prj(locAt);
  const cw = loc.offsetWidth, ch = loc.offsetHeight;
  // 카드 자리: 오른쪽 위 → (가리면) 왼쪽 위(배지 아래) → 오른쪽 아래(범례 위)
  const bb = solo ? soloBar.offsetTop + soloBar.offsetHeight + 8 : 0;   // 단독 보기 도구줄 아래
  const cands = solo ? [[w - cw - 10, bb], [w - cw - 10, h - ch - 58]] : [[w - cw - 10, 10], [10, 46], [w - cw - 10, h - ch - 58]];
  const hit = (x, y) => ax > x - 18 && ax < x + cw + 18 && ay > y - 18 && ay < y + ch + 18;
  const [lx, ly] = cands.find(([x, y]) => !hit(x, y)) || cands[0];
  loc.style.visibility = 'visible'; loc.style.left = lx + 'px'; loc.style.top = ly + 'px';
  if (vis && az <= 1 && ax > -20 && ax < w + 20 && ay > -20 && ay < h + 20) {
    const ex = Math.max(lx, Math.min(lx + cw, ax)), ey = Math.max(ly, Math.min(ly + ch, ay));   // 카드 테두리에서 가장 가까운 점
    svg += `<line x1="${ex}" y1="${ey}" x2="${ax}" y2="${ay}" stroke="#14181E" stroke-width="1.2" stroke-dasharray="4 3" opacity=".75"/><circle cx="${ax}" cy="${ay}" r="4.5" fill="#2F7CF6" stroke="#fff" stroke-width="2"/>`;
  }
  lead.innerHTML = svg;
}
/* ---------- 부재 단독 보기 (입면 · 평면) ---------- */
let solo = null;   // { eid, o, mode, c, n, up, right, fwd, fw, fh, center, s, clip }
const soloBar = document.createElement('div'); soloBar.className = 'v3solo'; soloBar.style.display = 'none'; host.appendChild(soloBar);
const DIR16 = ['북', '북북동', '북동', '동북동', '동', '동남동', '남동', '남남동', '남', '남남서', '남서', '서남서', '서', '서북서', '북서', '북북서'];
const trueNorth = () => { const t = window.HJ3D_north ? +window.HJ3D_north() : NaN; return isFinite(t) ? t : (model.site && isFinite(+model.site.north) ? +model.site.north : 0); };
function setSoloLayer(o, on){ o.meshes.forEach(m => m.traverse(x => on ? x.layers.enable(SOLO) : x.layers.disable(SOLO))); }
function soloOn(eid, mode){
  const o = members.get(String(eid)); if (!o || !model.ok) return false;
  if (pick) pickCancel();
  if (solo && solo.o !== o) soloOff(true);
  const size = o.bb.getSize(new THREE.Vector3()), c = o.bb.getCenter(new THREE.Vector3()), mc = model.bbox.getCenter(new THREE.Vector3());
  if (!mode) mode = size.y < 1.6 && Math.min(size.x, size.z) > 2 ? 'plan' : 'elev';
  if (!solo) { solo = { eid: String(eid), o, clip: renderer.clippingPlanes }; setSoloLayer(o, true); renderer.clippingPlanes = []; ctl.enabled = false; tw = null; tip.style.display = 'none'; }
  let n, up, fwd;
  if (mode === 'plan') { fwd = new THREE.Vector3(0, -1, 0); up = new THREE.Vector3(0, 0, -1); n = new THREE.Vector3(0, 1, 0); }
  else {
    // 얇은 방향 = 입면의 법선, 건물 바깥쪽을 향하게
    n = size.x < size.z ? new THREE.Vector3(Math.sign(c.x - mc.x) || 1, 0, 0) : new THREE.Vector3(0, 0, Math.sign(c.z - mc.z) || 1);
    fwd = n.clone().negate(); up = new THREE.Vector3(0, 1, 0);
  }
  const right = new THREE.Vector3().crossVectors(fwd, up).normalize();
  Object.assign(solo, { mode, c, n, up, right, fwd, fw: Math.abs(size.dot(right)), fh: Math.abs(size.dot(up)), zoom: 1 });
  drawMarks();
  window.HJ3D_soloChanged && window.HJ3D_soloChanged(solo.eid, mode);
  renderSoloBar(); frameSolo(); return true;
}
function soloOff(quiet){
  if (!solo) return;
  const eid = solo.eid; setSoloLayer(solo.o, false); renderer.clippingPlanes = solo.clip; solo = null;
  ctl.enabled = true; soloBar.style.display = 'none'; drawMarks();
  if (locEid) { const o = members.get(locEid); if (o) anchorFor(o); }
  if (!quiet && window.HJ3D_soloChanged) window.HJ3D_soloChanged(eid, null);
  needs = true;
}
function frameSolo(){
  if (!solo) return;
  const w = host.clientWidth, h = host.clientHeight; if (!w || !h) return;
  const cw = loc.style.display !== 'none' ? loc.offsetWidth : 0;
  // 치수선·카드·범례 자리를 비워 두고, 카드 옆(왼쪽)과 카드 아래 중 부재를 더 크게 그릴 수 있는 쪽에 배치
  const T = soloBar.offsetTop + soloBar.offsetHeight + 30, L = 64, B = 96, ch = cw ? loc.offsetHeight : 0;
  const regs = [[L, T, w - L - (cw ? cw + 24 : 64), h - T - B]];
  if (cw) regs.push([L, T + ch + 12, w - L - 64, h - T - ch - 12 - B]);
  let best = null;
  for (const [x, y, aw, ah] of regs) { if (aw < 80 || ah < 60) continue; const sc = Math.max(solo.fw / aw, solo.fh / ah, 0.001) / 0.9; if (!best || sc < best[0]) best = [sc, x + aw / 2, y + ah / 2]; }
  if (!best) best = [Math.max(solo.fw / (w - 2 * L), solo.fh / (h - T - B), 0.001) / 0.9, w / 2, T + (h - T - B) / 2];
  const [s, xm, ym] = best;
  solo.s = s; solo.zoom = 1;
  solo.center = solo.c.clone().add(solo.right.clone().multiplyScalar((w / 2 - xm) * s)).add(solo.up.clone().multiplyScalar(-(h / 2 - ym) * s));
  applySolo(); anchorFor(solo.o);
}
function applySolo(){
  const w = host.clientWidth, h = host.clientHeight, k = solo.s / solo.zoom;
  ocam.left = -w / 2 * k; ocam.right = w / 2 * k; ocam.top = h / 2 * k; ocam.bottom = -h / 2 * k;
  ocam.up.copy(solo.up); ocam.position.copy(solo.center).addScaledVector(solo.fwd, -200); ocam.lookAt(solo.center);
  ocam.updateProjectionMatrix(); ocam.updateMatrixWorld(); needs = true;
}
function soloDims(w, h){
  const { c, right, up, fw, fh } = solo;
  const P = (a, b) => prj(c.clone().addScaledVector(right, a * fw / 2).addScaledVector(up, b * fh / 2));
  const [x0, y0] = P(-1, -1), [x1] = P(1, -1), [, y1] = P(-1, 1);
  const by = y0 + 24, lx = x0 - 24, t = 6;
  const plan = solo.mode === 'plan';
  const lab = (x, y, txt, rot) => `<text x="${x}" y="${y}" ${rot ? `transform="rotate(-90 ${x} ${y})"` : ''} text-anchor="middle" font-size="12" font-weight="600" fill="#14181E" paint-order="stroke" stroke="#F4F6F9" stroke-width="4">${txt}</text>`;
  let g = `<g stroke="#4A5563" stroke-width="1.1" fill="none">
    <line x1="${x0}" y1="${by}" x2="${x1}" y2="${by}"/><line x1="${x0}" y1="${by - t}" x2="${x0}" y2="${by + t}"/><line x1="${x1}" y1="${by - t}" x2="${x1}" y2="${by + t}"/>
    <line x1="${x0}" y1="${y0 + 4}" x2="${x0}" y2="${by + t}" stroke-dasharray="2 3" opacity=".6"/><line x1="${x1}" y1="${y0 + 4}" x2="${x1}" y2="${by + t}" stroke-dasharray="2 3" opacity=".6"/>
    <line x1="${lx}" y1="${y0}" x2="${lx}" y2="${y1}"/><line x1="${lx - t}" y1="${y0}" x2="${lx + t}" y2="${y0}"/><line x1="${lx - t}" y1="${y1}" x2="${lx + t}" y2="${y1}"/>
    <line x1="${x0 - 4}" y1="${y0}" x2="${lx - t}" y2="${y0}" stroke-dasharray="2 3" opacity=".6"/><line x1="${x0 - 4}" y1="${y1}" x2="${lx - t}" y2="${y1}" stroke-dasharray="2 3" opacity=".6"/></g>`;
  g += lab((x0 + x1) / 2, by + 17, `${plan ? '' : '폭 '}${fw.toFixed(2)} m`) + lab(lx - 9, (y0 + y1) / 2, `${plan ? '' : '높이 '}${fh.toFixed(2)} m`, true);
  // 방위: 평면은 진북 화살표, 입면은 바라보는 방향
  const t0 = trueNorth() * Math.PI / 180;
  if (plan) {
    const nx = Math.sin(t0), ny = -Math.cos(t0), ax = w - 34, ay = h - 96;
    g += `<g transform="translate(${ax} ${ay})"><circle r="19" fill="rgba(255,255,255,.92)" stroke="#C9D0DA"/><line x1="${-nx * 12}" y1="${-ny * 12}" x2="${nx * 12}" y2="${ny * 12}" stroke="#14181E" stroke-width="1.6"/><path d="M${nx * 14} ${ny * 14} L${nx * 5 - ny * 5} ${ny * 5 + nx * 5} L${nx * 5 + ny * 5} ${ny * 5 - nx * 5}Z" fill="#D93A35"/><text x="${nx * 26}" y="${ny * 26 + 4}" font-size="11" font-weight="700" text-anchor="middle" fill="#14181E">N</text></g>`;
  }
  return g;
}
function facingName(){
  if (!solo || solo.mode !== 'elev') return '';
  const t = trueNorth() * Math.PI / 180, nx = solo.n.x, ny = -solo.n.z;   // three → IFC 평면
  const dN = nx * Math.sin(t) + ny * Math.cos(t), dE = nx * Math.cos(t) - ny * Math.sin(t);
  const deg = (Math.atan2(dE, dN) * 180 / Math.PI + 360) % 360;
  return `${DIR16[Math.round(deg / 22.5) % 16]}향`;
}
function renderSoloBar(){
  if (!solo) { soloBar.style.display = 'none'; return; }
  const f = facingName();
  soloBar.innerHTML = `<span class="st">부재 단독 보기 · <b>${solo.o.mark || solo.eid}</b> · ${solo.mode === 'plan' ? '평면 (위에서 본 모습)' : `입면 (${f} 면을 정면에서 본 모습)`}</span>
    <button data-sv="elev" class="${solo.mode === 'elev' ? 'on' : ''}">입면</button><button data-sv="plan" class="${solo.mode === 'plan' ? 'on' : ''}">평면</button><button data-sv="fit" title="화면에 맞추기">맞춤</button><button data-sv="off" class="x">✕ 3D로 돌아가기</button>`;
  soloBar.style.display = 'flex';
}
soloBar.addEventListener('click', e => { const b = e.target.closest('[data-sv]'); if (!b || !solo) return; const v = b.dataset.sv; if (v === 'off') soloOff(); else if (v === 'fit') frameSolo(); else soloOn(solo.eid, v); });
soloBar.addEventListener('pointerdown', e => e.stopPropagation());
/* 단독 보기에서는 휠 = 확대·축소(커서 기준), 끌기 = 이동 */
renderer.domElement.addEventListener('wheel', e => {
  if (!solo) return; e.preventDefault();
  const r = renderer.domElement.getBoundingClientRect(), w = r.width, h = r.height, dx = e.clientX - r.left - w / 2, dy = e.clientY - r.top - h / 2;
  const k1 = solo.s / solo.zoom; solo.zoom = Math.max(0.3, Math.min(40, solo.zoom * Math.pow(1.0015, -e.deltaY))); const k2 = solo.s / solo.zoom;
  solo.center.addScaledVector(solo.right, dx * (k1 - k2)).addScaledVector(solo.up, -dy * (k1 - k2)); applySolo();
}, { passive: false });
let soloDrag = null;
renderer.domElement.addEventListener('pointermove', e => {
  if (!solo || !soloDrag || !(e.buttons & 7)) { soloDrag = null; return; }
  const k = solo.s / solo.zoom; solo.center.addScaledVector(solo.right, -(e.clientX - soloDrag[0]) * k).addScaledVector(solo.up, (e.clientY - soloDrag[1]) * k);
  soloDrag = [e.clientX, e.clientY]; applySolo();
});
renderer.domElement.addEventListener('pointerdown', e => { if (solo) soloDrag = [e.clientX, e.clientY]; });
document.addEventListener('keydown', e => { if (solo && !pick && e.key === 'Escape') { e.stopPropagation(); soloOff(); } }, true);
/* 지구 좌표 등으로 받은 IFC 좌표에서 가장 가까운 관리 부재 찾기 (부재 상자 기준) */
function nearest(p, eid){
  const v = toThree(p); let best = null;
  for (const [k, o] of members) {
    if (eid != null && k !== String(eid)) continue;
    const d = o.bb.distanceToPoint(v), sz = o.bb.getSize(new THREE.Vector3()), vol = sz.x * sz.y * sz.z;
    if (!best || d < best.d - 1e-6 || (Math.abs(d - best.d) <= 1e-6 && vol < best.vol)) best = { k, o, d, vol };
  }
  if (!best) return null;
  const s = best.o.bb.clampPoint(v, new THREE.Vector3());
  return { eid: best.k, mark: best.o.mark, dist: +best.d.toFixed(3), pt: toIfc(s), n: toIfc(outward(best.o.bb)), floor: best.o.f };
}
function focusPoint(p, n){
  const v = toThree(p), d = n ? toThree(n).normalize() : outward(new THREE.Box3(v, v));
  fly(v, v.clone().add(d.clone().multiplyScalar(11)).add(new THREE.Vector3(0, 3, 0)));
}
const floorOf = eid => { const o = members.get(String(eid)); return o ? o.f : null; };

/* ---------- 입력: 선택 · 위치 지정 ---------- */
function visibleDeep(o){ while (o) { if (!o.visible) return false; o = o.parent; } return true; }
const ray = new THREE.Raycaster(), ptr = new THREE.Vector2(); let hover = null, down = null;
function hitAt(e){
  const r = renderer.domElement.getBoundingClientRect(); ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1); ray.setFromCamera(ptr, solo ? ocam : cam); ray.layers.set(solo ? SOLO : 0);
  const hits = ray.intersectObjects(pickables.filter(visibleDeep), false).filter(h => clipVisible(h.point.y) && (pick || h.object.material !== ghostMat));
  return hits[0] || null;
}
function markAt(e){
  const r = renderer.domElement.getBoundingClientRect(); ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1); ray.setFromCamera(ptr, solo ? ocam : cam); ray.layers.set(solo ? SOLO : 0);
  const h = ray.intersectObjects(markGroup.children, true)[0]; if (!h) return null;
  let o = h.object; while (o && !o.userData.markId) o = o.parent; return o ? o.userData.markId : null;
}
renderer.domElement.addEventListener('pointermove', e => {
  if (pick) { pickMove(e); return; }
  if (solo) { const mk = markAt(e); renderer.domElement.style.cursor = mk ? 'pointer' : (soloDrag ? 'grabbing' : 'grab'); if (mk && window.HJ3D_markInfo) showTip(e, window.HJ3D_markInfo(mk)); else tip.style.display = 'none'; return; }
  const mk = markAt(e); const h = mk ? null : hitAt(e); const eid = h && h.object.userData.eid;
  renderer.domElement.style.cursor = mk || eid ? 'pointer' : '';
  if (mk) { const t = window.HJ3D_markInfo ? window.HJ3D_markInfo(mk) : mk; showTip(e, t); }
  else if (eid) { const t = window.HJ3D_info ? window.HJ3D_info(eid) : h.object.userData.mark; showTip(e, t); }
  else tip.style.display = 'none';
});
function showTip(e, html){
  tip.innerHTML = html; tip.style.display = 'block';
  const r = renderer.domElement.getBoundingClientRect(); let x = e.clientX - r.left + 14, y = e.clientY - r.top - 8;
  if (x + 240 > r.width) x = e.clientX - r.left - 250; tip.style.left = x + 'px'; tip.style.top = y + 'px';
}
renderer.domElement.addEventListener('pointerleave', () => { tip.style.display = 'none'; });
renderer.domElement.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY, performance.now()]; tw = null; });
renderer.domElement.addEventListener('pointerup', e => {
  if (!down) return; const moved = Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6; down = null; if (moved) return;
  if (pick) { pickClick(e); return; }
  const mk = markAt(e); if (mk && window.HJ_openMark) { window.HJ_openMark(mk); return; }
  if (solo) return;
  const h = hitAt(e); const eid = h && h.object.userData.eid;
  if (!eid) return;
  // 이미 선택된 부재를 한 번 더 누르면 그 부재만 입면·평면으로
  if (cur.sel != null && String(cur.sel) === String(eid)) { soloOn(eid); return; }
  if (window.HJ_openMember) window.HJ_openMember(eid, 'from3d');
});
renderer.domElement.addEventListener('dblclick', e => { if (pick && (pick.kind === 'line' || pick.kind === 'area')) { e.preventDefault(); pickFinish(); } });

/* 위치 지정 모드 */
let pick = null;
const bar = document.createElement('div'); bar.className = 'pickbar hidden'; host.appendChild(bar);
const KN = { element: '부재', point: '점', line: '선', area: '면' };
function startPick(opt){
  if (!model.ok) return false;
  if (solo) soloOff();
  pick = { kind: opt.kind || 'point', pts: [], n: null, eid: null, cb: opt.onDone, cancel: opt.onCancel, hint: opt.hint || '' };
  tip.style.display = 'none'; renderPickBar(); needs = true; return true;
}
function renderPickBar(){
  if (!pick) { bar.classList.add('hidden'); return; }
  const k = pick.kind, n = pick.pts.length;
  const need = k === 'line' ? 2 : k === 'area' ? 3 : 1;
  const how = k === 'element' ? '하자가 있는 부재를 누르세요.' : k === 'point' ? '하자 위치를 한 번 누르세요.' : k === 'line' ? '균열 등을 따라 점을 차례로 누르세요. 끝나면 더블클릭 또는 ‘완료’.' : '손상 범위의 꼭짓점을 차례로 누르세요. 끝나면 ‘완료’.';
  const geom = measure(pick.pts.map(toThree));
  bar.innerHTML = `<b>위치 지정 · ${KN[k]}</b><span>${how}</span>${pick.hint ? `<span class="ph">${pick.hint}</span>` : ''}<span class="pc">${k === 'line' || k === 'area' ? `점 ${n}개${k === 'line' && n > 1 ? ` · 길이 ${geom.len.toFixed(2)} m` : ''}${k === 'area' && n > 2 ? ` · 면적 ${geom.area.toFixed(2)} ㎡` : ''}` : pick.eid ? '선택됨' : ''}</span>
    <span class="pb">${k === 'line' || k === 'area' ? `<button data-p="undo" ${n ? '' : 'disabled'}>되돌리기</button><button data-p="done" class="pri" ${n >= need ? '' : 'disabled'}>완료</button>` : ''}<button data-p="cancel">취소</button></span>`;
  bar.classList.remove('hidden');
}
bar.addEventListener('click', e => { const b = e.target.closest('[data-p]'); if (!b) return; if (b.dataset.p === 'cancel') pickCancel(); else if (b.dataset.p === 'undo') { pick.pts.pop(); drawDraft(); renderPickBar(); } else pickFinish(); });
function pickMove(e){
  const h = hitAt(e); renderer.domElement.style.cursor = h ? 'crosshair' : '';
  if (pick.kind === 'element') { showTip(e, h && h.object.userData.eid ? (window.HJ3D_info ? window.HJ3D_info(h.object.userData.eid) : h.object.userData.mark) : '하자관리 대상 부재가 아닙니다'); if (!h) tip.style.display = 'none'; return; }
  drawDraft(h ? h.point : null);
}
function faceNormal(h){ const n = h.face ? h.face.normal.clone() : new THREE.Vector3(0, 1, 0); n.transformDirection(h.object.matrixWorld); if (n.dot(ray.ray.direction) > 0) n.negate(); return n; }
function pickClick(e){
  const h = hitAt(e); if (!h) return;
  if (pick.kind === 'element') { if (!h.object.userData.eid) { window.HJ3D_toast && window.HJ3D_toast('하자관리 대상 부재(커튼월·파라펫·창호·외벽)를 눌러 주세요'); return; } pick.eid = h.object.userData.eid; pick.pts = [toIfc(h.point)]; pick.n = toIfc(faceNormal(h)); pickFinish(); return; }
  if (!pick.eid && h.object.userData.eid) pick.eid = h.object.userData.eid;
  if (!pick.n) pick.n = toIfc(faceNormal(h));
  pick.pts.push(toIfc(h.point)); drawDraft(); renderPickBar();
  if (pick.kind === 'point') pickFinish();
}
function measure(v){
  let len = 0; for (let i = 1; i < v.length; i++) len += v[i].distanceTo(v[i - 1]);
  let area = 0; if (v.length > 2) { const s = new THREE.Vector3(); for (let i = 0; i < v.length; i++) s.add(new THREE.Vector3().crossVectors(v[i], v[(i + 1) % v.length])); area = s.length() / 2; }
  return { len, area };
}
function drawDraft(extra){
  clear(draftGroup); if (!pick) { needs = true; return; }
  const n = pick.n ? toThree(pick.n).normalize() : null;
  const pts = pick.pts.map(p => { const v = toThree(p); if (n) v.addScaledVector(n, 0.07); return v; });
  if (extra) pts.push(extra.clone().addScaledVector(n || new THREE.Vector3(), 0.07));
  if (pick.kind === 'point' && pts.length) { const s = new THREE.Mesh(new THREE.SphereGeometry(0.2, 14, 10), new THREE.MeshBasicMaterial({ color: MARK.draft, depthTest: false, transparent: true })); s.position.copy(pts[pts.length - 1]); s.renderOrder = 12; draftGroup.add(s); }
  if (pts.length > 1) draftGroup.add(tube(pick.kind === 'area' && pts.length > 2 ? [...pts, pts[0]] : pts, MARK.draft, 0.045, 0.95, true));
  else if (pts.length === 1) draftGroup.add(tube(pts, MARK.draft, 0.06, 0.95, true));
  if (pick.kind === 'area' && pts.length > 2) { const p = polygon(pts, n, MARK.draft, 0.25); if (p) draftGroup.add(p); }
  needs = true;
}
function pickFinish(){
  if (!pick) return; const k = pick.kind, need = k === 'line' ? 2 : k === 'area' ? 3 : 1;
  if (pick.pts.length < need) return;
  const g = measure(pick.pts.map(toThree));
  const res = { kind: k, pts: pick.pts, n: pick.n, eid: pick.eid, len: k === 'line' ? +g.len.toFixed(3) : undefined, area: k === 'area' ? +g.area.toFixed(3) : undefined };
  const cb = pick.cb; pick = null; clear(draftGroup); renderPickBar(); renderer.domElement.style.cursor = ''; tip.style.display = 'none'; needs = true;
  cb && cb(res);
}
function pickCancel(){ if (!pick) return; const c = pick.cancel; pick = null; clear(draftGroup); renderPickBar(); needs = true; c && c(); }
document.addEventListener('keydown', e => { if (!pick) return; if (e.key === 'Escape') { e.stopPropagation(); pickCancel(); } else if (e.key === 'Enter') pickFinish(); }, true);

/* ---------- 렌더 루프 ---------- */
let needs = true;
function resize(){ const w = host.clientWidth, h = host.clientHeight; if (!w || !h) return; renderer.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); needs = true; }
new ResizeObserver(() => { resize(); if (solo) frameSolo(); }).observe(host); resize();
ctl.addEventListener('change', () => { needs = true; });
const ease = t => t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
(function loop(){
  requestAnimationFrame(loop);
  if (tw) { const k = Math.min(1, (performance.now() - tw.t0) / tw.ms), e = ease(k); ctl.target.lerpVectors(tw.a.t, tw.b.t, e); cam.position.lerpVectors(tw.a.p, tw.b.p, e); needs = true; if (k >= 1) tw = null; }
  const moved = solo ? false : ctl.update();
  if (needs || moved) { renderer.render(scene, solo ? ocam : cam); placeLoc(); needs = false; }
})();

window.HJ3D = {
  update, setFloor, focus, focusPoint, floorOf, startPick, cancelPick: pickCancel, locate, nearest,
  solo: (eid, mode) => soloOn(eid, mode), soloOff: () => soloOff(), get soloView(){ return solo ? { eid: solo.eid, mode: solo.mode } : null; },
  get located(){ return locEid; }, get zoomed(){ return zoomEid; },
  modelBox(){ if (!model.ok) return null; const a = model.bbox.min, b = model.bbox.max; return { min: [a.x, -b.z, a.y], max: [b.x, -a.z, b.y] }; },
  home: () => fly(HOME.tgt, HOME.pos),
  get floor(){ return cur.floor; },
  get ready(){ return model.ok; },
  get picking(){ return !!pick; },
  info(){ return { ok: model.ok, err: model.err || '', file: model.file, schema: model.schema, site: model.site, elements: model.count, storeys: model.storeys.map(s => s.name), linked: members.size, guids: [...model.elems.values()].filter(e => e.guid && e.tag).map(e => ({ guid: e.guid, tag: e.tag, name: e.name, cls: e.cls })) }; },
  memberBox(eid){ const o = members.get(String(eid)); if (!o) return null; const a = o.bb.min, b = o.bb.max; return { min: [a.x, -b.z, a.y], max: [b.x, -a.z, b.y] }; },
};
loadIfc();
