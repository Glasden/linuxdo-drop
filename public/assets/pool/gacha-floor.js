// 扭蛋机脚下的空壳：每被领走一颗，拆开的两半（帽和身）就散落到机器脚下的地上。
// 地上最多 FLOOR_CAP 个，满了再来新的，就把最早的那个收走、让出位置。
// 纯计算（落点、静止姿势、飞出去的轨迹），不依赖渲染：WebGL 和 2D 降级共用。
// 论坛卡片（src/card.ts）照抄了 floorSpots / pose，改这里的落点算法时一起改。
import { RB } from './gacha-physics.js';
import { seeded } from './physics.js';
import { PALETTE } from './palette.js';

export const FLOOR_CAP = 10;
const CAP_R = RB, BODY_R = RB * 0.92;
const LEAVE = 0.45;                       // 被收走：缩没的时长（秒）
const ROLL = 0.38, FALL = 0.15;           // 出蛋：从出蛋口滚到托盘边缘、再掉到地上

const sat = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
const span = (t, a, b) => sat((t - a) / (b - a));
const out3 = (t) => 1 - (1 - t) ** 3;
const io3 = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/* ---------------- 四元数（xyzw，与 three.js 相同的乘法约定：a·b 先转 b 再转 a） ---------------- */
function qmul(a, b, o = [0, 0, 0, 1]) {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3], bx = b[0], by = b[1], bz = b[2], bw = b[3];
  o[0] = aw * bx + ax * bw + ay * bz - az * by;
  o[1] = aw * by - ax * bz + ay * bw + az * bx;
  o[2] = aw * bz + ax * by - ay * bx + az * bw;
  o[3] = aw * bw - ax * bx - ay * by - az * bz;
  return o;
}
const qaxis = (x, y, z, a) => { const s = Math.sin(a / 2); return [x * s, y * s, z * s, Math.cos(a / 2)]; };
function qslerp(a, b, t, o) {
  let bx = b[0], by = b[1], bz = b[2], bw = b[3], c = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (c < 0) { c = -c; bx = -bx; by = -by; bz = -bz; bw = -bw; }
  let k0 = 1 - t, k1 = t;
  if (c < 0.9995) { const th = Math.acos(c), s = Math.sin(th); k0 = Math.sin((1 - t) * th) / s; k1 = Math.sin(t * th) / s; }
  o[0] = a[0] * k0 + bx * k1; o[1] = a[1] * k0 + by * k1; o[2] = a[2] * k0 + bz * k1; o[3] = a[3] * k0 + bw * k1;
  const l = 1 / Math.hypot(o[0], o[1], o[2], o[3]);
  o[0] *= l; o[1] *= l; o[2] *= l; o[3] *= l;
  return o;
}
function qrandom(rand = Math.random) {         // 均匀随机朝向（Shoemake）
  const u1 = rand(), u2 = rand() * 6.2832, u3 = rand() * 6.2832, a = Math.sqrt(1 - u1), b = Math.sqrt(u1);
  return [a * Math.sin(u2), a * Math.cos(u2), b * Math.sin(u3), b * Math.cos(u3)];
}
/** 半颗壳的"顶"朝哪（世界坐标）：帽是局部 +Y，身是局部 -Y */
export function domeAxis(q, body) {
  const x = q[0], y = q[1], z = q[2], w = q[3], s = body ? -1 : 1;
  return [s * 2 * (x * y - w * z), s * (1 - 2 * (x * x + z * z)), s * 2 * (y * z + w * x)];
}

/* ---------------- 落点与姿势 ---------------- */
/**
 * 半颗壳躺在地上的姿势。帽：一半扣着（顶朝上，口沿着地）、一半仰着；身：多数仰着（像个碗）。
 * 仰着的贴着球面着地，可以歪一点，球心高度不变；扣着的平放在口沿上。
 */
function pose(rand, body) {
  const flip = rand() < (body ? 0.28 : 0.5);
  const bowl = body ? !flip : flip;
  const yaw = rand() * 6.2832, tilt = bowl ? 0.12 + rand() * 0.38 : 0, ta = rand() * 6.2832;
  const y = body ? (bowl ? BODY_R : 0.12) : (bowl ? CAP_R : 0.07);
  const q = qmul(qaxis(0, 1, 0, yaw), qmul(qaxis(Math.cos(ta), 0, Math.sin(ta), tilt), flip ? [1, 0, 0, 0] : [0, 0, 0, 1]));
  return { y, q };
}

/**
 * 每个格子里一个空壳的两半放在哪（球仓正下方为原点，+z 朝镜头）。同一个活动每次都一样。
 * 绕着底座、偏前方和两侧（正后方看不见），从里往外填：每个格子随机试几组合法的位置，取离机器最近的；
 * 前四个左右交替。让开出蛋口前面的托盘，两半之间、和别的壳之间都不相交，也不跑出画面。
 */
export function floorSpots(seed, d) {
  const rand = seeded(seed + '#floor'), near = d.Rb + 0.72, trayW = d.mouthW / 2 + 0.6, trayZ = d.Rb + 1.05;
  const xMax = d.Rb + 3.4, zMin = -2.6, zMax = d.Rb + 1.6;   // 竖屏时机器下面只剩一小条地面，别往前铺太远
  const placed = [], spots = [];
  const free = (x, z, r) => {
    if (Math.hypot(x, z) < near || Math.abs(Math.atan2(x, z)) > 2 || Math.abs(x) > xMax || z > zMax) return false;
    if (z > 0 && z < trayZ && Math.abs(x) < trayW) return false;
    for (const p of placed) if ((x - p[0]) ** 2 + (z - p[1]) ** 2 < (r + p[2] + 0.03) ** 2) return false;
    return true;
  };
  for (let i = 0; i < FLOOR_CAP; i++) {
    const side = i < 4 ? (i & 1 ? -1 : 1) : 0;
    let best = null, score = Infinity, found = 0;
    for (let a = 0; a < 1500 && found < 6; a++) {
      const bx = side ? side * rand() * xMax : (rand() * 2 - 1) * xMax, bz = zMin + rand() * (zMax - zMin);
      if (!free(bx, bz, BODY_R)) continue;
      const t = rand() * 6.2832, gap = 1.0 + rand() * 0.45;
      const cx = bx + Math.cos(t) * gap, cz = bz + Math.sin(t) * gap;
      if (!free(cx, cz, CAP_R)) continue;
      found++;
      const sc = Math.hypot(bx, bz) + Math.hypot(cx, cz) * 0.6 + rand() * 1.2;
      if (sc < score) { score = sc; best = [bx, bz, cx, cz]; }
    }
    if (!best) {                            // 挤不下了：放到画面边上
      const x = (i & 1 ? -1 : 1) * (xMax + 0.6 + i * 0.3);
      best = [x, 0.5, x + 0.6, 1.4];
    }
    const s = { cap: { x: best[2], z: best[3], ...pose(rand, false) }, body: { x: best[0], z: best[1], ...pose(rand, true) } };
    placed.push([s.body.x, s.body.z, BODY_R], [s.cap.x, s.cap.z, CAP_R]);
    spots.push(s);
  }
  return spots;
}

/* ---------------- 地上的空壳 ---------------- */
const restHalf = (r) => ({ p: [r.x, r.y, r.z], q: r.q.slice(), s: 1, rest: r, f: null });

export class ShellFloor {
  constructor() {
    this.items = [];          // { slot, color, kind: 'rest'|'eject'|'fly', t, hidden, halves: [帽, 身], leave }
    this.spots = [];
    this.seq = 0;             // 一共落过多少个（决定下一个占哪个格子）
    this.dims = null;
    this.reduced = false;
    this.rev = 0;             // 增删、显隐变了就加一（渲染层据此重写颜色）
    this.flap = 0;            // 出蛋口挡板被顶开的程度 0..1
    this.busy = false;
  }

  /** 换了一台机器：重新算落点，直接摆好已经领走的那些（最多 FLOOR_CAP 个） */
  reset(seed, dims, spent) {
    this.dims = dims; this.spots = floorSpots(String(seed), dims); this.items = []; this.rev++;
    const rand = seeded(seed + '#shells'), n = Math.min(spent, FLOOR_CAP);
    for (let i = 0; i < n; i++) this.items.push(this.restItem(i, Math.floor(rand() * PALETTE.length)));
    this.seq = Math.max(0, spent);
    this.busy = false; this.flap = 0;
  }

  restItem(slot, color) {
    const s = this.spots[slot];
    return { slot, color, kind: 'rest', t: 0, hidden: false, halves: [restHalf(s.cap), restHalf(s.body)], leave: null };
  }

  /** 占下一个格子；格子里原来那个过 after 秒后被收走 */
  claim(after) {
    const slot = this.seq++ % FLOOR_CAP;
    for (const it of this.items) if (it.slot === slot && !it.leave) it.leave = { t: -after };
    if (this.reduced) this.items = this.items.filter((it) => !it.leave);
    return slot;
  }

  /** 别人领走一颗：delay 秒后它从出蛋口滚出来，掉到地上摔开，两半各自弹到落点 */
  eject(color, delay = 0) {
    if (!this.dims) return;
    const slot = this.claim(delay + ROLL + FALL + 0.2), it = this.restItem(slot, color), d = this.dims;
    this.rev++;
    this.items.push(it);
    if (this.reduced) return;
    Object.assign(it, {
      kind: 'eject', t: -delay, q0: qrandom(),
      z0: d.Rb - 0.75, zE: d.Rb + 0.52, yT: d.mouthY - d.mouthH / 2 + 0.02 + RB,
    });
    it.vz = ((it.zE - it.z0) * 1.4) / ROLL;
    for (const h of it.halves) h.s = 0;
    this.busy = true;
  }

  /**
   * 揭晓收场：镜头前那两半（世界坐标里的位置、朝向、缩放）落回地上。
   * 返回这一项：飞行途中 hidden 为 true（由揭晓那两个网格代画），落定后 kind 变成 'rest'。
   */
  land(color, cap, body) {
    if (!this.dims) return null;
    const slot = this.claim(0.6), it = this.restItem(slot, color);
    // 帽在左、身在右（或反过来）：落点也换成同一边，两半不在半空交叉
    const [hc, hb] = it.halves;
    if ((cap.p[0] < body.p[0]) !== (hc.rest.x < hb.rest.x)) {
      const a = hc.rest, b = hb.rest;
      hc.rest = { ...a, x: b.x, z: b.z };
      hb.rest = { ...b, x: a.x, z: a.z };
    }
    it.kind = 'fly'; it.hidden = true;
    this.launch(hc, cap, 0.85, 0.35, 0.12, 2.2);
    this.launch(hb, body, 0.95, 0.25, 0.1, 1.6);
    if (this.reduced) { this.settle(it); it.hidden = false; }
    this.items.push(it); this.rev++; this.busy = true;
    return it;
  }

  /** 一半从 from（{p, q, s}）出发飞向自己的落点：两跳，第二跳很低；边飞边转，最后正好转成静止姿势 */
  launch(h, from, dur, h1, h2, spin) {
    const r = h.rest, a = Math.random() * 6.2832, b = Math.acos(Math.random() * 2 - 1);
    const phi0 = Math.atan2(from.p[0], from.p[2]), phi1 = Math.atan2(r.x, r.z);
    let dphi = phi1 - phi0;
    if (dphi > Math.PI) dphi -= 2 * Math.PI; else if (dphi < -Math.PI) dphi += 2 * Math.PI;
    const dist = Math.hypot(r.x - from.p[0], r.z - from.p[2]);
    h.f = {
      y0: from.p[1], y1: r.y, phi0, dphi, r0: Math.hypot(from.p[0], from.p[2]), r1: Math.hypot(r.x, r.z),
      q0: from.q.slice(), s0: from.s ?? 1, dur: dur + dist * 0.06, h1: h1 + dist * 0.07, h2,
      ax: Math.sin(b) * Math.cos(a), ay: Math.cos(b), az: Math.sin(b) * Math.sin(a), spin: spin * Math.PI * (0.7 + Math.random() * 0.6),
    };
    h.p = from.p.slice(); h.q = from.q.slice(); h.s = from.s ?? 1;
  }

  settle(it) {
    for (const h of it.halves) { h.p = [h.rest.x, h.rest.y, h.rest.z]; h.q = h.rest.q.slice(); h.s = 1; h.f = null; }
    it.kind = 'rest';
  }

  tick(dt) {
    let busy = false, flap = 0;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it.leave) {
        it.leave.t += dt;
        if (it.leave.t >= LEAVE) { this.items.splice(i, 1); this.rev++; continue; }
        busy = true;
        if (it.leave.t > 0) {
          const u = io3(it.leave.t / LEAVE);
          for (const h of it.halves) { h.s = 1 - u; h.p[1] = h.rest.y * (1 - u); }
        }
      }
      if (it.kind === 'rest') continue;
      busy = true;
      it.t += dt;
      if (it.kind === 'eject') flap = Math.max(flap, this.stepEject(it));
      if (it.kind === 'fly') this.stepFly(it);
    }
    this.busy = busy; this.flap = flap;
    return busy;
  }

  stepEject(it) {
    const t = it.t;
    if (t < 0) return 0;                    // 还在机身里往下掉
    const flap = span(t, 0.08, 0.22) * (1 - out3(span(t, 0.36, 0.7)));
    if (t < ROLL + FALL) {
      let z, y = it.yT;
      if (t < ROLL) { const u = t / ROLL; z = it.z0 + (it.zE - it.z0) * (0.6 * u + 0.4 * u * u); }
      else { const u = (t - ROLL) / FALL; z = it.zE + it.vz * FALL * u; y = it.yT + (RB - it.yT) * u * u; }
      const q = qmul(qaxis(1, 0, 0, (z - it.z0) / RB), it.q0);
      for (const h of it.halves) { h.p[0] = 0; h.p[1] = y; h.p[2] = z; h.q = q.slice(); h.s = 1; }
      return flap;
    }
    // 着地摔开：帽弹得高一点、转得多一点，身贴着地蹦开
    const [hc, hb] = it.halves, from = { p: hc.p.slice(), q: hc.q.slice(), s: 1 };
    this.launch(hc, from, 0.6, 0.55, 0.12, 2.4);
    this.launch(hb, from, 0.55, 0.3, 0.08, 1.4);
    it.kind = 'fly'; it.t -= ROLL + FALL;
    return flap;
  }

  stepFly(it) {
    let done = true;
    for (const h of it.halves) {
      const f = h.f;
      if (!f) continue;
      const u = Math.min(1, it.t / f.dur);
      let g, lift, y;
      if (u < 0.7) { const v = u / 0.7; g = 0.86 * v; lift = 4 * f.h1 * v * (1 - v); y = f.y0 + (f.y1 - f.y0) * v * v; }
      else { const v = (u - 0.7) / 0.3; g = 0.86 + 0.14 * v; lift = 4 * f.h2 * v * (1 - v); y = f.y1; }
      const phi = f.phi0 + f.dphi * g, r = f.r0 + (f.r1 - f.r0) * g;
      h.p[0] = Math.sin(phi) * r; h.p[1] = y + lift; h.p[2] = Math.cos(phi) * r;
      const e = out3(Math.min(1, u / 0.8));
      qslerp(f.q0, h.rest.q, e, h.q);
      if (e < 1) h.q = qmul(qaxis(f.ax, f.ay, f.az, f.spin * (1 - e)), h.q);
      h.s = f.s0 + (1 - f.s0) * io3(Math.min(1, u / 0.7));
      if (u < 1) done = false;
    }
    if (done) this.settle(it);
  }
}
