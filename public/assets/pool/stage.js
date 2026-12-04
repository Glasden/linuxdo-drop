// 胶囊池的 WebGL 渲染：一个 WebGL 上下文服务所有视窗。
// 卡片视窗（首页等）渲染后贴到各自的 2D 画布上，随页面原生滚动；全屏房间（活动页）直接显示 WebGL 画布。
import * as T from '../vendor/three-r187.b3e8ae62.min.js';
export { T };                                  // 扭蛋机（gacha.js）共用同一份 three.js
import { R, HALF } from './physics.js';
import { PALETTE } from './palette.js';
import { PoolCore, DEPTH } from './core.js';

const FOV = 22, PITCH = T.MathUtils.degToRad(7), FILLET = 1.6;
const Y = new T.Vector3(0, 1, 0), X = new T.Vector3(1, 0, 0);
const v1 = new T.Vector3(), v2 = new T.Vector3(), q1 = new T.Quaternion(), m1 = new T.Matrix4(), c1 = new T.Color(), ONE = new T.Vector3(1, 1, 1);
export const ease = {
  io: (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
  out: (t) => 1 - (1 - t) ** 3,
  back: (t) => 1 + 2.4 * (t - 1) ** 3 + 1.4 * (t - 1) ** 2,
};
export const sat = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
export const span = (t, a, b) => sat((t - a) / (b - a));

/* ---------------- 几何：有壁厚的半颗胶囊 ---------------- */
export function shell(r, yHemi, yRim, up) {
  const outer = [], inner = [], n = 14, t = up ? 0.03 : 0.045, ri = r - t, g = up ? 0.035 : -0.035;
  const arc = (rad, i) => new T.Vector2(Math.max(rad * Math.cos((i / n) * Math.PI / 2), 0), yHemi + (up ? 1 : -1) * rad * Math.sin((i / n) * Math.PI / 2));
  const P = (x, y) => new T.Vector2(x, y);
  if (up) {            // 帽：开口朝下。外壁自口沿向上到顶，内壁自顶向下回到口沿
    outer.push(P(r, yRim), P(r, yRim + g));
    for (let i = 0; i <= n; i++) outer.push(arc(r, i));
    for (let i = n; i >= 0; i--) inner.push(arc(ri, i));
    inner.push(P(ri, yRim + g), P(ri, yRim), P(r, yRim));
  } else {             // 身：开口朝上。外壁自底尖向上到口沿，内壁自口沿向下到底
    for (let i = n; i >= 0; i--) outer.push(arc(r, i));
    outer.push(P(r, yRim + g), P(r, yRim), P(ri, yRim));
    inner.push(P(ri, yRim), P(ri, yRim + g));
    for (let i = 0; i <= n; i++) inner.push(arc(ri, i));
  }
  // 内外壁分开车削再合并：两条轮廓在顶点处不连续，否则极点的法线会被平均坏
  const a = new T.LatheGeometry(outer, 40), b = new T.LatheGeometry(inner, 40), out = mergeGeometries([a, b]);
  a.dispose(); b.dispose();
  return out;
}

/** 把几份带索引的几何体（position / normal / uv）合成一份 */
export function mergeGeometries(list) {
  const out = new T.BufferGeometry(), index = [];
  for (const [name, size] of [['position', 3], ['normal', 3], ['uv', 2]]) {
    const arr = new Float32Array(list.reduce((n, g) => n + g.attributes[name].array.length, 0));
    let at = 0;
    for (const g of list) { arr.set(g.attributes[name].array, at); at += g.attributes[name].array.length; }
    out.setAttribute(name, new T.BufferAttribute(arr, size));
  }
  let off = 0;
  for (const g of list) { for (const i of g.index.array) index.push(i + off); off += g.attributes.position.count; }
  out.setIndex(index);
  return out;
}

function glowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d'), grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(255,255,255,1)'); grad.addColorStop(0.25, 'rgba(255,255,255,.5)'); grad.addColorStop(0.6, 'rgba(255,255,255,.1)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  return new T.CanvasTexture(c);
}

/** 影棚环境：几块柔光箱，供反射和补光 */
function studioEnv(renderer) {
  const s = new T.Scene();
  const box = (w, h, x, y, z, rx, ry, color, k) => {
    const m = new T.Mesh(new T.PlaneGeometry(w, h), new T.MeshBasicMaterial({ color: new T.Color(color).multiplyScalar(k), side: T.DoubleSide }));
    m.position.set(x, y, z); m.rotation.set(rx, ry, 0); s.add(m);
  };
  s.add(new T.Mesh(new T.BoxGeometry(40, 40, 40), new T.MeshBasicMaterial({ color: 0x0c0d11, side: T.BackSide })));
  box(18, 9, 0, 14, 3, Math.PI / 2, 0, '#ffffff', 5.5);          // 顶部大柔光箱
  box(4, 16, -15, 3, 6, 0, Math.PI / 2.4, '#dfe8ff', 3.2);        // 左侧冷色条
  box(3, 12, 15, 2, -2, 0, -Math.PI / 2.2, '#ffe9d2', 2.2);       // 右侧暖色条
  box(22, 4, 0, -3, 16, 0, Math.PI, '#ffffff', 0.5);              // 正面低位补光
  const pm = new T.PMREMGenerator(renderer);
  const tex = pm.fromScene(s, 0.03).texture;
  pm.dispose();
  return tex;
}

export class Stage {
  constructor({ quality } = {}) {
    const canvas = document.createElement('canvas');
    canvas.className = 'pool-gl';
    const r = this.renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: !quality });
    r.setPixelRatio(1);
    r.toneMapping = T.NeutralToneMapping;
    r.toneMappingExposure = 1.05;
    r.shadowMap.enabled = true;
    r.shadowMap.type = T.VSMShadowMap;
    r.shadowMap.autoUpdate = false;               // 每个视图自己说什么时候要重算（见 PoolView.frame）
    r.setClearColor(0x0e0f12, 1);
    this.canvas = canvas;
    const coarse = matchMedia('(pointer: coarse)').matches;
    // 没有硬件加速（SwiftShader / llvmpipe）时整个场景靠 CPU 画，输入都会跟着卡：交给 2D 版本
    let soft = false;
    try {
      const gl = r.getContext(), ext = gl.getExtension('WEBGL_debug_renderer_info');
      soft = !!ext && /swiftshader|llvmpipe|software|basic render/i.test(String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)));
    } catch { /* 拿不到就当作有 */ }
    if (soft && !quality) { r.dispose(); throw new Error('software renderer'); }
    this.low = quality ? quality === 'low' : coarse || (navigator.hardwareConcurrency || 8) <= 4;
    this.floor = false;                           // 第三档：低档仍然卡，再关掉阴影
    this.lock = !!quality;                        // ?q=high|low 调试用：不自动降档
    this.maxDpr = this.low ? 1.5 : 2;
    this.views = new Set();
    this.direct = null;
    this.glW = 0; this.glH = 0;
    this.accent = new T.Color(getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#e4ff54');
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.env = studioEnv(r);
    this.warmRT = new T.WebGLRenderTarget(4, 4);  // 只用来预编译画到离屏目标时的着色器变体
    this.glow = glowTexture();
    const cap = shell(R, HALF, -0.05, true), body = shell(R * 0.94, -HALF, 0.36, false);
    const core = new T.SphereGeometry(0.15, 16, 12); core.scale(1, 3, 1); core.translate(0, -0.5, 0);
    this.geo = { cap, body, core };
    this.mat = {
      cap: new T.MeshPhysicalMaterial({ roughness: 0.4, clearcoat: 0.65, clearcoatRoughness: 0.2 }),
      glass: this.glassMaterial(),
      core: new T.MeshBasicMaterial({ toneMapped: false }),
    };
    this.last = performance.now();
    this.slow = 0; this.frames = 0; this.span = 0; this.drewLast = false;
    this.loop = this.loop.bind(this);
    this.raf = requestAnimationFrame(this.loop);
    document.addEventListener('visibilitychange', () => {
      cancelAnimationFrame(this.raf);
      if (!document.hidden) { this.last = performance.now(); this.raf = requestAnimationFrame(this.loop); }
    });
    addEventListener('deviceorientation', (e) => {
      if (e.gamma == null) return;
      const gx = Math.max(-1, Math.min(1, e.gamma / 45)) * 26;
      for (const v of this.views) { if (Math.abs(v.world.gx - gx) > 1.5) { v.world.gx = gx; v.world.wake(); } }
    });
  }

  glassMaterial() {
    // 磨砂玻璃：能看到里面那点光。低画质下换成乳白塑料，省掉一整遍透射渲染。
    return this.low
      ? new T.MeshPhysicalMaterial({ roughness: 0.42, clearcoat: 0.5, clearcoatRoughness: 0.25, emissive: 0xfff2dd, emissiveIntensity: 0.16 })
      : new T.MeshPhysicalMaterial({ roughness: 0.3, transmission: 1, thickness: 0.6, ior: 1.38, clearcoat: 0.6, clearcoatRoughness: 0.1 });
  }

  /** 视图的种类由活动的展示样式决定：胶囊池（默认），或扭蛋机（gacha.js，由 index.js 挂到 this.Gacha 上） */
  view(host, opts) {
    const V = opts.style === 'gacha' && this.Gacha ? this.Gacha : PoolView;
    const v = new V(this, host, opts);
    this.views.add(v);
    return v;
  }
  card(host, opts) { return this.view(host, { ...opts, direct: false }); }
  room(host, opts) { const v = this.view(host, { ...opts, direct: true }); this.direct = v; host.prepend(this.canvas); return v; }

  remove(view) {
    this.views.delete(view);
    if (this.direct === view) { this.direct = null; this.canvas.remove(); }
  }

  ensureSize(w, h) {
    if (this.direct) { if (w !== this.glW || h !== this.glH) { this.glW = w; this.glH = h; this.renderer.setSize(w, h, false); } return; }
    if (w > this.glW || h > this.glH) {
      this.glW = Math.max(this.glW, w); this.glH = Math.max(this.glH, h);
      this.renderer.setSize(this.glW, this.glH, false);
    }
  }

  loop(now) {
    this.raf = requestAnimationFrame(this.loop);
    const raw = (now - this.last) / 1000;
    const dt = Math.min(0.05, raw);
    this.last = now;
    let drew = 0;
    for (const v of this.views) {
      if (this.direct && v !== this.direct) continue;
      if (v.frame(dt, now)) drew++;
    }
    // 持续掉帧就降一档：关掉透射、降低分辨率
    // 按时间窗口而不是帧数判定：真卡的时候两秒也攒不出几帧
    // 上一帧画了东西，这一帧的间隔才反映它的开销（静止时是隔几帧才画一次）
    const count = this.drewLast; this.drewLast = drew > 0;
    if (count && !this.floor && !this.lock && raw < 1.5) {
      this.frames++; this.span += raw;
      if (raw > 0.034) this.slow++;
      if (this.span >= 2 && this.frames >= 3) {
        if (this.slow > this.frames * 0.6) this.degrade();
        this.frames = 0; this.slow = 0; this.span = 0;
      }
    }
  }

  degrade() {
    const old = this.low ? null : this.mat.glass;
    if (this.low) { this.floor = true; this.maxDpr = 1; }
    else { this.low = true; this.maxDpr = 1.25; this.mat.glass = this.glassMaterial(); }
    for (const v of this.views) v.applyQuality();      // 各视图按 stage.low / stage.floor 换材质、关阴影
    old?.dispose();
  }
}

class PoolView extends PoolCore {
  constructor(stage, host, { direct, cap, fill, art = 'center', strength = 1 } = {}) {
    super({ cap: cap ?? (stage.low ? 44 : 72), fill: fill ?? (direct ? 0.29 : 0.4), roomy: direct ? 1.4 : 1 });
    this.stage = stage; this.host = host; this.direct = direct;
    this.reduced = stage.reduced;
    this.artAlign = art; this.artStrength = strength;
    this.visible = true; this.w = 0; this.h = 0; this.tick2 = 0; this.t = 0;
    this.dim = 0; this.dimTarget = 0;            // 0 正常 1 熄灯
    this.px = 0; this.py = 0; this.pxT = 0; this.pyT = 0;
    this.hero = null;
    this.shadowHold = 2; this.ticksSeen = -1; this.revSeen = -1;
    const max = this.world.max, { geo, mat } = stage;

    const scene = this.scene = new T.Scene();
    scene.environment = stage.env;
    scene.environmentIntensity = 0.75;
    this.camera = new T.PerspectiveCamera(FOV, 1.6, 1, 400);

    const mk = (g, m, shadow) => {
      const im = new T.InstancedMesh(g, m, max);
      im.count = 0; im.frustumCulled = false; im.castShadow = shadow; im.receiveShadow = true;
      im.instanceMatrix.setUsage(T.DynamicDrawUsage);
      im.setColorAt(0, c1.set(0xffffff));
      scene.add(im);
      return im;
    };
    this.capMesh = mk(geo.cap, mat.cap, true);
    this.body = mk(geo.body, mat.glass, true);
    this.ghost = mk(geo.cap, mat.glass, true);
    this.core = mk(geo.core, mat.core, false);
    this.core.receiveShadow = false;
    this.core.visible = !stage.low;

    const key = this.key = new T.DirectionalLight(0xffffff, 3.4);
    key.castShadow = !stage.floor;
    key.shadow.mapSize.set(direct && !stage.low ? 2048 : 1024, direct && !stage.low ? 2048 : 1024);
    key.shadow.bias = -0.0004; key.shadow.normalBias = 0.03; key.shadow.radius = 7; key.shadow.blurSamples = 14;
    scene.add(key, key.target);
    // 揭晓时胶囊里那盏灯一直在场（平时强度为 0）：灯的数量一变，所有材质的着色器都要重编
    this.lamp = new T.PointLight(stage.accent, 0, 0, 1.6);
    scene.add(this.lamp);

    // 背景：地面经弧形转角连到背墙（影棚无缝背景），墙上印着剩余数量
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
      if (Math.abs(nx) > 1 || Math.abs(ny) > 1) { this.world.clearPointer(); return; }
      this.pxT = nx; this.pyT = ny;
      v1.set(nx, ny, 0.5).unproject(this.camera).sub(this.camera.position).normalize();
      const o = this.camera.position, t0 = (o.z - DEPTH) / -v1.z, t1 = (o.z + DEPTH) / -v1.z;
      this.world.setPointer(o.x + v1.x * t0, o.y + v1.y * t0, o.z + v1.z * t0, o.x + v1.x * t1, o.y + v1.y * t1, o.z + v1.z * t1);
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

  /** 着色器在后台编译好再开始画：否则第一帧（以及揭晓的那一刻）会把主线程卡住几百毫秒 */
  warmup() {
    const st = this.stage, r = st.renderer, { geo, mat } = st;
    this.warming = true;
    const go = () => { if (!this.ready) { this.ready = true; this.dirty = true; this.shadowHold = 2; } };
    try {
      const targets = [this.scene];
      if (this.direct) {
        // 揭晓用的那一颗不是实例化网格，外加闪光和火花：同样的材质参数，提前编好对应的变体
        const warm = this.warm = new T.Group();
        const pts = new T.BufferGeometry(); pts.setAttribute('position', new T.BufferAttribute(new Float32Array(3), 3));
        warm.add(new T.Mesh(geo.cap, mat.cap), new T.Mesh(geo.body, mat.glass), new T.Mesh(geo.core, mat.core),
          new T.Sprite(flashMaterial(st)), new T.Points(pts, sparkMaterial(st)));
        targets.push(warm);
      }
      const jobs = targets.map((o) => r.compileAsync(o, this.camera, this.scene));
      if (!st.low) {
        // 透射那一遍先把不透明物体画到离屏目标上（线性输出、不做色调映射），是另一套变体
        const prev = r.getRenderTarget();
        r.setRenderTarget(st.warmRT);
        for (const o of targets) jobs.push(r.compileAsync(o, this.camera, this.scene));
        r.setRenderTarget(prev);
      }
      Promise.all(jobs).then(go, go);
    } catch { go(); }
    setTimeout(go, 4000);                         // 兜底：无论如何 4 秒后开始画
  }

  destroy() {
    this.dead = true;
    this.io?.disconnect(); this.ro.disconnect();
    const el = this.direct ? window : this.host;
    el.removeEventListener('pointermove', this.onMove); el.removeEventListener('pointerup', this.onLeave);
    (this.direct ? document.documentElement : this.host).removeEventListener('pointerleave', this.onLeave);
    this.stage.remove(this);
    for (const m of [this.capMesh, this.body, this.ghost, this.core]) m.dispose();
    this.cove.geometry.dispose(); this.cove.material.dispose(); this.artTex.dispose();
    this.key.shadow.map?.dispose();
    this.warm?.traverse((o) => { if (o.isSprite || o.isPoints) { o.material.dispose(); if (o.isPoints) o.geometry.dispose(); } });
    this.dropHero();
  }

  measure() {
    const b = this.host.getBoundingClientRect();
    if (b.width < 2 || b.height < 2) return;
    const dpr = Math.min(devicePixelRatio || 1, this.stage.maxDpr, this.direct ? (this.stage.low ? 1.25 : 1.75) : 2);
    const w = Math.round(b.width * dpr), h = Math.round(b.height * dpr);
    if (w === this.w && h === this.h) return;
    this.w = w; this.h = h;
    if (this.out) { this.out.width = w; this.out.height = h; }
    this.aspect = w / h;
    if (this.cfg) this.layout();
    this.dirty = true;
  }

  applyQuality() {
    const st = this.stage;
    this.key.castShadow = !st.floor;
    this.body.material = st.mat.glass; this.ghost.material = st.mat.glass; this.core.visible = !st.low;
    this.measure();
  }

  /** 相机与房间：前玻璃处的可见宽度正好是世界宽度，地面前沿落在画面底边 */
  fit() {
    const cam = this.camera, hd = DEPTH / 2, a = this.aspect;
    cam.aspect = a; cam.fov = FOV; cam.updateProjectionMatrix();
    const tanH = Math.tan(T.MathUtils.degToRad(FOV) / 2) * a;
    const d = hd + this.width / 2 / tanH;
    const place = (ty) => { cam.position.set(0, ty + d * Math.sin(PITCH), d * Math.cos(PITCH)); cam.lookAt(0, ty, 0); cam.updateMatrixWorld(); };
    let lo = 0, hi = d;
    for (let i = 0; i < 26; i++) {
      const ty = (lo + hi) / 2; place(ty);
      if (v1.set(0, 0, hd).project(cam).y > -1) lo = ty; else hi = ty;
    }
    place(lo);
    this.camHome = cam.position.clone(); this.camTarget = new T.Vector3(0, lo, 0); this.camDist = d;
    const b = this.world.bounds;
    b.hw = 1 / v1.set(1, R, hd).project(cam).x - 0.03;
    b.fillet = FILLET;
    const rayY = (ndcY, z) => { v1.set(0, ndcY, 0.5).unproject(cam).sub(cam.position); return cam.position.y + v1.y * ((z - cam.position.z) / v1.z); };
    b.top = rayY(1, 0);
    this.world.wake();

    // 背墙可见范围 -> 数字贴图的铺设范围
    const wallTop = rayY(1, -hd), wallHalf = 1 / v1.set(1, wallTop / 2, -hd).project(cam).x;
    this.wall = { half: wallHalf, top: wallTop };
    this.buildCove();
    this.drawArt();

    const k = this.key, s = k.shadow.camera, ext = Math.max(b.hw, b.top) + 3;
    k.position.set(-b.hw * 0.55, b.top * 1.5 + 6, hd + 9);
    k.target.position.set(0, b.top * 0.25, -0.5);
    s.left = -ext; s.right = ext; s.top = ext; s.bottom = -ext; s.near = 1; s.far = b.top * 3 + 40;
    s.updateProjectionMatrix();
    this.dirty = true;
    if (!this.warming) this.warmup();             // 几何体就位了，可以开始预编译着色器（不必等到第一帧）
  }

  buildCove() {
    const { half, top } = this.wall, hd = DEPTH / 2, F = FILLET, XW = half * 1.5 + 6;
    const prof = [[hd + 14, 0, 0, 1, 0]];                       // z, y, nz, ny（法线朝上/朝前）
    for (let i = 0; i <= 12; i++) { const a = (i / 12) * Math.PI / 2; prof.push([-hd + F - F * Math.sin(a), F - F * Math.cos(a), Math.sin(a), Math.cos(a)]); }
    prof.push([-hd, top + 10, 1, 0]);
    const pos = [], nor = [], uv = [], idx = [];
    prof.forEach(([z, y, nz, ny], i) => {
      for (const x of [-XW, XW]) { pos.push(x, y, z); nor.push(0, ny, nz); uv.push((x + half) / (2 * half), z > -hd + F ? 0 : y / top); }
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
    const c = this.artCanvas, W = 1536, Hh = Math.max(256, Math.min(2048, Math.round(W / ((2 * this.wall.half) / this.wall.top))));
    if (c.width !== W || c.height !== Hh) { c.width = W; c.height = Hh; }
    const g = c.getContext('2d'), s = this.artStrength;
    g.fillStyle = '#14151a'; g.fillRect(0, 0, W, Hh);
    const right = this.artAlign === 'right' && W / Hh > 1.15;
    let cx = (right ? 0.7 : 0.5) * W;
    const pool = g.createRadialGradient(W * 0.5, Hh * 0.45, 0, W * 0.5, Hh * 0.45, Math.max(W, Hh) * 0.48);
    pool.addColorStop(0, 'rgba(255,255,255,.075)'); pool.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = pool; g.fillRect(0, 0, W, Hh);
    const { big, small } = this.art;
    let fs = Hh * 0.86;
    g.fillStyle = '#000';
    g.textBaseline = 'alphabetic'; g.textAlign = 'center';
    const font = (px) => '900 extra-condensed ' + px + 'px Archivo, "Arial Narrow", sans-serif';
    g.font = font(fs);
    const maxW = W * (right ? 0.52 : 0.8);
    let tw = g.measureText(big).width;
    if (tw > maxW) { fs *= maxW / tw; g.font = font(fs); tw = maxW; }
    if (right) cx = W * 0.95 - tw / 2;
    const base = Hh * 0.1 + fs * 0.7;
    const ink = g.createLinearGradient(0, base - fs * 0.7, 0, base);
    ink.addColorStop(0, 'rgba(255,255,255,' + 0.17 * s + ')'); ink.addColorStop(1, 'rgba(255,255,255,' + 0.06 * s + ')');
    g.fillStyle = ink; g.fillText(big, cx, base);
    void small;
    this.artTex.needsUpdate = true;
    this.dirty = true;
  }

  /* ---------------- 每帧 ---------------- */
  frame(dt, now) {
    if (!this.cfg || !this.w || (!this.direct && !this.visible)) return false;
    // 房间布置好（几何体就位）之后才预编译，编好之前不画也不推进物理
    if (!this.ready) { if (!this.warming) this.warmup(); return false; }
    this.t += dt;
    const stepped = this.tick(dt);
    const hero = this.hero ? this.updateHero(dt) : false;
    this.dim += (this.dimTarget - this.dim) * Math.min(1, dt * 3.2);
    const moving = stepped > 0 && !this.world.asleep;
    const lerping = Math.abs(this.dim - this.dimTarget) > 0.002 || Math.abs(this.frost - this.frostTarget) > 0.002
      || Math.abs(this.px - this.pxT) + Math.abs(this.py - this.pyT) > 0.002;
    // 静止时只为里面那点光的呼吸降频重绘
    // 阴影只在胶囊真的动过、或房间重新布置之后重算；之后多算两帧收尾
    const w = this.world;
    if (w.ticks !== this.ticksSeen || w.rev !== this.revSeen || hero || this.dirty) { this.ticksSeen = w.ticks; this.revSeen = w.rev; this.shadowHold = 2; }
    if (!moving && !hero && !lerping && !this.dirty && !this.shadowHold && (this.reduced || ++this.tick2 % 3)) return false;
    this.dirty = false;
    this.px += (this.pxT - this.px) * Math.min(1, dt * 4); this.py += (this.pyT - this.py) * Math.min(1, dt * 4);
    const cam = this.camera;
    cam.position.set(this.camHome.x + this.px * 0.5, this.camHome.y + this.py * 0.25, this.camHome.z);
    cam.lookAt(this.camTarget);
    this.write();
    const lit = 1 - this.dim * 0.9;
    this.scene.environmentIntensity = 0.75 * lit;
    this.key.intensity = 3.4 * lit;
    this.draw();
    return true;
  }

  write() {
    const w = this.world, p = w.p, n = w.n, shells = this.shells, frost = this.frost, t = this.t;
    const a = shells ? this.ghost : this.capMesh, body = this.body, core = this.core;
    const colors = this.rev !== w.rev || Math.abs(frost - (this.frostDrawn ?? -1)) > 0.004;
    for (let k = 0; k < n; k++) {
      const o = k * 6;
      v1.set((p[o] + p[o + 3]) / 2, (p[o + 1] + p[o + 4]) / 2, (p[o + 2] + p[o + 5]) / 2);
      v2.set(p[o + 3] - p[o], p[o + 4] - p[o + 1], p[o + 5] - p[o + 2]).normalize();
      m1.compose(v1, q1.setFromUnitVectors(Y, v2), ONE);
      body.setMatrixAt(k, m1); core.setMatrixAt(k, m1);
      if (this.opened) m1.setPosition(v1.addScaledVector(v2, 0.32));
      a.setMatrixAt(k, m1);
      if (colors) {
        c1.set(PALETTE[this.colorOf[w.id[k]]]);
        if (frost > 0) c1.lerp(v2c.set(0x8c96a6), frost * 0.82);
        if (shells) { a.setColorAt(k, v2c.set(0xe9edf2)); body.setColorAt(k, v2c); }
        else { a.setColorAt(k, c1); body.setColorAt(k, v2c.set(0xffffff).lerp(c1, 0.5)); }
      }
      const glow = shells ? 0 : (2.6 + 0.9 * Math.sin(t * 1.4 + w.phase[k])) * (1 - frost) * (1 - this.dim * 0.85);
      if (this.opened) core.setColorAt(k, c1.copy(this.stage.accent).multiplyScalar(glow * 1.5));
      else core.setColorAt(k, c1.setRGB(glow, glow * 0.93, glow * 0.8));
    }
    a.count = body.count = n; core.count = shells ? 0 : n;
    (shells ? this.capMesh : this.ghost).count = 0;
    a.instanceMatrix.needsUpdate = body.instanceMatrix.needsUpdate = core.instanceMatrix.needsUpdate = true;
    core.instanceColor.needsUpdate = true;
    if (colors) { a.instanceColor.needsUpdate = body.instanceColor.needsUpdate = true; this.rev = w.rev; this.frostDrawn = frost; }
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
  shock(s = 1) { this.world.shock(s); }
  stir() { this.world.shock(0.35); }

  /** 揭晓：堆顶一颗飞到镜头前，熄灯，旋开。返回的 Promise 在打开的瞬间兑现。 */
  reveal() {
    if (this.reduced) return Promise.resolve();
    const w = this.world, st = this.stage, k = w.topSlot(0);
    const g = new T.Group();
    let color = PALETTE[0];
    if (k >= 0) {
      const o = k * 6, p = w.p;
      g.position.set((p[o] + p[o + 3]) / 2, (p[o + 1] + p[o + 4]) / 2, (p[o + 2] + p[o + 5]) / 2);
      g.quaternion.setFromUnitVectors(Y, v2.set(p[o + 3] - p[o], p[o + 4] - p[o + 1], p[o + 5] - p[o + 2]).normalize());
      color = PALETTE[this.colorOf[w.id[k]]];
      w.removeAt(k);
    } else g.position.set(0, w.bounds.top + 2, 0);
    const capM = st.mat.cap.clone(); capM.envMap = st.env; capM.envMapIntensity = 0.9; capM.color.set(color);
    const glassM = st.glassMaterial(); glassM.envMap = st.env; glassM.envMapIntensity = 0.9; glassM.color.set(0xffffff).lerp(c1.set(color), 0.5);
    const coreM = new T.MeshBasicMaterial({ toneMapped: false });
    const cap = new T.Mesh(st.geo.cap, capM), body = new T.Mesh(st.geo.body, glassM), core = new T.Mesh(st.geo.core, coreM);
    const flash = new T.Sprite(flashMaterial(st));
    const lamp = this.lamp;
    const N = 90, sp = new Float32Array(N * 3), sv = new Float32Array(N * 3);
    const sparkGeo = new T.BufferGeometry(); sparkGeo.setAttribute('position', new T.BufferAttribute(sp, 3));
    const sparks = new T.Points(sparkGeo, sparkMaterial(st));
    sparks.frustumCulled = false;
    const halves = new T.Group(); halves.add(cap, body, core);
    g.add(halves);
    this.scene.add(g, flash, sparks);
    let open;
    const done = new Promise((res) => { open = res; });
    this.hero = { g, halves, cap, body, core, flash, lamp, sparks, sp, sv, t: 0, open, opened: false, closing: -1,
      from: g.position.clone(), fromQ: g.quaternion.clone(), mats: [capM, glassM, coreM, flash.material, sparks.material, sparkGeo] };
    this.dimTarget = 1;
    return done;
  }

  updateHero(dt) {
    const hr = this.hero, cam = this.camera, st = this.stage;
    hr.t += dt;
    const t = hr.t, portrait = this.aspect < 0.9;
    // 镜头前的位置与大小：按可见范围折算，横竖屏都占差不多的比例
    const z = DEPTH / 2 + 1.4;
    const at = (nx, ny) => { v1.set(nx, ny, 0.5).unproject(cam).sub(cam.position); return v1.multiplyScalar((z - cam.position.z) / v1.z).add(cam.position).clone(); };
    const c = at(0, portrait ? 0.46 : 0.4), edge = at(1, 0), topY = at(0, 1).y;
    const visW = edge.x * 2, scale = Math.min(visW * 0.36, (topY - c.y) * 1.5, 4.2) / 2.24;

    const rise = ease.io(span(t, 0, 1.15));
    hr.g.position.lerpVectors(hr.from, c, rise);
    hr.g.position.y += Math.sin(rise * Math.PI) * 1.2;
    const lay = q1.setFromUnitVectors(Y, X);
    hr.g.quaternion.copy(hr.fromQ).slerp(lay, rise);
    hr.g.scale.setScalar(1 + (scale - 1) * rise);
    // 蓄力：越抖越亮
    const charge = span(t, 1.05, 1.7), pop = span(t, 1.7, 2.4);
    const shake = charge * (1 - span(t, 1.7, 1.8)) * 0.05;
    hr.halves.rotation.set((Math.random() - 0.5) * shake, 0, (Math.random() - 0.5) * shake);
    const k = 1.6 + charge * charge * 7 + pop * 3;
    hr.core.material.color.copy(st.accent).multiplyScalar(k).lerp(c1.setRGB(k, k, k), 0.25);
    // 打开：帽和身沿轴线分开，之后各自漂到两侧
    const o = ease.back(pop), drift = ease.out(span(t, 2.3, 4.2));
    const gap = o * 0.95 + drift * Math.max(0.4, (visW * (portrait ? 0.27 : 0.29)) / (hr.g.scale.x || 1) - 0.95);
    hr.cap.position.y = gap; hr.body.position.y = -gap; hr.core.position.y = -gap;
    const bob = Math.sin(t * 0.9) * 0.07 * drift;
    hr.cap.position.z = bob; hr.body.position.z = -bob;
    hr.cap.rotation.set(Math.sin(t * 0.5) * 0.25 * drift, 0, Math.cos(t * 0.4) * 0.18 * drift);
    hr.body.rotation.set(Math.cos(t * 0.45) * 0.22 * drift, 0, Math.sin(t * 0.5 + 1) * 0.2 * drift);
    hr.core.rotation.copy(hr.body.rotation);
    hr.flash.position.copy(hr.g.position); hr.flash.position.z += 0.2;
    const fl = span(t, 1.66, 1.78) * (1 - span(t, 1.78, 2.35));
    hr.flash.material.opacity = fl * 0.9; hr.flash.scale.setScalar(2 + ease.out(span(t, 1.66, 2.35)) * visW * 0.5);
    hr.lamp.position.copy(hr.g.position);
    hr.lamp.intensity = (charge * 6 + pop * 20) * (1 - span(t, 2.2, 4.5) * 0.65);
    if (pop > 0) {
      const { sp, sv } = hr, n = sp.length / 3;
      if (!hr.opened) {
        hr.opened = true;
        for (let i = 0; i < n; i++) {
          const a = Math.random() * 6.283, e = (Math.random() - 0.5) * 2.2, v = 3 + Math.random() * 9;
          sp[i * 3] = hr.g.position.x; sp[i * 3 + 1] = hr.g.position.y; sp[i * 3 + 2] = hr.g.position.z;
          sv[i * 3] = Math.cos(a) * Math.cos(e) * v; sv[i * 3 + 1] = Math.sin(e) * v + 1; sv[i * 3 + 2] = Math.sin(a) * Math.cos(e) * v * 0.4;
        }
        hr.open();
      }
      for (let i = 0; i < n * 3; i++) { sp[i] += sv[i] * dt; sv[i] *= 1 - dt * 1.9; }
      hr.sparks.geometry.attributes.position.needsUpdate = true;
      hr.sparks.material.opacity = (1 - span(t, 1.9, 3.6)) * 0.9;
    }
    if (hr.closing >= 0) {          // 收场：两半向上飞走
      hr.closing += dt;
      const u = ease.io(span(hr.closing, 0, 0.9));
      hr.g.position.y += u * u * (topY - c.y + 5) ;
      hr.lamp.intensity *= 1 - u;
      if (hr.closing > 0.95) { this.dropHero(); return true; }
    }
    return true;
  }

  endReveal() {
    this.dimTarget = 0;
    if (this.hero && this.hero.closing < 0) this.hero.closing = 0;
  }

  dropHero() {
    const hr = this.hero;
    if (!hr) return;
    this.scene.remove(hr.g, hr.flash, hr.sparks);
    hr.lamp.intensity = 0;
    for (const m of hr.mats) m.dispose();
    hr.open();
    this.hero = null; this.dirty = true;
  }
}
const v2c = new T.Color();
export const flashMaterial = (st) => new T.SpriteMaterial({ map: st.glow, color: st.accent, blending: T.AdditiveBlending, depthWrite: false, depthTest: false, transparent: true, opacity: 0 });
export const sparkMaterial = (st) => new T.PointsMaterial({ map: st.glow, color: st.accent, size: 0.28, transparent: true, opacity: 0, blending: T.AdditiveBlending, depthWrite: false });

export function createStage(opts) { return new Stage(opts); }
