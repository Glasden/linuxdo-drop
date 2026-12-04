// 没有 WebGL（或只有软件渲染）时的 2D 降级：同一份物理，胶囊画成扁平的两色圆头线段，扭蛋机画成正面的平面图。
import { R } from './physics.js';
import { RB } from './gacha-physics.js';
import { PALETTE } from './palette.js';
import { PoolCore } from './core.js';
import { GachaCore } from './gacha-core.js';
import { domeAxis } from './gacha-floor.js';

const font = (px) => '900 extra-condensed ' + px + 'px Archivo, "Arial Narrow", sans-serif';

class FlatView extends PoolCore {
  constructor(host, { direct, art = 'center' } = {}) {
    super({ cap: 36, fill: direct ? 0.29 : 0.4, roomy: direct ? 1.4 : 1 });
    this.host = host; this.direct = direct; this.artAlign = art;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.out = host.querySelector('canvas') || host.appendChild(document.createElement('canvas'));
    this.ctx = this.out.getContext('2d');
    this.ro = new ResizeObserver(() => this.measure());
    this.ro.observe(host);
    this.measure();
    document.fonts?.ready.then(() => { this.dirty = true; });
    this.last = performance.now();
    const loop = (now) => {
      if (this.dead) return;
      this.raf = requestAnimationFrame(loop);
      const dt = Math.min(0.05, (now - this.last) / 1000);
      this.last = now;
      if (!this.cfg || document.hidden) return;
      if (this.tick(dt) || this.dirty) { this.dirty = false; this.draw(); }
    };
    this.raf = requestAnimationFrame(loop);
  }

  set(cfg) { const r = super.set(cfg); this.dirty = true; return r; }

  measure() {
    const b = this.host.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
    if (b.width < 2) return;
    this.out.width = Math.round(b.width * dpr); this.out.height = Math.round(b.height * dpr);
    this.aspect = b.width / b.height;
    if (this.cfg) this.layout();
    this.dirty = true;
  }

  fit() { this.world.bounds.top = this.width / this.aspect; this.world.bounds.fillet = R + 0.01; this.dirty = true; }

  draw() {
    const g = this.ctx, w = this.world, p = w.p, W = this.out.width, Hh = this.out.height, s = W / this.width;
    g.clearRect(0, 0, W, Hh);
    // 全屏房间里没有卡片上的那行大字，剩余数量直接印在背景上
    if (this.direct) {
      const big = this.art.big, right = this.artAlign === 'right' && W / Hh > 1.15;
      let fs = Hh * 0.62;
      g.font = font(fs); g.textBaseline = 'alphabetic'; g.textAlign = 'center';
      const maxW = W * (right ? 0.46 : 0.8);
      let tw = g.measureText(big).width;
      if (tw > maxW) { fs *= maxW / tw; g.font = font(fs); tw = maxW; }
      g.fillStyle = 'rgba(241,240,235,.055)';
      g.fillText(big, right ? W * 0.96 - tw / 2 : W / 2, Hh * 0.1 + fs * 0.74);
    }
    const line = (x1, y1, x2, y2) => { g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); };
    const order = Array.from({ length: w.n }, (_, k) => k).sort((a, b) => p[a * 6 + 2] + p[a * 6 + 5] - p[b * 6 + 2] - p[b * 6 + 5]);
    const X = (x) => W / 2 + x * s, Yy = (y) => Hh - y * s, body = 2 * R * s;
    g.lineCap = 'round';
    for (const k of order) {
      const o = k * 6, ax = X(p[o]), ay = Yy(p[o + 1]), bx = X(p[o + 3]), by = Yy(p[o + 4]), mx = (ax + bx) / 2, my = (ay + by) / 2;
      // 一圈暗边把叠在一起的胶囊分开
      g.lineWidth = body + Math.max(2, body * 0.06); g.strokeStyle = 'rgba(8,9,11,.55)'; line(ax, ay, bx, by);
      g.lineWidth = body;
      g.strokeStyle = this.shells ? '#24262c' : '#deddd5'; line(ax, ay, bx, by);
      if (!this.shells) {
        g.strokeStyle = this.frost > 0.5 ? '#8c96a6' : PALETTE[this.colorOf[w.id[k]]];
        line(mx, my, bx, by);
        g.lineCap = 'butt'; line(mx, my, mx + (bx - mx) * 0.3, my + (by - my) * 0.3); g.lineCap = 'round';
      }
      // 朝上一侧的一道高光
      const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
      let nx = -dy / len, ny = dx / len;
      if (ny > 0 || (ny === 0 && nx > 0)) { nx = -nx; ny = -ny; }
      const off = body * 0.28;
      g.lineWidth = body * 0.1; g.strokeStyle = this.shells ? 'rgba(255,255,255,.14)' : 'rgba(255,255,255,.34)';
      line(ax + nx * off + dx * 0.06, ay + ny * off + dy * 0.06, bx + nx * off - dx * 0.06, by + ny * off - dy * 0.06);
    }
  }

  shock(s = 1) { this.world.shock(s); }
  stir() { this.world.shock(0.35); }
  reveal() { return Promise.resolve(); }
  endReveal() {}
  destroy() { this.dead = true; cancelAnimationFrame(this.raf); this.ro.disconnect(); }
}

const ACCENT = () => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#e4ff54';
// 地上的空壳略微俯视着画（机器本身是正面图）：越靠前越低、越大
const PITCH = 0.14, COSP = Math.cos(PITCH), SINP = Math.sin(PITCH);
const mix = (a, b, t) => {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16), ch = (s) => Math.round(((pa >> s) & 255) * (1 - t) + ((pb >> s) & 255) * t);
  return '#' + ((1 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).slice(1);
};

class FlatGacha extends GachaCore {
  constructor(host, { direct, art = 'center', text } = {}) {
    super({ cap: 30 });
    this.host = host; this.direct = direct; this.artAlign = art;
    if (direct) this.watchText(text);
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.accent = ACCENT();
    this.out = host.querySelector('canvas') || host.appendChild(document.createElement('canvas'));
    this.ctx = this.out.getContext('2d');
    this.ro = new ResizeObserver(() => this.measure());
    this.ro.observe(host);
    this.measure();
    document.fonts?.ready.then(() => { this.dirty = true; });
    this.last = performance.now();
    this.t = 0;
    const loop = (now) => {
      if (this.dead) return;
      this.raf = requestAnimationFrame(loop);
      const dt = Math.min(0.05, (now - this.last) / 1000);
      this.last = now;
      if (!this.cfg || !this.dims || document.hidden) return;
      this.t += dt;
      const anim = this.animating;
      if (this.tick(dt) || anim || this.dirty) { this.dirty = false; this.draw(); }
    };
    this.raf = requestAnimationFrame(loop);
  }

  set(cfg) { super.set(cfg); this.dirty = true; }
  layout() { this.fit(); }

  measure() {
    const b = this.host.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
    if (b.width < 2) return;
    this.out.width = Math.round(b.width * dpr); this.out.height = Math.round(b.height * dpr);
    this.aspect = b.width / b.height; this.dpr = dpr;
    if (this.dims) this.fit();
    this.dirty = true;
  }

  /** 和 WebGL 版同样的构图：卡片里居中，活动页里避开文字（见 roomSpot） */
  fit() {
    const W = this.out.width, Hh = this.out.height, d = this.dims, a = W / Hh, portrait = a < 0.9;
    const spot = this.spot(W / this.dpr, Hh / this.dpr);
    if (spot) {
      this.s = (spot.fH * Hh) / d.height;
      this.cx = spot.cx * this.dpr;
      this.floor = spot.bottom * this.dpr;
      this.dirty = true;
      return;
    }
    let fH, fW, sx = 0, sy;
    if (!this.direct) { fH = 0.8; fW = 0.86; sy = 0.02; }
    else { fH = portrait ? 0.4 : 0.52; fW = 0.8; sy = -1 + 0.07 + fH; }
    const s = this.s = Math.min((fH * Hh) / d.height, (fW * W) / d.width);
    this.cx = W / 2 + (sx * W) / 2;
    this.floor = Hh / 2 - (sy * Hh) / 2 + (d.height * s) / 2;
    this.dirty = true;
  }

  draw() {
    const g = this.ctx, W = this.out.width, Hh = this.out.height, d = this.dims, s = this.s, w = this.world;
    const shake = this.rattle * this.rattle, cx = this.cx + Math.sin(this.t * 61) * 0.035 * s * shake;
    const X = (x) => cx + x * s, Y = (y) => this.floor - y * s;
    const frost = this.frost;
    g.clearRect(0, 0, W, Hh);
    const rr = (x, y, w2, h2, r) => { g.beginPath(); g.roundRect(x, y, w2, h2, r); };
    if (this.direct) {           // 全屏房间里没有卡片上的那行大字，剩余数量直接印在背景上
      let fs = d.Go * 2.5 * s / 0.72;
      g.font = '900 extra-condensed ' + fs + 'px Archivo, "Arial Narrow", sans-serif';
      const tw = g.measureText(this.art.big).width;
      if (tw > W * 0.9) { fs *= (W * 0.9) / tw; g.font = '900 extra-condensed ' + fs + 'px Archivo, "Arial Narrow", sans-serif'; }
      g.fillStyle = 'rgba(241,240,235,.055)'; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
      g.fillText(this.art.big, cx, Y(d.Cy) + fs * 0.36);
    }
    // 地上的影子
    const sh = g.createRadialGradient(cx, Y(0), 0, cx, Y(0), (d.Rb + 0.9) * s);
    sh.addColorStop(0, 'rgba(0,0,0,.45)'); sh.addColorStop(1, 'rgba(0,0,0,0)');
    g.save(); g.translate(cx, Y(0)); g.scale(1, 0.16); g.translate(-cx, -Y(0));
    g.fillStyle = sh; g.beginPath(); g.arc(cx, Y(0), (d.Rb + 0.9) * s, 0, 6.283); g.fill(); g.restore();
    // 地上的空壳：机器后面那一侧的先画（会被机身挡住），前面的最后画
    const halves = this.floorHalves(cx, s);
    for (const h of halves) this.drawShadow(h);
    for (const h of halves) if (h.z < 0) this.drawHalf(h);
    // 托、底座（圆柱的正面：左右两边压暗）、金属圈
    g.fillStyle = '#1c1d22'; rr(X(-d.Rb - 0.12), Y(d.plinth), (d.Rb + 0.12) * 2 * s, d.plinth * s, 0.05 * s); g.fill();
    const bone = mix('#d8d4ca', PALETTE[this.tint], 0.24);
    const side = g.createLinearGradient(X(-d.Rb), 0, X(d.Rb), 0);
    side.addColorStop(0, 'rgba(0,0,0,.42)'); side.addColorStop(0.35, 'rgba(0,0,0,0)'); side.addColorStop(0.7, 'rgba(0,0,0,.08)'); side.addColorStop(1, 'rgba(0,0,0,.5)');
    rr(X(-d.Rb), Y(d.Hb), d.Rb * 2 * s, (d.Hb - d.plinth) * s, [0.5 * s, 0.5 * s, 0, 0]);
    g.fillStyle = bone; g.fill(); g.fillStyle = side; g.fill();
    // 金属圈：球仓坐在圈里，所以圈的前半挡住球仓下沿和沉在底下的扭蛋。机器是正面图，只有这道圈带一点
    // 俯视（同地上空壳的 PITCH），看得见圈顶的一圈环面：后半在玻璃后面先画，前半和正面等球仓画完再盖上去（同 src/card.ts）
    const Lt = Y(d.Hb + d.hc), Lb = Y(d.Hb), RO = d.ro * s, RI = (d.ri - 0.02) * s, eo = RO * SINP, ei = RI * SINP;
    const px = (v) => Math.max(1, (v * s) / 60);              // 卡片 SVG 里的线宽（720 宽的画布上 s≈60）换算过来
    const lip = (y, rx, ry, front) => { g.beginPath(); g.ellipse(cx, y, rx, ry, 0, Math.PI, 0, front); };
    const hgrad = (stops) => { const gr = g.createLinearGradient(cx - RO, 0, cx + RO, 0); for (const [o, c] of stops) gr.addColorStop(o, c); return gr; };
    const vgrad = (y0, y1, stops) => { const gr = g.createLinearGradient(0, y0, 0, y1); for (const [o, c] of stops) gr.addColorStop(o, c); return gr; };
    const metal = hgrad([[0, '#6d7078'], [0.3, '#e3e5ea'], [0.55, '#9a9da5'], [1, '#55585f']]);
    const metalTop = hgrad([[0, '#8a8d95'], [0.32, '#f4f5f8'], [0.6, '#b8bbc2'], [1, '#74777e']]);
    // 圈在机身顶上压出的一道影子
    const ay = Lb + eo * 0.7, arx = RO * 1.1, ary = eo + 0.12 * s, ao = g.createRadialGradient(cx, ay, 0, cx, ay, arx);
    ao.addColorStop(0, 'rgba(0,0,0,.5)'); ao.addColorStop(1, 'rgba(0,0,0,0)');
    g.save(); g.translate(cx, ay); g.scale(1, ary / arx); g.translate(-cx, -ay);
    g.fillStyle = ao; g.beginPath(); g.arc(cx, ay, arx, 0, 6.283); g.fill(); g.restore();
    g.fillStyle = metalTop; g.beginPath(); g.ellipse(cx, Lt, RO, eo, 0, 0, 6.283); g.fill();
    g.fillStyle = vgrad(Lt - ei, Lt + ei, [[0, '#34363d'], [0.55, '#0b0c0f'], [1, '#050506']]);
    g.beginPath(); g.ellipse(cx, Lt, RI, ei, 0, 0, 6.283); g.fill();
    g.lineWidth = px(1.5);
    g.strokeStyle = 'rgba(255,255,255,.2)'; lip(Lt, RO, eo, false); g.stroke();
    g.strokeStyle = 'rgba(255,255,255,.14)'; lip(Lt, RI, ei, false); g.stroke();
    // 圈里那截玻璃的底，隐约反一道光
    g.strokeStyle = 'rgba(255,255,255,.1)'; g.lineWidth = Math.max(1, 0.05 * s); g.lineCap = 'round';
    lip(Lt - ei * 0.2, RI * 0.82, ei * 0.82, true); g.stroke();
    // 球仓：先画扭蛋，再盖上玻璃的边和高光
    const gx = X(0), gy = Y(d.Cy), Gr = d.Go * s;
    g.fillStyle = frost > 0.5 ? 'rgba(200,210,225,.12)' : 'rgba(255,255,255,.035)';
    g.beginPath(); g.arc(gx, gy, Gr, 0, 6.283); g.fill();
    const p = w.p, r = w.rot, order = [];
    for (let k = 0; k < w.n; k++) if (!(w.delay[k] > 0)) order.push(k);
    order.sort((a, b) => p[a * 3 + 2] - p[b * 3 + 2]);
    const br = RB * s;
    for (const k of order) {
      const o = k * 3, i = k * 4, bx = gx + p[o] * s, by = gy - p[o + 1] * s;
      // 帽的朝向：局部 +Y 轴转到世界里
      const qx = r[i], qy = r[i + 1], qz = r[i + 2], qw = r[i + 3];
      const ux = 2 * (qx * qy - qw * qz), uy = 1 - 2 * (qx * qx + qz * qz), uz = 2 * (qy * qz + qw * qx);
      const phi = Math.atan2(-uy, ux);
      g.beginPath(); g.arc(bx, by, br, 0, 6.283);
      const col = frost > 0.5 ? '#8c96a6' : PALETTE[this.colorOf[w.id[k]]];
      g.fillStyle = mix('#f3f1ea', col, 0.22); g.fill();
      // 帽：靠帽那一侧的半圆，接缝是一个随朝向压扁的椭圆
      g.beginPath();
      g.arc(bx, by, br, phi - Math.PI / 2, phi + Math.PI / 2);
      g.ellipse(bx, by, br * Math.abs(uz), br, phi, Math.PI / 2, -Math.PI / 2, uz < 0);
      g.fillStyle = col; g.fill();
      g.beginPath(); g.arc(bx, by, br, 0, 6.283);
      g.strokeStyle = 'rgba(8,9,11,.5)'; g.lineWidth = Math.max(1, br * 0.07); g.stroke();
      g.fillStyle = 'rgba(255,255,255,.35)';
      g.beginPath(); g.arc(bx - br * 0.35, by - br * 0.38, br * 0.16, 0, 6.283); g.fill();
    }
    // 球仓沉进金属圈的那一截暗下去
    g.save(); g.beginPath(); g.arc(gx, gy, Gr, 0, 6.283); g.clip();
    g.fillStyle = vgrad(Lt - 0.7 * s, Lt, [[0, 'rgba(5,6,8,0)'], [1, 'rgba(5,6,8,.24)']]);
    g.fillRect(gx - Gr, Lt - 0.7 * s, Gr * 2, 0.7 * s + ei + 2);
    g.restore();
    g.lineWidth = Math.max(1, s * 0.04); g.strokeStyle = 'rgba(255,255,255,.22)';
    g.beginPath(); g.arc(gx, gy, Gr, 0, 6.283); g.stroke();
    g.lineWidth = Math.max(2, s * 0.12); g.strokeStyle = 'rgba(255,255,255,' + (0.3 + frost * 0.2) + ')'; g.lineCap = 'round';
    g.beginPath(); g.arc(gx, gy, Gr * 0.86, Math.PI * 1.08, Math.PI * 1.36); g.stroke();
    // 金属圈的前半：正面 + 圈顶环面的前一半，盖住球仓下沿
    g.beginPath(); g.moveTo(cx - RO, Lt); g.lineTo(cx - RO, Lb);
    g.ellipse(cx, Lb, RO, eo, 0, Math.PI, 0, true); g.lineTo(cx + RO, Lt);
    g.ellipse(cx, Lt, RO, eo, 0, 0, Math.PI, false); g.closePath();
    g.fillStyle = metal; g.fill();
    g.fillStyle = vgrad(Lt, Lb + eo, [[0, 'rgba(255,255,255,.22)'], [0.22, 'rgba(255,255,255,0)'], [0.6, 'rgba(0,0,0,0)'], [1, 'rgba(0,0,0,.34)']]); g.fill();
    g.beginPath(); g.ellipse(cx, Lt, RO, eo, 0, Math.PI, 0, true); g.lineTo(cx + RI, Lt);
    g.ellipse(cx, Lt, RI, ei, 0, 0, Math.PI, false); g.closePath();
    g.fillStyle = metalTop; g.fill();
    g.lineWidth = px(2.5); g.strokeStyle = 'rgba(8,9,11,.75)'; lip(Lt, RI, ei, true); g.stroke();
    g.lineWidth = px(2); g.strokeStyle = 'rgba(255,255,255,.6)'; lip(Lt, RO, eo, true); g.stroke();
    g.strokeStyle = 'rgba(8,9,11,.5)'; lip(Lb, RO, eo, true); g.stroke();
    // 顶盖
    g.fillStyle = '#1c1d22'; rr(X(-0.56), Y(d.Cy + d.Go + 0.14), 1.12 * s, 0.3 * s, 0.1 * s); g.fill();
    g.lineWidth = px(2); g.strokeStyle = 'rgba(255,255,255,.16)';
    g.beginPath(); g.moveTo(X(-0.44), Y(d.Cy + d.Go + 0.14) + px(1.5)); g.lineTo(X(0.44), Y(d.Cy + d.Go + 0.14) + px(1.5)); g.stroke();
    // 旋钮
    const ky = Y(d.crankY);
    g.fillStyle = '#1c1d22'; g.beginPath(); g.arc(gx, ky, 0.76 * s, 0, 6.283); g.fill();
    g.fillStyle = bone; g.beginPath(); g.arc(gx, ky, 0.6 * s, 0, 6.283); g.fill();
    g.save(); g.translate(gx, ky); g.rotate(this.crank);
    g.strokeStyle = '#1c1d22'; g.lineWidth = 0.3 * s; g.lineCap = 'round';
    g.beginPath(); g.moveTo(-0.41 * s, 0); g.lineTo(0.41 * s, 0); g.stroke();
    g.fillStyle = this.accent; g.beginPath(); g.arc(0.42 * s, 0, 0.085 * s, 0, 6.283); g.fill();
    g.restore();
    // 投币口
    g.fillStyle = '#1c1d22'; rr(X(1.1), Y(d.crankY + 0.37), 0.2 * s, 0.66 * s, 0.1 * s); g.fill();
    g.globalAlpha = 0.55 + this.slot * 0.45 - frost * 0.4;
    g.fillStyle = this.accent; rr(X(1.183), Y(d.crankY + 0.23), 0.034 * s, 0.38 * s, 0.017 * s); g.fill();
    g.globalAlpha = 1;
    // 出蛋口与托盘
    const mw = d.mouthW, mh = d.mouthH;
    g.fillStyle = '#1c1d22'; rr(X(-mw / 2 - 0.11), Y(d.mouthY + mh / 2 + 0.11), (mw + 0.22) * s, (mh + 0.22) * s, 0.28 * s); g.fill();
    g.fillStyle = '#060608'; rr(X(-mw / 2), Y(d.mouthY + mh / 2), mw * s, mh * s, 0.2 * s); g.fill();
    g.fillStyle = 'rgba(42,44,51,.75)'; rr(X(-mw / 2 + 0.04), Y(d.mouthY + mh / 2 - 0.04), (mw - 0.08) * s, (mh - 0.1) * s, 0.16 * s); g.fill();
    g.fillStyle = '#26272d'; rr(X(-mw / 2 - 0.07), Y(d.mouthY - mh / 2 + 0.06), (mw + 0.14) * s, 0.24 * s, 0.1 * s); g.fill();
    for (const h of halves) if (h.z >= 0) this.drawHalf(h);
  }

  /** 地上每半颗壳投到画面上的位置、大小、朝向，按远近排好 */
  floorHalves(cx, s) {
    const out = [];
    for (const it of this.ground.items) {
      if (it.hidden) continue;
      it.halves.forEach((h, k) => {
        if (!(h.s > 0.01)) return;
        const [x, y, z] = h.p, p = 1 + z * 0.035;
        const r = (k ? 0.46 : 0.5) * s * p * h.s;
        out.push({
          z, k, r, color: it.color, u: domeAxis(h.q, k === 1),
          x: cx + x * s, y: this.floor - (y * COSP - z * SINP) * s,
          gy: this.floor + z * SINP * s, lift: y,
        });
      });
    }
    return out.sort((a, b) => a.z - b.z);
  }

  drawShadow(h) {
    const g = this.ctx, a = Math.max(0, 0.42 - h.lift * 0.25);
    if (a <= 0) return;
    g.fillStyle = 'rgba(0,0,0,' + a + ')';
    g.beginPath(); g.ellipse(h.x, h.gy, h.r * 1.05, h.r * 0.2, 0, 0, 6.283); g.fill();
  }

  /**
   * 半颗壳的正面：顶那一侧是半个圆，口那一侧是口沿压扁成的半个椭圆；
   * 口朝着看的人时，口沿整圈都看得见，里面画暗一点。
   */
  drawHalf(h) {
    const g = this.ctx, [ux, uy0, uz0] = h.u, uy = uy0 * COSP - uz0 * SINP, uz = uy0 * SINP + uz0 * COSP;
    const phi = Math.atan2(-uy, ux), e = Math.max(0.001, Math.abs(uz)), col = PALETTE[h.color];
    const fill = h.k ? mix('#f3f1ea', col, 0.22) : col;
    g.beginPath();
    g.arc(h.x, h.y, h.r, phi - Math.PI / 2, phi + Math.PI / 2);
    g.ellipse(h.x, h.y, h.r * e, h.r, phi, Math.PI / 2, Math.PI * 1.5);
    g.closePath();
    g.fillStyle = fill; g.fill();
    const sh = g.createLinearGradient(0, h.y - h.r, 0, h.y + h.r);          // 上亮下暗，有点体积感
    sh.addColorStop(0, 'rgba(255,255,255,.16)'); sh.addColorStop(0.55, 'rgba(255,255,255,0)'); sh.addColorStop(1, 'rgba(0,0,0,.3)');
    g.fillStyle = sh; g.fill();
    g.strokeStyle = 'rgba(8,9,11,.5)'; g.lineWidth = Math.max(1, h.r * 0.07); g.stroke();
    if (uz < 0) {
      g.beginPath(); g.ellipse(h.x, h.y, h.r * e, h.r, phi, 0, 6.283);
      g.fillStyle = mix(fill, '#08090b', 0.26); g.fill();
      g.strokeStyle = 'rgba(255,255,255,.28)'; g.lineWidth = Math.max(1, h.r * 0.05); g.stroke();
    } else {
      g.fillStyle = 'rgba(255,255,255,.3)';
      g.beginPath(); g.arc(h.x - h.r * 0.35, h.y - h.r * 0.38, h.r * 0.14, 0, 6.283); g.fill();
    }
  }

  reveal() {
    // 2D 没有揭晓动画：转一圈，底部那颗漏下去、空壳从出蛋口滚到地上，然后直接出结果
    this.turn(Math.PI * 2, 0.9);
    const id = this.world.take();
    if (id >= 0) this.ground.eject(this.colorOf[id], 0.45);
    return Promise.resolve();
  }
  endReveal() {}
  destroy() { this.dead = true; cancelAnimationFrame(this.raf); this.ro.disconnect(); this.unwatchText(); }
}

export function createFlat() {
  const make = (host, opts, direct) => (opts?.style === 'gacha' ? new FlatGacha(host, { ...opts, direct }) : new FlatView(host, { ...opts, direct }));
  return { is3d: false, card: (host, opts) => make(host, opts, false), room: (host, opts) => make(host, opts, true) };
}
