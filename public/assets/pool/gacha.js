// 扭蛋机的 WebGL 渲染：和胶囊池共用一个 Stage（同一个 WebGL 上下文、影棚环境、画质分档）。
// 暗房里立着一台机器：玻璃球仓装着球形扭蛋，机身正面一只旋钮、一个出蛋口、一道投币口的光。
// 领取时旋钮转一圈，底部那颗掉下去、从出蛋口滚出来，飞到面前拧开；收场时两半落回机器脚下，和别人领走后留下的空壳散在一起。
import { T, ease, span, shell, mergeGeometries, flashMaterial, sparkMaterial } from './stage.js';
import { RB } from './gacha-physics.js';
import { PALETTE } from './palette.js';
import { GachaCore } from './gacha-core.js';
import { FLOOR_CAP } from './gacha-floor.js';

const FOV = 24, PITCH = T.MathUtils.degToRad(8), WALL_GAP = 3.4, FILLET = 2.4;
const BONE = 0xd8d4ca, INK = 0x1c1d22, MILK = 0xf3f1ea, FROST = 0x8c96a6;
// 揭晓的时间线（秒）：掉落 → 藏在机身里 → 滚出出蛋口 → 停在托盘 → 飞到镜头前 → 拧开
const T_DROP = 0.42, T_SINK = 0.8, T_OUT = 0.98, T_TRAY = 1.42, T_LIFT = 1.62, T_FRONT = 2.4, T_POP = 2.95;
const v1 = new T.Vector3(), v2 = new T.Vector3(), q1 = new T.Quaternion(), m1 = new T.Matrix4(), c1 = new T.Color(), c2 = new T.Color();
const ONE = new T.Vector3(1, 1, 1), X = new T.Vector3(1, 0, 0), v3 = new T.Vector3();
// 镜头前的姿势：帽朝上、微微朝向镜头，拉片在右前方，拧的时候看得出在转
const PRESENT = new T.Quaternion().setFromEuler(new T.Euler(0.34, -0.8, 0));

/* ---------------- 几何 ---------------- */
/** 一颗扭蛋：上半是有色的帽（带裙边和一个小拉片），下半是乳白的身，帽套在身外面 */
function ballGeometry(st) {
  if (!st.gachaGeo) {
    const cap = shell(RB, 0, -0.07, true);
    const tab = new T.BoxGeometry(0.11, 0.075, 0.07); tab.translate(RB + 0.012, -0.03, 0);
    const core = new T.SphereGeometry(0.18, 16, 12); core.translate(0, -0.08, 0);
    st.gachaGeo = { cap: mergeGeometries([cap, tab]), body: shell(RB * 0.92, 0, 0.12, false), core };
    cap.dispose(); tab.dispose();
  }
  return st.gachaGeo;
}

function roundRect(w, h, r, path = new T.Shape()) {
  const x = -w / 2, y = -h / 2;
  path.moveTo(x + r, y);
  path.lineTo(x + w - r, y); path.absarc(x + w - r, y + r, r, -Math.PI / 2, 0, false);
  path.lineTo(x + w, y + h - r); path.absarc(x + w - r, y + h - r, r, 0, Math.PI / 2, false);
  path.lineTo(x + r, y + h); path.absarc(x + r, y + h - r, r, Math.PI / 2, Math.PI, false);
  path.lineTo(x, y + r); path.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5, false);
  return path;
}
const lathe = (pts, seg = 96) => new T.LatheGeometry(pts.map(([x, y]) => new T.Vector2(x, y)), seg);

export class GachaView extends GachaCore {
  constructor(stage, host, { direct, art = 'center', text } = {}) {
    super({ cap: stage.low ? 32 : 48 });
    this.stage = stage; this.host = host; this.direct = direct; this.artAlign = art;
    if (direct) this.watchText(text);
    this.reduced = stage.reduced;
    this.visible = true; this.w = 0; this.h = 0; this.t = 0;
    this.dim = 0; this.dimTarget = 0;            // 0 正常 1 熄灯
    this.px = 0; this.py = 0; this.pxT = 0; this.pyT = 0;
    this.hero = null; this.machine = null;
    this.shadowHold = 2; this.ticksSeen = -1; this.revSeen = -1; this.globeFrost = -1;
    const max = this.world.max, geo = ballGeometry(stage);

    const scene = this.scene = new T.Scene();
    scene.environment = stage.env;
    scene.environmentIntensity = 0.75;
    this.camera = new T.PerspectiveCamera(FOV, 1.6, 1, 400);

    this.globeMat = this.makeGlobe(); this.globeLow = stage.low;
    this.milk = new T.MeshPhysicalMaterial({ roughness: 0.38, clearcoat: 0.5, clearcoatRoughness: 0.25, emissive: 0xfff2dd, emissiveIntensity: 0.1 });
    const mk = (g, m, n = max) => {
      const im = new T.InstancedMesh(g, m, n);
      im.count = 0; im.frustumCulled = false; im.castShadow = true; im.receiveShadow = true;
      im.instanceMatrix.setUsage(T.DynamicDrawUsage);
      im.setColorAt(0, c1.set(0xffffff));
      return im;
    };
    this.capMesh = mk(geo.cap, stage.mat.cap);
    this.bodyMesh = mk(geo.body, this.milk);
    // 地上的空壳：和扭蛋同一份几何、同样的材质，不随机身晃动（直接挂在场景里）；收走旧的那一会儿会多出几个
    this.floorCap = mk(geo.cap, stage.mat.cap, FLOOR_CAP + 6);
    this.floorBody = mk(geo.body, this.milk, FLOOR_CAP + 6);
    scene.add(this.floorCap, this.floorBody);
    this.floorRev = -1; this.heroFlap = 0;

    const key = this.key = new T.DirectionalLight(0xffffff, 3.4);
    key.castShadow = !stage.floor;
    key.shadow.mapSize.set(direct && !stage.low ? 2048 : 1024, direct && !stage.low ? 2048 : 1024);
    key.shadow.bias = -0.0004; key.shadow.normalBias = 0.03; key.shadow.radius = 7; key.shadow.blurSamples = 14;
    scene.add(key, key.target);
    // 揭晓时扭蛋里那盏灯一直在场（平时强度为 0）：灯的数量一变，所有材质的着色器都要重编
    this.lamp = new T.PointLight(stage.accent, 0, 0, 1.6);
    scene.add(this.lamp);

    // 背景：地面经弧形转角连到背墙，墙上印着剩余数量（隔着玻璃球仓看会被折射）
    this.artCanvas = document.createElement('canvas');
    this.artTex = new T.CanvasTexture(this.artCanvas);
    this.artTex.colorSpace = T.SRGBColorSpace;
    this.artTex.anisotropy = 4;
    this.cove = new T.Mesh(new T.BufferGeometry(), new T.MeshStandardMaterial({ map: this.artTex, roughness: 0.94, side: T.DoubleSide, dithering: true }));
    this.cove.receiveShadow = true;
    scene.add(this.cove);
    this.onArt = () => this.drawArt();

    if (!direct) {
      this.out = host.querySelector('canvas.pool-canvas') || host.appendChild(Object.assign(document.createElement('canvas'), { className: 'pool-canvas' }));
      this.ctx = this.out.getContext('2d');
      this.io = new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; }, { rootMargin: '120px' });
      this.io.observe(host);
    }
    this.ro = new ResizeObserver(() => this.measure());
    this.ro.observe(host);
    const el = direct ? window : host;
    this.onMove = (e) => {
      const b = host.getBoundingClientRect();
      const nx = ((e.clientX - b.left) / b.width) * 2 - 1, ny = -(((e.clientY - b.top) / b.height) * 2 - 1);
      if (Math.abs(nx) > 1 || Math.abs(ny) > 1 || !this.dims) { this.world.clearPointer(); return; }
      this.pxT = nx; this.pyT = ny;
      // 指针射线穿过球仓的那一段，换到球仓的局部坐标
      const cam = this.camera, o = cam.position, { Go, Cy } = this.dims;
      v1.set(nx, ny, 0.5).unproject(cam).sub(o).normalize();
      v2.set(-o.x, Cy - o.y, -o.z);
      const along = v2.dot(v1), miss = v2.lengthSq() - along * along;
      if (miss > (Go + 0.3) ** 2) { this.world.clearPointer(); return; }
      const t0 = (o.z - Go) / -v1.z, t1 = (o.z + Go) / -v1.z;
      this.world.setPointer(o.x + v1.x * t0, o.y + v1.y * t0 - Cy, o.z + v1.z * t0, o.x + v1.x * t1, o.y + v1.y * t1 - Cy, o.z + v1.z * t1);
    };
    this.onLeave = () => { this.world.clearPointer(); this.pxT = 0; this.pyT = 0; };
    if (!this.reduced) {
      el.addEventListener('pointermove', this.onMove, { passive: true });
      (direct ? document.documentElement : host).addEventListener('pointerleave', this.onLeave);
      el.addEventListener('pointerup', this.onLeave, { passive: true });
    }
    this.measure();
    document.fonts?.load('900 80px Archivo').then(() => this.drawArt(), () => {});
    this.ready = false; this.warming = false;
  }

  makeGlobe() {
    // 高画质：透射玻璃，里面的扭蛋和墙上的数字都会被折射；低画质：半透明加反射，省掉透射那一遍
    return this.stage.low
      ? new T.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.06, transparent: true, opacity: 0.13, clearcoat: 1, clearcoatRoughness: 0.05, depthWrite: false })
      : new T.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.03, transmission: 1, thickness: 0.3, ior: 1.46, clearcoat: 1, clearcoatRoughness: 0.03, side: T.DoubleSide });
  }

  applyQuality() {
    const st = this.stage;
    this.key.castShadow = !st.floor;
    if (this.globeLow !== st.low) {
      const old = this.globeMat;
      this.globeMat = this.makeGlobe(); this.globeLow = st.low; this.globeFrost = -1;
      if (this.machine) this.machine.glass.material = this.globeMat;
      old.dispose();
    }
    this.measure();
  }

  /* ---------------- 机器 ---------------- */
  layout() { this.buildMachine(); if (this.w) this.fit(); }

  buildMachine() {
    this.dropMachine();
    const st = this.stage, d = this.dims, geos = [], mats = [];
    const G = (g) => (geos.push(g), g), M = (m) => (mats.push(m), m);
    const mesh = (g, m, cast = true) => { const o = new T.Mesh(G(g), m); o.castShadow = cast; o.receiveShadow = true; return o; };
    const { Rb, Hb, plinth, hc, Cy, Go, ri, ro, crankY, mouthY, mouthW: mw, mouthH: mh } = d;
    const zf = (x) => Math.sqrt(Math.max(0, Rb * Rb - x * x));

    const bone = M(new T.MeshPhysicalMaterial({ color: c1.set(BONE).lerp(c2.set(PALETTE[this.tint]), 0.24), roughness: 0.52, clearcoat: 0.35, clearcoatRoughness: 0.4 }));
    const ink = M(new T.MeshPhysicalMaterial({ color: INK, roughness: 0.38, metalness: 0.1, clearcoat: 0.5, clearcoatRoughness: 0.3 }));
    const metal = M(new T.MeshStandardMaterial({ color: 0xc9ccd3, metalness: 0.7, roughness: 0.32 }));
    const black = M(new T.MeshStandardMaterial({ color: 0x060608, roughness: 1 }));
    const knob = M(new T.MeshPhysicalMaterial({ color: st.accent, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.1 }));
    const glow = M(new T.MeshBasicMaterial({ color: st.accent.clone(), toneMapped: false }));
    // 挡板是一张平面，环境贴图又只按方向取样：太亮太光滑的话，翻到一半时整块会同时照到顶上的柔光箱，一闪一白。
    // 糙一点、反射弱一点，翻起来只是一层慢慢起落的光泽（specularIntensity 而不是 envMapIntensity：用场景环境时后者会被换成 environmentIntensity）
    const smoke = M(new T.MeshPhysicalMaterial({ color: 0x2a2c33, roughness: 0.45, specularIntensity: 0.35, clearcoat: 0.3, clearcoatRoughness: 0.4, transparent: true, opacity: 0.6, depthWrite: false, side: T.DoubleSide }));

    const root = new T.Group();
    // 底座：车削的圆柱，圆润的肩；下面一圈墨色的托
    const sr = 0.5, prof = [[0, plinth], [Rb - 0.05, plinth], [Rb, plinth + 0.05]];
    for (let i = 0; i <= 10; i++) { const a = (i / 10) * Math.PI / 2; prof.push([Rb - sr + sr * Math.cos(a), Hb - sr + sr * Math.sin(a)]); }
    prof.push([0, Hb]);
    root.add(mesh(lathe(prof), bone));
    root.add(mesh(lathe([[0, 0], [Rb + 0.06, 0], [Rb + 0.12, 0.05], [Rb + 0.12, plinth - 0.04], [Rb + 0.06, plinth], [0, plinth]]), ink));
    // 托住球仓的金属圈，圈里是黑的出口
    root.add(mesh(lathe([[ri - 0.08, Hb - 0.02], [ro, Hb - 0.02], [ro, Hb + hc - 0.12], [ro - 0.04, Hb + hc - 0.03], [ro - 0.12, Hb + hc],
      [ri - 0.02, Hb + hc], [ri - 0.08, Hb + hc - 0.08], [ri - 0.08, Hb - 0.02]]), metal));
    const hole = mesh(new T.CircleGeometry(ri - 0.05, 48), black, false);
    hole.rotation.x = -Math.PI / 2; hole.position.y = Hb + 0.012;
    root.add(hole);
    // 球仓与顶盖
    const globe = new T.Group();
    globe.position.y = Cy;
    const glass = new T.Mesh(G(new T.SphereGeometry(Go, 96, 64)), this.globeMat);
    globe.add(glass, this.capMesh, this.bodyMesh);
    root.add(globe);
    const lt = Cy + Go;
    root.add(mesh(lathe([[0, lt - 0.16], [0.56, lt - 0.16], [0.56, lt - 0.02], [0.52, lt + 0.08], [0.42, lt + 0.14], [0, lt + 0.14]], 64), ink));

    // 旋钮：墨色底座 + 骨白色转盘 + 一根握把，握把一端一颗强调色的点
    const boss = mesh(new T.CylinderGeometry(0.74, 0.78, 0.3, 64), ink);
    boss.rotation.x = Math.PI / 2; boss.position.set(0, crankY, Rb - 0.08);
    const crank = new T.Group();
    crank.position.set(0, crankY, Rb + 0.07);
    const dial = mesh(new T.CylinderGeometry(0.6, 0.62, 0.1, 64), bone);
    dial.rotation.x = Math.PI / 2; dial.position.z = 0.05;
    const grip = mesh(new T.CapsuleGeometry(0.15, 0.82, 8, 20), ink);
    grip.rotation.z = Math.PI / 2; grip.position.z = 0.22;
    const dot = mesh(new T.SphereGeometry(0.085, 20, 14), knob);
    dot.position.set(0.42, 0, 0.36);
    crank.add(dial, grip, dot);
    root.add(boss, crank);

    // 出蛋口：墨色的框、黑色的洞、一块烟色挡板，下面伸出一截托盘
    const frameShape = roundRect(mw + 0.22, mh + 0.22, 0.28);
    frameShape.holes.push(roundRect(mw, mh, 0.2, new T.Path()));
    const frame = mesh(new T.ExtrudeGeometry(frameShape, { depth: 0.2, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 3, curveSegments: 10 }), ink);
    frame.position.set(0, mouthY, Rb - 0.14);
    const recess = mesh(new T.ShapeGeometry(roundRect(mw, mh, 0.2), 10), black, false);
    recess.position.set(0, mouthY, Rb + 0.005);
    const flap = new T.Group();
    flap.position.set(0, mouthY + mh / 2 - 0.04, Rb + 0.07);
    const flapMesh = mesh(new T.PlaneGeometry(mw - 0.08, mh - 0.1), smoke, false);
    flapMesh.position.y = -(mh - 0.1) / 2;
    flap.add(flapMesh);
    const tray = mesh(new T.ExtrudeGeometry(roundRect(mw + 0.06, 0.16, 0.07), { depth: 0.66, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 3, curveSegments: 8 }), ink);
    tray.position.set(0, mouthY - mh / 2 - 0.1, Rb - 0.18);
    root.add(frame, recess, flap, tray);

    // 投币口：旋钮右边一道竖着的光（全场唯一一处发光的强调色）
    const sx = 1.2, slot = new T.Group();
    slot.position.set(sx, crankY + 0.04, zf(sx) + 0.01);
    slot.rotation.y = Math.asin(sx / Rb);
    const plate = mesh(new T.CapsuleGeometry(0.1, 0.46, 6, 16), ink);
    plate.scale.z = 0.45;
    const line = mesh(new T.BoxGeometry(0.034, 0.38, 0.04), glow, false);
    line.position.z = 0.045;
    slot.add(plate, line);
    root.add(slot);

    this.scene.add(root);
    this.machine = { root, globe, glass, crank, flap, glow, geos, mats };
    this.globeFrost = -1;
    this.dirty = true;
  }

  dropMachine() {
    const mc = this.machine;
    if (!mc) return;
    mc.globe.remove(this.capMesh, this.bodyMesh);
    this.scene.remove(mc.root);
    for (const g of mc.geos) g.dispose();
    for (const m of mc.mats) m.dispose();
    this.machine = null;
  }

  /* ---------------- 视窗 ---------------- */
  measure() {
    const b = this.host.getBoundingClientRect();
    if (b.width < 2 || b.height < 2) return;
    const dpr = Math.min(devicePixelRatio || 1, this.stage.maxDpr, this.direct ? (this.stage.low ? 1.25 : 1.75) : 2);
    const w = Math.round(b.width * dpr), h = Math.round(b.height * dpr);
    if (w === this.w && h === this.h) return;
    this.w = w; this.h = h; this.cssW = b.width; this.cssH = b.height;
    if (this.out) { this.out.width = w; this.out.height = h; }
    this.aspect = w / h;
    if (this.dims) this.fit();
    this.dirty = true;
  }

  /** 相机：卡片里机器居中；活动页里避开文字，站在文字右边或下面（见 roomSpot） */
  fit() {
    const cam = this.camera, a = this.aspect, d = this.dims, portrait = a < 0.9;
    const spot = this.spot(this.cssW, this.cssH);
    let fH, fW = Infinity, sx = 0, sy;
    if (spot) { fH = spot.fH; sx = (spot.cx / this.cssW) * 2 - 1; sy = 1 - (2 * spot.bottom) / this.cssH + fH; }
    else if (!this.direct) { fH = 0.8; fW = 0.86; sy = 0.02; }      // 比正中略高一点，底下留出地面给空壳
    else { fH = portrait ? 0.4 : 0.52; fW = 0.8; sy = -1 + 0.07 + fH; }
    cam.fov = FOV;
    cam.setViewOffset(a, 1, (-sx * a) / 2, sy / 2, a, 1);   // 平移画面而不改透视：机器落在 (sx, sy)；它顺带把 aspect 设成 a
    cam.updateProjectionMatrix();
    const tanV = Math.tan(T.MathUtils.degToRad(FOV) / 2);
    const dist = Math.max(d.height / (2 * tanV * fH), d.width / (2 * tanV * a * fW));
    this.view = { target: new T.Vector3(0, d.height * 0.5, 0), dist };
    this.place(0, 0);

    // 背墙可见范围 -> 数字贴图的铺设范围
    const wz = -(d.Go + WALL_GAP);
    const ray = (nx, ny) => { v1.set(nx, ny, 0.5).unproject(cam).sub(cam.position); return v2.copy(cam.position).addScaledVector(v1, (wz - cam.position.z) / v1.z); };
    const x0 = ray(-1, 1).x, top = v2.y, x1 = ray(1, 1).x;
    this.wall = { z: wz, x0, x1, top: Math.max(top, v2.y, d.height + 1) };
    this.buildCove();
    this.drawArt();
    this.place(this.px, this.py);

    const k = this.key, s = k.shadow.camera, ext = d.height * 0.7 + 2;
    k.position.set(-d.width * 0.9 - 2, d.height * 1.5 + 6, d.height + 6);
    k.target.position.set(0, d.height * 0.3, 0);
    s.left = -ext; s.right = ext; s.top = ext; s.bottom = -ext; s.near = 1; s.far = d.height * 4 + 40;
    s.updateProjectionMatrix();
    this.dirty = true; this.shadowHold = 2;
    if (!this.warming) this.warmup();
  }

  /** 视差：指针让相机绕机器转一点点，玻璃里的折射跟着动 */
  place(px, py) {
    const cam = this.camera, { target, dist } = this.view, az = px * 0.08, el = PITCH + py * 0.04;
    cam.position.set(target.x + Math.sin(az) * Math.cos(el) * dist, target.y + Math.sin(el) * dist, target.z + Math.cos(az) * Math.cos(el) * dist);
    cam.lookAt(target);
    cam.updateMatrixWorld();
  }

  buildCove() {
    const { z: wz, x0, x1, top } = this.wall, F = FILLET, XW = Math.max(Math.abs(x0), Math.abs(x1)) * 1.6 + 10;
    const prof = [[60, 0, 0, 1]];                               // z, y, nz, ny
    for (let i = 0; i <= 12; i++) { const a = (i / 12) * Math.PI / 2; prof.push([wz + F - F * Math.sin(a), F - F * Math.cos(a), Math.sin(a), Math.cos(a)]); }
    prof.push([wz, top + 14, 1, 0]);
    const pos = [], nor = [], uv = [], idx = [];
    prof.forEach(([z, y, nz, ny], i) => {
      for (const x of [-XW, XW]) { pos.push(x, y, z); nor.push(0, ny, nz); uv.push((x - x0) / (x1 - x0), z > wz + F - 1e-6 ? 0 : y / top); }
      if (i) { const o = (i - 1) * 2; idx.push(o, o + 1, o + 2, o + 1, o + 3, o + 2); }
    });
    const g = this.cove.geometry;
    g.setAttribute('position', new T.BufferAttribute(new Float32Array(pos), 3));
    g.setAttribute('normal', new T.BufferAttribute(new Float32Array(nor), 3));
    g.setAttribute('uv', new T.BufferAttribute(new Float32Array(uv), 2));
    g.setIndex(idx);
    g.computeBoundingSphere();
  }

  drawArt() {
    if (!this.wall || this.dead) return;
    const { x0, x1, top } = this.wall, c = this.artCanvas, W = 1536;
    const Hh = Math.max(256, Math.min(2048, Math.round((W * top) / (x1 - x0))));
    if (c.width !== W || c.height !== Hh) { c.width = W; c.height = Hh; }
    const g = c.getContext('2d'), d = this.dims;
    const cx = ((0 - x0) / (x1 - x0)) * W, cy = (1 - d.Cy / top) * Hh, unit = Hh / top;
    g.fillStyle = '#14151a'; g.fillRect(0, 0, W, Hh);
    const pool = g.createRadialGradient(cx, cy, 0, cx, cy, d.height * 0.9 * unit);
    pool.addColorStop(0, 'rgba(255,255,255,.085)'); pool.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = pool; g.fillRect(0, 0, W, Hh);
    // 剩余数量：大字立在球仓正后方
    const font = (px) => '900 extra-condensed ' + px + 'px Archivo, "Arial Narrow", sans-serif';
    let fs = ((d.Go * 2.5) / 0.72) * unit;
    g.font = font(fs);
    const tw = g.measureText(this.art.big).width;
    if (tw > W * 0.9) { fs *= (W * 0.9) / tw; g.font = font(fs); }
    const base = cy + fs * 0.36;
    const ink = g.createLinearGradient(0, base - fs * 0.72, 0, base);
    ink.addColorStop(0, 'rgba(255,255,255,.16)'); ink.addColorStop(1, 'rgba(255,255,255,.05)');
    g.fillStyle = ink; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
    g.fillText(this.art.big, cx, base);
    this.artTex.needsUpdate = true;
    this.dirty = true;
  }

  /** 着色器在后台编译好再开始画（同胶囊池） */
  warmup() {
    const st = this.stage, r = st.renderer, geo = ballGeometry(st);
    this.warming = true;
    const go = () => { if (!this.ready) { this.ready = true; this.dirty = true; this.shadowHold = 2; } };
    try {
      const warm = this.warm = new T.Group();
      if (this.direct) {
        // 揭晓用的那一颗不是实例化网格，外加闪光和火花：提前编好对应的变体
        const pts = new T.BufferGeometry(); pts.setAttribute('position', new T.BufferAttribute(new Float32Array(3), 3));
        warm.add(new T.Mesh(geo.cap, st.mat.cap), new T.Mesh(geo.body, this.milk), new T.Mesh(geo.core, new T.MeshBasicMaterial({ toneMapped: false })),
          new T.Sprite(flashMaterial(st)), new T.Points(pts, sparkMaterial(st)));
      }
      const targets = [this.scene, warm];
      const jobs = targets.map((o) => r.compileAsync(o, this.camera, this.scene));
      if (!st.low) {
        const prev = r.getRenderTarget();
        r.setRenderTarget(st.warmRT);
        for (const o of targets) jobs.push(r.compileAsync(o, this.camera, this.scene));
        r.setRenderTarget(prev);
      }
      Promise.all(jobs).then(go, go);
    } catch { go(); }
    setTimeout(go, 4000);
  }

  destroy() {
    this.dead = true;
    this.io?.disconnect(); this.ro.disconnect(); this.unwatchText();
    const el = this.direct ? window : this.host;
    el.removeEventListener('pointermove', this.onMove); el.removeEventListener('pointerup', this.onLeave);
    (this.direct ? document.documentElement : this.host).removeEventListener('pointerleave', this.onLeave);
    this.stage.remove(this);
    this.dropHero();
    this.dropMachine();
    this.capMesh.dispose(); this.bodyMesh.dispose(); this.floorCap.dispose(); this.floorBody.dispose();
    for (const m of [this.globeMat, this.milk]) m.dispose();
    this.cove.geometry.dispose(); this.cove.material.dispose(); this.artTex.dispose();
    this.key.shadow.map?.dispose();
    this.warm?.traverse((o) => {
      if (o.isInstancedMesh) o.dispose();
      if (o.isSprite || o.isPoints || (o.isMesh && o.material.isMeshBasicMaterial)) o.material.dispose();
      if (o.isPoints) o.geometry.dispose();
    });
  }

  /* ---------------- 每帧 ---------------- */
  frame(dt) {
    if (!this.cfg || !this.w || !this.machine || (!this.direct && !this.visible)) return false;
    if (!this.ready) { if (!this.warming) this.warmup(); return false; }
    this.t += dt;
    const stepped = this.tick(dt);
    const hero = this.hero ? this.updateHero(dt) : false;
    this.dim += (this.dimTarget - this.dim) * Math.min(1, dt * 3.2);
    const w = this.world, anim = this.animating;
    const moving = stepped > 0 && !w.asleep;
    const lerping = Math.abs(this.dim - this.dimTarget) > 0.002 || Math.abs(this.frost - this.frostTarget) > 0.002
      || Math.abs(this.px - this.pxT) + Math.abs(this.py - this.pyT) > 0.002;
    // 阴影只在扭蛋或机器真的动过之后重算；静止时完全不画
    if (w.ticks !== this.ticksSeen || w.rev !== this.revSeen || hero || anim || this.dirty) { this.ticksSeen = w.ticks; this.revSeen = w.rev; this.shadowHold = 2; }
    if (!moving && !hero && !lerping && !anim && !this.dirty && !this.shadowHold) return false;
    this.dirty = false;
    this.px += (this.pxT - this.px) * Math.min(1, dt * 4); this.py += (this.pyT - this.py) * Math.min(1, dt * 4);
    this.place(this.px, this.py);

    const mc = this.machine, shake = this.rattle * this.rattle;
    mc.crank.rotation.z = -this.crank;
    mc.flap.rotation.x = -1.15 * Math.max(this.hero ? this.heroFlap : 0, this.ground.flap);
    mc.root.rotation.z = Math.sin(this.t * 52) * 0.016 * shake;
    mc.root.position.x = Math.sin(this.t * 61 + 1) * 0.035 * shake;
    mc.glow.color.copy(this.stage.accent).multiplyScalar((1.3 + this.slot * 3.5) * (1 - this.frost * 0.75));
    if (Math.abs(this.frost - this.globeFrost) > 0.003) {
      // 冻住 / 封存：玻璃起雾
      const m = this.globeMat, f = this.frost;
      m.roughness = (this.globeLow ? 0.06 : 0.03) + f * 0.42;
      if (this.globeLow) m.opacity = 0.13 + f * 0.32;
      this.globeFrost = f;
    }
    this.write();
    const lit = 1 - this.dim * 0.9;
    this.scene.environmentIntensity = 0.75 * lit;
    this.key.intensity = 3.4 * lit;
    this.draw();
    return true;
  }

  write() {
    const w = this.world, p = w.p, r = w.rot, n = w.n, frost = this.frost;
    const cap = this.capMesh, body = this.bodyMesh;
    const colors = this.rev !== w.rev || Math.abs(frost - (this.frostDrawn ?? -1)) > 0.004;
    for (let k = 0; k < n; k++) {
      const o = k * 3, i = k * 4;
      if (w.delay[k] > 0) m1.makeScale(0, 0, 0);                 // 还没轮到落下的先藏起来
      else m1.compose(v1.set(p[o], p[o + 1], p[o + 2]), q1.set(r[i], r[i + 1], r[i + 2], r[i + 3]), ONE);
      body.setMatrixAt(k, m1);
      cap.setMatrixAt(k, m1);
      if (colors) {
        c1.set(PALETTE[this.colorOf[w.id[k]]]);
        if (frost > 0) c1.lerp(c2.set(FROST), frost * 0.82);
        cap.setColorAt(k, c1); body.setColorAt(k, c2.set(MILK).lerp(c1, 0.22));
      }
    }
    cap.count = body.count = n;
    cap.instanceMatrix.needsUpdate = body.instanceMatrix.needsUpdate = true;
    if (colors) { cap.instanceColor.needsUpdate = body.instanceColor.needsUpdate = true; this.rev = w.rev; this.frostDrawn = frost; }
    this.writeFloor();
  }

  /** 地上的空壳：帽保留原来的颜色，身是带一点同色的乳白（和球仓里那颗一样） */
  writeFloor() {
    const fc = this.floorCap, fb = this.floorBody, g = this.ground, colors = this.floorRev !== g.rev;
    let n = 0;
    for (const it of g.items) {
      if (it.hidden || n >= fc.instanceMatrix.count) continue;
      const [hc, hb] = it.halves;
      fc.setMatrixAt(n, m1.compose(v1.fromArray(hc.p), q1.fromArray(hc.q), v3.setScalar(hc.s)));
      fb.setMatrixAt(n, m1.compose(v1.fromArray(hb.p), q1.fromArray(hb.q), v3.setScalar(hb.s)));
      if (colors) { c1.set(PALETTE[it.color]); fc.setColorAt(n, c1); fb.setColorAt(n, c2.set(MILK).lerp(c1, 0.22)); }
      n++;
    }
    fc.count = fb.count = n;
    fc.instanceMatrix.needsUpdate = fb.instanceMatrix.needsUpdate = true;
    if (colors) { fc.instanceColor.needsUpdate = fb.instanceColor.needsUpdate = true; this.floorRev = g.rev; }
  }

  draw() {
    const st = this.stage, r = st.renderer, w = this.w, h = this.h;
    st.ensureSize(w, h);
    r.setViewport(0, 0, w, h); r.setScissor(0, 0, w, h); r.setScissorTest(true);
    r.shadowMap.needsUpdate = this.shadowHold > 0;
    if (this.shadowHold > 0) this.shadowHold--;
    r.render(this.scene, this.camera);
    if (this.ctx) this.ctx.drawImage(st.canvas, 0, st.glH - h, w, h, 0, 0, w, h);
  }

  /* ---------------- 交互 ---------------- */
  /** 揭晓：转一圈旋钮，底部那颗掉下去、从出蛋口滚出来，熄灯飞到面前拧开。返回的 Promise 在打开的瞬间兑现。 */
  reveal() {
    if (this.reduced || !this.machine) return Promise.resolve();
    const st = this.stage, w = this.world, k = w.lowest(), geo = ballGeometry(st);
    const id = k >= 0 ? w.id[k] : -1;
    const ci = k >= 0 ? this.colorOf[id] : this.tint, color = PALETTE[ci];
    const capM = st.mat.cap.clone(); capM.envMap = st.env; capM.envMapIntensity = 0.9; capM.color.set(color);
    // 身用和球仓里一样的乳白塑料（透射玻璃在黑色的出蛋口前会显得一片黑）；蓄力时它自己从里面亮起来
    const bodyM = this.milk.clone(); bodyM.envMap = st.env; bodyM.envMapIntensity = 0.9; bodyM.color.set(MILK).lerp(c1.set(color), 0.22);
    const coreM = new T.MeshBasicMaterial({ toneMapped: false, color: 0x000000 });
    const cap = new T.Mesh(geo.cap, capM), body = new T.Mesh(geo.body, bodyM), core = new T.Mesh(geo.core, coreM);
    cap.castShadow = body.castShadow = true;
    // 两半各挂在一个摆好"镜头前姿势"的支架上：支架在 g 里左右平移（屏幕方向），半颗在支架里拧、掀
    const capP = new T.Group(), bodyP = new T.Group();
    capP.quaternion.copy(PRESENT); bodyP.quaternion.copy(PRESENT);
    capP.add(cap); bodyP.add(body, core);
    const g = new T.Group(); g.add(capP, bodyP); g.visible = false;
    const flash = new T.Sprite(flashMaterial(st));
    const N = 90, sp = new Float32Array(N * 3), sv = new Float32Array(N * 3);
    const sparkGeo = new T.BufferGeometry(); sparkGeo.setAttribute('position', new T.BufferAttribute(sp, 3));
    const sparks = new T.Points(sparkGeo, sparkMaterial(st));
    sparks.frustumCulled = false;
    this.scene.add(g, flash, sparks);
    let open;
    const done = new Promise((res) => { open = res; });
    this.hero = { g, capP, bodyP, cap, body, core, flash, sparks, sp, sv, id, color: ci, t: 0, open, dropped: false, opened: false, closing: -1, fall: null,
      qTray: new T.Quaternion(), mats: [capM, bodyM, coreM, flash.material, sparks.material, sparkGeo] };
    this.turn(Math.PI * 2, 1.0);
    w.stir(1, 0.9);
    this.dimTarget = 0.35;
    return done;
  }

  updateHero(dt) {
    const hr = this.hero, d = this.dims, cam = this.camera, st = this.stage, w = this.world, g = hr.g;
    hr.t += dt;
    const t = hr.t, portrait = this.aspect < 0.9;
    const ballY = d.mouthY - d.mouthH / 2 + 0.02 + RB, trayZ = d.Rb + 0.26, z0 = d.Rb - 0.75;
    if (!hr.dropped && t >= T_DROP) {
      // 转到一半，底部那颗离开物理世界，交给动画
      hr.dropped = true;
      let k = hr.id >= 0 ? w.slotOf(hr.id) : -1;
      if (k < 0) k = w.lowest();
      if (k >= 0) {
        const o = k * 3, i = k * 4;
        hr.p0 = new T.Vector3(w.p[o], w.p[o + 1] + d.Cy, w.p[o + 2]);
        hr.q0 = new T.Quaternion(w.rot[i], w.rot[i + 1], w.rot[i + 2], w.rot[i + 3]);
        w.removeAt(k);
      } else { hr.p0 = new T.Vector3(0, d.Cy - d.Gi + RB, 0); hr.q0 = new T.Quaternion(); }
      hr.q0.multiply(q1.copy(PRESENT).invert());   // 抵掉支架的姿势：掉出来的那一刻和球仓里那颗朝向一致
    }
    if (t > T_TRAY + 0.1 && hr.closing < 0) this.dimTarget = 1;
    // 出蛋口的挡板：扭蛋经过时被顶开，过去后落回
    this.heroFlap = span(t, T_OUT + 0.08, T_OUT + 0.26) * (1 - ease.out(span(t, T_TRAY - 0.05, T_TRAY + 0.35)));
    if (!hr.dropped) return true;
    if (hr.fall) { this.updateFall(hr, dt); return true; }

    if (t < T_SINK) {                       // 从球仓底部的出口掉下去
      const u = span(t, T_DROP, T_SINK), side = 1 - ease.out(u);
      g.visible = true;
      g.position.set(hr.p0.x * side, hr.p0.y + (d.Hb - 0.7 - hr.p0.y) * u * u, hr.p0.z * side);
      g.quaternion.copy(hr.q0);
      return true;
    }
    if (t < T_OUT) { g.visible = false; return true; }
    g.visible = true;
    if (t < T_LIFT) {                       // 从出蛋口滚出来，在托盘上弹两下停住
      const u = ease.out(span(t, T_OUT, T_TRAY)), z = z0 + (trayZ - z0) * u;
      const b = span(t, T_TRAY - 0.1, T_LIFT), bounce = Math.abs(Math.sin(b * Math.PI * 2)) * 0.07 * (1 - b);
      g.position.set(0, ballY + bounce, z);
      g.quaternion.setFromAxisAngle(X, (z - z0) / RB).multiply(hr.q0);
      hr.qTray.copy(g.quaternion);
      return true;
    }

    // 飞到镜头前：位置与大小按可见范围折算，横竖屏都占差不多的比例
    const zp = d.Go + 2.2;
    const at = (nx, ny) => { v1.set(nx, ny, 0.5).unproject(cam).sub(cam.position); return v1.multiplyScalar((zp - cam.position.z) / v1.z).add(cam.position).clone(); };
    const c = at(0, portrait ? 0.46 : 0.4), visW = at(1, 0).x - at(-1, 0).x, topY = at(0, 1).y;
    const S = Math.min(visW * 0.17, (topY - c.y) * 1.2, 2.4);
    const u = ease.io(span(t, T_LIFT, T_FRONT));
    g.position.lerpVectors(v2.set(0, ballY, trayZ), c, u);
    g.position.y += Math.sin(u * Math.PI) * 0.9;
    g.quaternion.slerpQuaternions(hr.qTray, q1.identity(), u);
    g.scale.setScalar(1 + (S - 1) * u);
    // 蓄力：边拧边抖，里面那点光越来越亮
    const charge = span(t, T_FRONT - 0.1, T_POP), tw = ease.io(charge);
    const shake = charge * (1 - span(t, T_POP, T_POP + 0.1)) * 0.05 * S;
    g.position.x += (Math.random() - 0.5) * shake; g.position.y += (Math.random() - 0.5) * shake;
    // 打开：帽弹起、向后仰，身往下沉，之后在屏幕上各自漂到左右两侧，把中间让给奖品
    const pop = span(t, T_POP, T_POP + 0.7), o = ease.back(pop), drift = ease.out(span(t, T_POP + 0.45, T_POP + 2.4));
    const spread = Math.max(0.8, (visW * (portrait ? 0.3 : 0.27)) / (g.scale.x || 1));
    hr.capP.position.set(-drift * spread, -drift * 0.25, 0);
    hr.bodyP.position.set(drift * spread, drift * 0.12, 0);
    hr.cap.rotation.set(-o * 0.8 + Math.sin(t * 0.5) * 0.2 * drift, tw * 2.3, Math.cos(t * 0.4) * 0.15 * drift);
    hr.cap.position.set(0, o * 0.5 * (1 - drift * 0.5), -o * 0.12);
    hr.body.rotation.set(Math.cos(t * 0.45) * 0.2 * drift + o * 0.25, -tw * 0.55, Math.sin(t * 0.5 + 1) * 0.18 * drift);
    hr.body.position.set(0, -o * 0.18, 0);
    hr.core.position.copy(hr.body.position); hr.core.rotation.copy(hr.body.rotation);
    const k = 1.1 + charge * charge * 1.8 + pop * 0.7;
    hr.core.material.color.copy(st.accent).multiplyScalar(k).lerp(c1.setRGB(k, k, k), 0.1);
    hr.body.material.emissive.set(0xfff2dd).lerp(st.accent, charge);
    hr.body.material.emissiveIntensity = 0.1 + charge * charge * 0.9 * (1 - pop * 0.6);
    hr.flash.position.copy(g.position); hr.flash.position.z += 0.3;
    const fl = span(t, T_POP - 0.04, T_POP + 0.08) * (1 - span(t, T_POP + 0.08, T_POP + 0.65));
    hr.flash.material.opacity = fl * 0.9; hr.flash.scale.setScalar(2 + ease.out(span(t, T_POP - 0.04, T_POP + 0.65)) * visW * 0.5);
    this.lamp.position.copy(g.position);
    this.lamp.intensity = (charge * 2 + pop * 5) * (1 - span(t, T_POP + 0.3, T_POP + 2.2) * 0.75);
    if (pop > 0) {
      if (!hr.opened) {
        hr.opened = true;
        const { sp, sv } = hr, n = sp.length / 3;
        for (let i = 0; i < n; i++) {
          const a = Math.random() * 6.283, e = (Math.random() - 0.5) * 2.2, v = 3 + Math.random() * 9;
          sp[i * 3] = g.position.x; sp[i * 3 + 1] = g.position.y; sp[i * 3 + 2] = g.position.z;
          sv[i * 3] = Math.cos(a) * Math.cos(e) * v; sv[i * 3 + 1] = Math.sin(e) * v + 1; sv[i * 3 + 2] = Math.sin(a) * Math.cos(e) * v * 0.4;
        }
        hr.open();
      }
      this.stepSparks(hr, dt);
    }
    // 收场：两半交给地面，落回机器脚下成为一个空壳
    if (hr.closing >= 0) this.startFall(hr);
    return true;
  }

  stepSparks(hr, dt) {
    const { sp, sv } = hr, n = sp.length;
    for (let i = 0; i < n; i++) { sp[i] += sv[i] * dt; sv[i] *= 1 - dt * 1.9; }
    hr.sparks.geometry.attributes.position.needsUpdate = true;
    hr.sparks.material.opacity = (1 - span(hr.t, T_POP + 0.2, T_POP + 1.9)) * 0.9;
  }

  /** 收场开始：记下两半此刻在世界里的样子，挂到场景上，由地面算它们落到哪、怎么落 */
  startFall(hr) {
    hr.g.updateMatrixWorld(true);
    const grab = (o) => { o.matrixWorld.decompose(v1, q1, v3); return { p: v1.toArray(), q: q1.toArray(), s: v3.x }; };
    const cap = grab(hr.cap), body = grab(hr.body);
    hr.body.attach(hr.core);                // 发光的芯跟着身走
    this.scene.attach(hr.cap); this.scene.attach(hr.body);
    hr.fall = this.ground.land(hr.color, cap, body);
    if (!hr.fall) { this.dropHero(); return; }
    hr.fallT = 0; hr.lamp0 = this.lamp.intensity; hr.emis0 = hr.body.material.emissiveIntensity;
    hr.core0 = hr.core.material.color.clone(); hr.flash.material.opacity = 0;
  }

  /** 两半落向地面：照着地面算好的轨迹摆；光、芯和自发光一路退掉，落定后换成地上的实例 */
  updateFall(hr, dt) {
    const it = hr.fall, [hc, hb] = it.halves;
    hr.fallT += dt;
    hr.cap.position.fromArray(hc.p); hr.cap.quaternion.fromArray(hc.q); hr.cap.scale.setScalar(hc.s);
    hr.body.position.fromArray(hb.p); hr.body.quaternion.fromArray(hb.q); hr.body.scale.setScalar(hb.s);
    const u = ease.out(span(hr.fallT, 0, 0.8)), env = this.scene.environmentIntensity;
    this.lamp.intensity = hr.lamp0 * (1 - u);
    hr.core.material.color.copy(hr.core0).multiplyScalar(1 - u);
    hr.core.visible = u < 1;
    hr.body.material.emissive.lerp(c1.set(0xfff2dd), u);
    hr.body.material.emissiveIntensity = 0.1 + (hr.emis0 - 0.1) * (1 - u);
    // 揭晓用的材质自带环境贴图（强度 0.9）；落地时要和地上实例（场景环境）一样亮，换过去才看不出接缝
    hr.cap.material.envMapIntensity = hr.body.material.envMapIntensity = 0.9 + (env - 0.9) * u;
    if (hr.opened) this.stepSparks(hr, dt);
    // 落定；或者半路被收走 / 地面整个重置了（极少见），也别让揭晓卡在半空
    if (it.kind === 'rest' || it.leave || !this.ground.items.includes(it)) this.dropHero();
  }

  endReveal() {
    this.dimTarget = 0;
    if (this.hero && this.hero.closing < 0) this.hero.closing = 0;
  }

  dropHero() {
    const hr = this.hero;
    if (!hr) return;
    this.scene.remove(hr.g, hr.flash, hr.sparks, hr.cap, hr.body);
    if (hr.fall?.hidden) { hr.fall.hidden = false; this.ground.rev++; }
    this.lamp.intensity = 0; this.heroFlap = 0;
    for (const m of hr.mats) m.dispose();
    hr.open();
    this.hero = null; this.dirty = true;
  }
}
