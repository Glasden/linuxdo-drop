// 胶囊池物理：每颗胶囊是一根带半径的刚性短杆（两个端点），用 PBD 求解。
// 纯计算、不依赖渲染：WebGL 渲染和 2D 降级渲染共用同一份模拟。
export const R = 0.5;        // 胶囊半径
export const HALF = 0.62;    // 轴线半长（中心到端点球心）
const LEN = HALF * 2;
const H = 1 / 120;           // 固定子步长
const ITER = 4;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
let cs = 0, ct = 0;          // closest() 的输出：两条线段上的参数

/** 两条线段最近点的参数（Ericson, Real-Time Collision Detection）；平行时取重叠区中点，避免凭空产生扭矩 */
function closest(a, i, b, j) {
  const ax = a[i], ay = a[i + 1], az = a[i + 2];
  const ux = a[i + 3] - ax, uy = a[i + 4] - ay, uz = a[i + 5] - az;
  const bx = b[j], by = b[j + 1], bz = b[j + 2];
  const vx = b[j + 3] - bx, vy = b[j + 4] - by, vz = b[j + 5] - bz;
  const rx = ax - bx, ry = ay - by, rz = az - bz;
  const A = ux * ux + uy * uy + uz * uz, E = vx * vx + vy * vy + vz * vz;
  const F = vx * rx + vy * ry + vz * rz, C = ux * rx + uy * ry + uz * rz, B = ux * vx + uy * vy + uz * vz;
  const den = A * E - B * B;
  let s, t;
  if (den > 1e-6 * A * E) {
    s = clamp01((B * F - C * E) / den);
  } else {
    const s0 = clamp01(-C / A), s1 = clamp01((B - C) / A);
    s = (s0 + s1) * 0.5;
  }
  t = (B * s + F) / E;
  if (t < 0) { t = 0; s = clamp01(-C / A); } else if (t > 1) { t = 1; s = clamp01((B - C) / A); }
  cs = s; ct = t;
}

export class World {
  constructor(max = 96) {
    this.max = max;
    this.n = 0;
    this.p = new Float32Array(max * 6);     // 当前端点 A(xyz) B(xyz)
    this.q = new Float32Array(max * 6);     // 上一子步的端点（速度隐含在差值里）
    this.id = new Int16Array(max);          // 槽位 -> 胶囊身份（颜色等由渲染层按它查）
    this.state = new Uint8Array(max);       // 0 正常 1 正在被抽走
    this.delay = new Float32Array(max);     // 入场前的等待秒数
    this.phase = new Float32Array(max);
    this.touch = new Uint8Array(max);       // 本子步是否有接触（只对有支撑的胶囊做低速阻尼）
    this.bounds = { hw: 6, hd: 1.5, top: 10, fillet: 1.6 };
    this.gravity = 46;
    this.gx = 0;                            // 横向重力（手机倾斜时胶囊会滚向一侧）
    this.rev = 0;                           // 槽位构成变化的版本号，渲染层据此重写颜色
    this.mode = 'pile';                     // pile 堆积 | float 失重
    this.frozen = false;
    this.pointer = new Float32Array(6);     // 指针射线（一根穿过场景的杆）
    this.pointerOn = false;
    this.pointerR = 0.85;
    this.time = 0;
    this.acc = 0;
    this.calm = 0;                          // 连续静止的子步数
    this.asleep = false;
  }

  wake() { this.calm = 0; this.asleep = false; }

  add(id, x, y, z, dx, dy, dz, delay = 0, vx = 0, vy = 0, vz = 0) {
    if (this.n >= this.max) return -1;
    const k = this.n++, o = k * 6, p = this.p, q = this.q;
    const l = Math.hypot(dx, dy, dz) || 1;
    dx = dx / l * HALF; dy = dy / l * HALF; dz = dz / l * HALF;
    p[o] = x - dx; p[o + 1] = y - dy; p[o + 2] = z - dz; p[o + 3] = x + dx; p[o + 4] = y + dy; p[o + 5] = z + dz;
    for (let c = 0; c < 6; c++) q[o + c] = p[o + c] - [vx, vy, vz][c % 3] * H;
    this.id[k] = id; this.state[k] = 0; this.delay[k] = delay; this.phase[k] = Math.random() * 6.283;
    this.rev++; this.wake();
    return k;
  }

  removeAt(k) {
    const last = --this.n;
    if (k !== last) {
      this.p.copyWithin(k * 6, last * 6, last * 6 + 6);
      this.q.copyWithin(k * 6, last * 6, last * 6 + 6);
      this.id[k] = this.id[last]; this.state[k] = this.state[last]; this.delay[k] = this.delay[last]; this.phase[k] = this.phase[last];
    }
    this.rev++; this.wake();
  }

  clear() { this.n = 0; this.rev++; this.wake(); }

  /** 按当前模式生成一批胶囊：pile 从上方依次落下，float 散布在空中 */
  fill(ids, rand = Math.random, { instant = false } = {}) {
    const b = this.bounds;
    ids.forEach((id, i) => {
      const a = rand() * 6.283, tilt = (rand() - 0.5) * 1.6;
      const dx = Math.cos(a) * Math.cos(tilt), dy = Math.sin(tilt), dz = Math.sin(a) * Math.cos(tilt) * 0.6;
      const x = (rand() * 2 - 1) * Math.max(0.2, b.hw - 1.4), z = (rand() * 2 - 1) * Math.max(0.1, b.hd - 0.9);
      if (this.mode === 'float') {
        this.add(id, x, 1.4 + rand() * Math.max(1, b.top - 2.8), z, dx, dy, dz, 0, (rand() - 0.5) * 2, (rand() - 0.5) * 2, 0);
      } else if (instant) {
        this.add(id, x, 1 + i * 0.5 + rand(), z, dx, dy, dz, 0);
      } else {
        this.add(id, x, b.top + 1.2 + rand() * 2.5, z, dx, dy, dz, 0.2 + i * 0.03 + rand() * 0.05, (rand() - 0.5) * 3, -6 - rand() * 4, 0);
      }
    });
  }

  /** 最靠上的一颗（揭晓和"被抽走"都从堆顶取，下面的不会被凭空抽空） */
  topSlot(nearX = 0) {
    let best = -1, score = -Infinity;
    for (let k = 0; k < this.n; k++) {
      if (this.state[k] || this.delay[k] > 0) continue;
      const o = k * 6, y = (this.p[o + 1] + this.p[o + 4]) * 0.5, x = (this.p[o] + this.p[o + 3]) * 0.5;
      const sc = y - Math.abs(x - nearX) * 0.15;
      if (sc > score) { score = sc; best = k; }
    }
    return best;
  }

  /** 别人领走一份：堆顶那颗向上飞出视野 */
  take() {
    const k = this.topSlot((Math.random() - 0.5) * this.bounds.hw);
    if (k < 0) return false;
    this.state[k] = 1; this.wake();
    return true;
  }

  /** 冲击波：从池底中心向外推开（答错时的"否"） */
  shock(strength = 1) {
    const p = this.p, q = this.q;
    for (let k = 0; k < this.n; k++) {
      if (this.state[k] || this.delay[k] > 0) continue;
      for (let e = 0; e < 2; e++) {
        const o = k * 6 + e * 3;
        const dx = p[o], dy = p[o + 1] + 2, dz = p[o + 2];
        const d = Math.hypot(dx, dy, dz) || 1;
        const v = strength * (9 + Math.random() * 5) / (1 + d * 0.12) * H;
        q[o] -= (dx / d) * v * 0.6 + (Math.random() - 0.5) * v * 0.5; q[o + 1] -= (dy / d) * v + v * 0.4; q[o + 2] -= (dz / d) * v * 0.2;
      }
    }
    this.wake();
  }

  setPointer(ax, ay, az, bx, by, bz) {
    const t = this.pointer;
    t[0] = ax; t[1] = ay; t[2] = az; t[3] = bx; t[4] = by; t[5] = bz;
    this.pointerOn = true; this.wake();
  }
  clearPointer() { this.pointerOn = false; }

  step(dt) {
    if (this.frozen || this.n === 0) return 0;
    this.acc = Math.min(this.acc + dt, 4 * H);
    let steps = 0;
    while (this.acc >= H) { this.acc -= H; this.substep(); steps++; }
    return steps;
  }

  /** 同步跑若干子步（减少动态效果时直接给出落定后的画面） */
  settle(steps = 600) {
    for (let k = 0; k < this.n; k++) this.delay[k] = 0;
    for (let i = 0; i < steps && !this.asleep; i++) this.substep();
  }

  substep() {
    const { p, q, state, delay, phase, n } = this;
    const b = this.bounds, float = this.mode === 'float';
    this.time += H;
    if (this.asleep && !this.pointerOn) return;
    this.ticks = (this.ticks || 0) + 1;          // 真正动过的子步数：渲染端据此决定要不要重算阴影
    const g = float ? 0 : this.gravity * H * H, gx = float ? 0 : this.gx * H * H;
    const damp = float ? 0.986 : 0.992;
    const t = this.time;
    let moved = 0;

    for (let k = 0; k < n; k++) {
      const o = k * 6;
      if (delay[k] > 0) { delay[k] -= H; continue; }
      if (state[k] === 1) {          // 被抽走：加速上升，不再参与碰撞
        for (let e = 0; e < 2; e++) {
          const i = o + e * 3;
          const vy = (p[i + 1] - q[i + 1]) * 0.99 + 90 * H * H, vx = (p[i] - q[i]) * 0.96, vz = (p[i + 2] - q[i + 2]) * 0.96;
          q[i] = p[i]; q[i + 1] = p[i + 1]; q[i + 2] = p[i + 2];
          p[i] += vx; p[i + 1] += vy; p[i + 2] += vz;
        }
        moved = 1;
        continue;
      }
      let fx = 0, fy = 0, fz = 0, tx = 0, ty = 0;
      if (float) {                   // 失重：轻微回中 + 缓慢游走 + 慢转
        const cx = (p[o] + p[o + 3]) * 0.5, cy = (p[o + 1] + p[o + 4]) * 0.5, cz = (p[o + 2] + p[o + 5]) * 0.5, ph = phase[k];
        fx = (-cx * 0.06 + Math.sin(t * 0.31 + ph) * 0.9) * H * H;
        fy = ((b.top * 0.52 - cy) * 0.12 + Math.sin(t * 0.27 + ph * 1.7) * 0.9) * H * H;
        fz = (-cz * 0.6 + Math.sin(t * 0.23 + ph * 2.3) * 0.3) * H * H;
        tx = Math.sin(t * 0.19 + ph * 3.1) * 0.5 * H * H; ty = Math.cos(t * 0.17 + ph) * 0.5 * H * H;
      }
      for (let e = 0; e < 2; e++) {
        const i = o + e * 3, sg = e ? 1 : -1;
        const vx = (p[i] - q[i]) * damp, vy = (p[i + 1] - q[i + 1]) * damp, vz = (p[i + 2] - q[i + 2]) * damp;
        q[i] = p[i]; q[i + 1] = p[i + 1]; q[i + 2] = p[i + 2];
        p[i] += vx + gx + fx + tx * sg; p[i + 1] += vy - g + fy + ty * sg; p[i + 2] += vz + fz;
      }
    }

    const touch = this.touch;
    touch.fill(0, 0, n);
    // 失重时胶囊之间保持一点距离（软排斥），不然会慢慢抱成一团
    const soft = float ? 1.3 : 0;
    const reach = (LEN + 2 * R + soft) ** 2, min = 2 * R, hw = b.hw - R, hd = b.hd - R, F = b.fillet, fl = F - R, fz0 = -b.hd + F;
    const ceil = float ? b.top - R : Infinity;
    const ptr = this.pointerOn ? this.pointer : null, pr = this.pointerR + R;
    for (let it = 0; it < ITER; it++) {
      for (let k = 0; k < n; k++) {
        if (delay[k] > 0 || state[k]) continue;
        const o = k * 6;
        // 杆长约束
        let dx = p[o + 3] - p[o], dy = p[o + 4] - p[o + 1], dz = p[o + 5] - p[o + 2];
        const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6, f = (l - LEN) / l * 0.5;
        dx *= f; dy *= f; dz *= f;
        p[o] += dx; p[o + 1] += dy; p[o + 2] += dz; p[o + 3] -= dx; p[o + 4] -= dy; p[o + 5] -= dz;

        // 胶囊之间
        const mx = p[o] + p[o + 3], my = p[o + 1] + p[o + 4], mz = p[o + 2] + p[o + 5];
        for (let j = k + 1; j < n; j++) {
          if (delay[j] > 0 || state[j]) continue;
          const u = j * 6;
          const ex = (mx - p[u] - p[u + 3]) * 0.5, ey = (my - p[u + 1] - p[u + 4]) * 0.5, ez = (mz - p[u + 2] - p[u + 5]) * 0.5;
          if (ex * ex + ey * ey + ez * ez > reach) continue;
          closest(p, o, p, u);
          const s = cs, w = ct, s1 = 1 - s, w1 = 1 - w;
          let nx = p[o] * s1 + p[o + 3] * s - p[u] * w1 - p[u + 3] * w;
          let ny = p[o + 1] * s1 + p[o + 4] * s - p[u + 1] * w1 - p[u + 4] * w;
          let nz = p[o + 2] * s1 + p[o + 5] * s - p[u + 2] * w1 - p[u + 5] * w;
          const d2 = nx * nx + ny * ny + nz * nz;
          if (d2 >= min * min) {
            if (soft && d2 < (min + soft) ** 2) {
              const d = Math.sqrt(d2), f = ((min + soft - d) / d) * 0.004;
              for (let c = 0; c < 3; c++) { const v = [nx, ny, nz][c] * f; p[o + c] += v; p[o + 3 + c] += v; p[u + c] -= v; p[u + 3 + c] -= v; }
            }
            continue;
          }
          touch[k] = touch[j] = 1;
          let d = Math.sqrt(d2);
          if (d < 1e-5) { nx = 0; ny = 1; nz = 0; d = 1; }
          const pen = (min - d) * 0.5 / d;
          // 接触点的相对切向位移（摩擦）
          let rx = (p[o] - q[o]) * s1 + (p[o + 3] - q[o + 3]) * s - (p[u] - q[u]) * w1 - (p[u + 3] - q[u + 3]) * w;
          let ry = (p[o + 1] - q[o + 1]) * s1 + (p[o + 4] - q[o + 4]) * s - (p[u + 1] - q[u + 1]) * w1 - (p[u + 4] - q[u + 4]) * w;
          let rz = (p[o + 2] - q[o + 2]) * s1 + (p[o + 5] - q[o + 5]) * s - (p[u + 2] - q[u + 2]) * w1 - (p[u + 5] - q[u + 5]) * w;
          const rn = (rx * nx + ry * ny + rz * nz) / (d * d);
          rx -= nx * rn; ry -= ny * rn; rz -= nz * rn;
          const fr = 0.12;
          const cx = nx * pen - rx * fr, cy = ny * pen - ry * fr, cz = nz * pen - rz * fr;
          const ka = 1 / (s1 * s1 + s * s), kb = 1 / (w1 * w1 + w * w);
          p[o] += cx * s1 * ka; p[o + 1] += cy * s1 * ka; p[o + 2] += cz * s1 * ka;
          p[o + 3] += cx * s * ka; p[o + 4] += cy * s * ka; p[o + 5] += cz * s * ka;
          p[u] -= cx * w1 * kb; p[u + 1] -= cy * w1 * kb; p[u + 2] -= cz * w1 * kb;
          p[u + 3] -= cx * w * kb; p[u + 4] -= cy * w * kb; p[u + 5] -= cz * w * kb;
        }

        // 指针
        if (ptr) {
          closest(p, o, ptr, 0);
          const s = cs, w = ct, s1 = 1 - s;
          let nx = p[o] * s1 + p[o + 3] * s - ptr[0] * (1 - w) - ptr[3] * w;
          let ny = p[o + 1] * s1 + p[o + 4] * s - ptr[1] * (1 - w) - ptr[4] * w;
          let nz = p[o + 2] * s1 + p[o + 5] * s - ptr[2] * (1 - w) - ptr[5] * w;
          const d = Math.sqrt(nx * nx + ny * ny + nz * nz);
          if (d < pr && d > 1e-5) {
            const pen = (pr - d) / d * 0.5, ka = 1 / (s1 * s1 + s * s);
            nx *= pen; ny *= pen; nz *= pen * 0.3;
            p[o] += nx * s1 * ka; p[o + 1] += ny * s1 * ka; p[o + 2] += nz * s1 * ka;
            p[o + 3] += nx * s * ka; p[o + 4] += ny * s * ka; p[o + 5] += nz * s * ka;
          }
        }

        // 房间：两侧、前后、地面、地面与背墙之间的弧形转角
        for (let e = 0; e < 2; e++) {
          const i = o + e * 3;
          if (p[i] < -hw) p[i] = -hw; else if (p[i] > hw) p[i] = hw;
          if (p[i + 2] > hd) p[i + 2] = hd; else if (p[i + 2] < -hd) p[i + 2] = -hd;
          if (p[i + 1] > ceil) p[i + 1] = ceil;
          if (p[i + 1] < F && p[i + 2] < fz0) {
            const ay = p[i + 1] - F, az = p[i + 2] - fz0, dd = Math.sqrt(ay * ay + az * az);
            if (dd > fl) { const sc = fl / dd; p[i + 1] = F + ay * sc; p[i + 2] = fz0 + az * sc; }
          }
          if (p[i + 1] < R) {
            p[i + 1] = R; touch[k] = 1;
            q[i] += (p[i] - q[i]) * 0.1; q[i + 2] += (p[i + 2] - q[i + 2]) * 0.1;   // 地面摩擦
          }
        }
      }
    }

    // 清理飞出视野的、统计动静
    for (let k = n - 1; k >= 0; k--) {
      const o = k * 6;
      if (state[k] === 1) { if (p[o + 1] > b.top + 5) this.removeAt(k); continue; }
      if (delay[k] > 0) { moved = 1; continue; }
      if (touch[k] && !float) {            // 有支撑且几乎不动：把残余速度压掉，堆才能真正静下来
        let v2 = 0;
        for (let c = 0; c < 6; c++) { const v = p[o + c] - q[o + c]; v2 += v * v; }
        if (v2 < 2.2e-4) { const kd = v2 < 2e-5 ? 0.5 : 0.1; for (let c = 0; c < 6; c++) q[o + c] += (p[o + c] - q[o + c]) * kd; }
      }
      for (let c = 0; c < 6; c++) { const v = Math.abs(p[o + c] - q[o + c]); if (v > moved) moved = v; }
    }
    if (!float && moved < 0.003) {
      if (++this.calm > 80) {
        this.asleep = true;
        for (let c = 0; c < this.n * 6; c++) q[c] = p[c];
      }
    } else this.calm = 0;
  }
}

/** 稳定的伪随机（同一个活动每次打开都是同一池颜色） */
export function seeded(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return () => {
    h += 0x6D2B79F5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
