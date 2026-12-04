// 扭蛋机物理：球形扭蛋装在一个玻璃球仓里，用 PBD 求解（和胶囊池同一套思路）。
// 纯计算、不依赖渲染：WebGL 和 2D 降级共用。坐标原点在球仓中心。
export { seeded } from './physics.js';

export const RB = 0.5;       // 扭蛋半径
const D = RB * 2;
const H = 1 / 120;           // 固定子步长
const ITER = 4;

export class BallWorld {
  constructor(max = 64) {
    this.max = max;
    this.n = 0;
    this.p = new Float32Array(max * 3);       // 球心
    this.q = new Float32Array(max * 3);       // 上一子步的球心（速度隐含在差值里）
    this.rot = new Float32Array(max * 4);     // 朝向四元数 xyzw
    this.spin = new Float32Array(max * 3);    // 每子步的角位移（转轴 × 弧度）
    this.nrm = new Float32Array(max * 3);     // 本子步的接触法线之和（滚动方向由它决定）
    this.id = new Int16Array(max);            // 槽位 -> 扭蛋身份（颜色等由渲染层按它查）
    this.state = new Uint8Array(max);         // 0 正常 1 从底部漏走
    this.delay = new Float32Array(max);       // 入场前的等待秒数
    this.phase = new Float32Array(max);
    this.touch = new Uint8Array(max);
    this.radius = 2.4;                        // 球心能到达的半径（球仓内径 - RB）
    this.gravity = 34;
    this.gx = 0;                              // 横向重力（手机倾斜时扭蛋滚向一侧）
    this.mode = 'pile';                       // pile 堆积 | float 失重
    this.frozen = false;
    this.pointer = new Float32Array(6);       // 指针射线（球仓局部坐标里的一段）
    this.pointerOn = false;
    this.pointerR = 0.7;
    this.stirT = 0;                           // 转旋钮时底部拨盘搅动的剩余时间
    this.stirS = 0;
    this.time = 0;
    this.acc = 0;
    this.calm = 0;
    this.asleep = false;
    this.rev = 0;
    this.ticks = 0;
  }

  wake() { this.calm = 0; this.asleep = false; }

  add(id, x, y, z, rand = Math.random, delay = 0, vx = 0, vy = 0, vz = 0) {
    if (this.n >= this.max) return -1;
    const k = this.n++, o = k * 3, i = k * 4, p = this.p, q = this.q, r = this.rot;
    p[o] = x; p[o + 1] = y; p[o + 2] = z;
    q[o] = x - vx * H; q[o + 1] = y - vy * H; q[o + 2] = z - vz * H;
    // 均匀随机朝向（Shoemake）
    const u1 = rand(), u2 = rand() * 6.2832, u3 = rand() * 6.2832, a = Math.sqrt(1 - u1), b = Math.sqrt(u1);
    r[i] = a * Math.sin(u2); r[i + 1] = a * Math.cos(u2); r[i + 2] = b * Math.sin(u3); r[i + 3] = b * Math.cos(u3);
    this.spin[o] = (rand() - 0.5) * 0.004; this.spin[o + 1] = (rand() - 0.5) * 0.004; this.spin[o + 2] = (rand() - 0.5) * 0.004;
    this.id[k] = id; this.state[k] = 0; this.delay[k] = delay; this.phase[k] = rand() * 6.283;
    this.rev++; this.wake();
    return k;
  }

  removeAt(k) {
    const last = --this.n;
    if (k !== last) {
      this.p.copyWithin(k * 3, last * 3, last * 3 + 3);
      this.q.copyWithin(k * 3, last * 3, last * 3 + 3);
      this.spin.copyWithin(k * 3, last * 3, last * 3 + 3);
      this.rot.copyWithin(k * 4, last * 4, last * 4 + 4);
      this.id[k] = this.id[last]; this.state[k] = this.state[last]; this.delay[k] = this.delay[last]; this.phase[k] = this.phase[last];
    }
    this.rev++; this.wake();
  }

  clear() { this.n = 0; this.rev++; this.wake(); }

  slotOf(id) {
    for (let k = 0; k < this.n; k++) if (this.id[k] === id && !this.state[k]) return k;
    return -1;
  }

  /** pile：从顶盖下方一颗颗落进来；float：散布在球仓里；instant：直接摆进下半球，再由 settle() 理顺 */
  fill(ids, rand = Math.random, { instant = false } = {}) {
    const R = this.radius;
    ids.forEach((id, i) => {
      if (this.mode === 'float') {
        let x, y, z;
        do { x = rand() * 2 - 1; y = rand() * 2 - 1; z = rand() * 2 - 1; } while (x * x + y * y + z * z > 1);
        const s = R * 0.72;
        this.add(id, x * s, y * s, z * s, rand, 0, (rand() - 0.5) * 1.2, (rand() - 0.5) * 1.2, (rand() - 0.5) * 1.2);
      } else if (instant) {
        const a = rand() * 6.283, y = -R + 0.2 + rand() * R * 0.9, w = Math.sqrt(Math.max(0, R * R - y * y)) * Math.sqrt(rand()) * 0.9;
        this.add(id, Math.cos(a) * w, y, Math.sin(a) * w, rand);
      } else {
        const a = rand() * 6.283, w = rand() * R * 0.18;
        this.add(id, Math.cos(a) * w, R * 0.78, Math.sin(a) * w, rand, 0.25 + i * 0.045 + rand() * 0.03, (rand() - 0.5) * 3, -2 - rand() * 2, (rand() - 0.5) * 3);
      }
    });
  }

  /** 最靠下、离出口最近的一颗（出蛋和"被别人领走"都从底部取） */
  lowest() {
    let best = -1, score = Infinity;
    for (let k = 0; k < this.n; k++) {
      if (this.state[k] || this.delay[k] > 0) continue;
      const o = k * 3, sc = this.p[o + 1] + Math.hypot(this.p[o], this.p[o + 2]) * 0.45;
      if (sc < score) { score = sc; best = k; }
    }
    return best;
  }

  /** 别人领走一份：底部那颗从出口漏下去。返回它的身份（没有可取的返回 -1） */
  take() {
    const k = this.lowest();
    if (k < 0) return -1;
    this.state[k] = 1; this.wake();
    return this.id[k];
  }

  /** 转动旋钮：底部拨盘把扭蛋搅起来 */
  stir(strength = 1, dur = 0.9) {
    this.stirT = Math.max(this.stirT, dur); this.stirS = strength; this.wake();
  }

  /** 机身被拍了一下：所有扭蛋向上弹起（答错时的"否"） */
  shock(strength = 1) {
    const p = this.p, q = this.q;
    for (let k = 0; k < this.n; k++) {
      if (this.state[k] || this.delay[k] > 0) continue;
      const o = k * 3, v = strength * (5 + Math.random() * 5) * H;
      q[o] -= (Math.random() - 0.5) * v * 1.2 + p[o] * v * 0.12;
      q[o + 1] -= v * (0.9 + Math.random() * 0.6);
      q[o + 2] -= (Math.random() - 0.5) * v * 1.2 + p[o + 2] * v * 0.12;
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
  settle(steps = 720) {
    for (let k = 0; k < this.n; k++) this.delay[k] = 0;
    for (let i = 0; i < steps && !this.asleep; i++) this.substep();
  }

  substep() {
    const { p, q, n, state, delay, phase } = this, R = this.radius, float = this.mode === 'float';
    this.time += H;
    if (this.asleep && !this.pointerOn && this.stirT <= 0) return;
    this.ticks++;
    const g = float ? 0 : this.gravity * H * H, gx = float ? 0 : this.gx * H * H;
    const damp = float ? 0.986 : 0.993, t = this.time;
    const stir = this.stirT > 0 ? this.stirS * Math.min(1, this.stirT / 0.3) : 0;
    if (this.stirT > 0) this.stirT -= H;
    let moved = 0;

    for (let k = 0; k < n; k++) {
      const o = k * 3;
      if (delay[k] > 0) { delay[k] -= H; moved = 1; continue; }
      const vx = (p[o] - q[o]) * damp, vy = (p[o + 1] - q[o + 1]) * damp, vz = (p[o + 2] - q[o + 2]) * damp;
      q[o] = p[o]; q[o + 1] = p[o + 1]; q[o + 2] = p[o + 2];
      if (state[k] === 1) {             // 漏走：收向中轴、加速下落，不再参与碰撞
        p[o] += vx * 0.8 - p[o] * 0.08; p[o + 1] += vy - 40 * H * H; p[o + 2] += vz * 0.8 - p[o + 2] * 0.08;
        moved = 1;
        continue;
      }
      let fx = gx, fy = -g, fz = 0;
      if (float) {                      // 失重：轻微回中 + 缓慢游走
        const ph = phase[k];
        fx = (-p[o] * 0.05 + Math.sin(t * 0.31 + ph) * 0.7) * H * H;
        fy = (-p[o + 1] * 0.05 + Math.sin(t * 0.27 + ph * 1.7) * 0.7) * H * H;
        fz = (-p[o + 2] * 0.05 + Math.sin(t * 0.23 + ph * 2.3) * 0.7) * H * H;
      } else if (stir && p[o + 1] < R * 0.25) {
        // 拨盘：绕竖轴推一圈，越靠底越用力，再往上挑一下
        const x = p[o], z = p[o + 2], r = Math.hypot(x, z) || 1, depth = (R * 0.25 - p[o + 1]) / (R * 1.25), a = stir * H * H * depth;
        fx += (-z / r) * 30 * a + (Math.random() - 0.5) * 10 * a;
        fz += (x / r) * 30 * a + (Math.random() - 0.5) * 10 * a;
        fy += (20 + Math.random() * 46) * a;
      }
      p[o] += vx + fx; p[o + 1] += vy + fy; p[o + 2] += vz + fz;
    }

    const touch = this.touch, nrm = this.nrm;
    touch.fill(0, 0, n); nrm.fill(0, 0, n * 3);
    const soft = float ? 0.9 : 0, reach = (D + Math.max(soft, 0.03)) ** 2, contact = (D + 0.03) ** 2;
    const ptr = this.pointerOn ? this.pointer : null, pr = this.pointerR + RB;
    const R2 = R * R, Rc = (R - 0.02) ** 2;
    for (let it = 0; it < ITER; it++) {
      const last = it === ITER - 1;
      for (let k = 0; k < n; k++) {
        if (delay[k] > 0 || state[k]) continue;
        const o = k * 3;
        for (let j = k + 1; j < n; j++) {
          if (delay[j] > 0 || state[j]) continue;
          const u = j * 3;
          let dx = p[o] - p[u], dy = p[o + 1] - p[u + 1], dz = p[o + 2] - p[u + 2];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 >= reach) continue;
          if (d2 >= D * D) {
            if (last && d2 < contact) {
              const s = 1 / Math.sqrt(d2);
              touch[k] = touch[j] = 1;
              nrm[o] += dx * s; nrm[o + 1] += dy * s; nrm[o + 2] += dz * s; nrm[u] -= dx * s; nrm[u + 1] -= dy * s; nrm[u + 2] -= dz * s;
            }
            if (soft) {                 // 失重时保持一点距离，不然会慢慢抱成一团
              const d = Math.sqrt(d2), f = ((D + soft - d) / d) * 0.004;
              p[o] += dx * f; p[o + 1] += dy * f; p[o + 2] += dz * f; p[u] -= dx * f; p[u + 1] -= dy * f; p[u + 2] -= dz * f;
            }
            continue;
          }
          let d = Math.sqrt(d2);
          if (d < 1e-5) { dx = 0; dy = 1; dz = 0; d = 1; }
          const pen = (D - d) * 0.5 / d;
          // 接触点的相对切向位移（摩擦）
          let rx = (p[o] - q[o]) - (p[u] - q[u]), ry = (p[o + 1] - q[o + 1]) - (p[u + 1] - q[u + 1]), rz = (p[o + 2] - q[o + 2]) - (p[u + 2] - q[u + 2]);
          const rn = (rx * dx + ry * dy + rz * dz) / (d * d);
          rx -= dx * rn; ry -= dy * rn; rz -= dz * rn;
          const fr = 0.04;
          const cx = dx * pen - rx * fr, cy = dy * pen - ry * fr, cz = dz * pen - rz * fr;
          p[o] += cx; p[o + 1] += cy; p[o + 2] += cz; p[u] -= cx; p[u + 1] -= cy; p[u + 2] -= cz;
          if (last) {
            const s = 1 / d;
            touch[k] = touch[j] = 1;
            nrm[o] += dx * s; nrm[o + 1] += dy * s; nrm[o + 2] += dz * s; nrm[u] -= dx * s; nrm[u + 1] -= dy * s; nrm[u + 2] -= dz * s;
          }
        }

        // 指针：一根穿过球仓的杆，把碰到的扭蛋拨开
        if (ptr) {
          const ux = ptr[3] - ptr[0], uy = ptr[4] - ptr[1], uz = ptr[5] - ptr[2];
          const L = ux * ux + uy * uy + uz * uz || 1;
          let s = ((p[o] - ptr[0]) * ux + (p[o + 1] - ptr[1]) * uy + (p[o + 2] - ptr[2]) * uz) / L;
          s = s < 0 ? 0 : s > 1 ? 1 : s;
          const nx = p[o] - ptr[0] - ux * s, ny = p[o + 1] - ptr[1] - uy * s, nz = p[o + 2] - ptr[2] - uz * s;
          const d = Math.sqrt(nx * nx + ny * ny + nz * nz);
          if (d < pr && d > 1e-5) { const f = (pr - d) / d * 0.25; p[o] += nx * f; p[o + 1] += ny * f; p[o + 2] += nz * f * 0.4; }
        }

        // 球仓
        const x = p[o], y = p[o + 1], z = p[o + 2], r2 = x * x + y * y + z * z;
        if (r2 > R2) {
          const r = Math.sqrt(r2), s = R / r;
          p[o] = x * s; p[o + 1] = y * s; p[o + 2] = z * s;
          if (last) { q[o] += (p[o] - q[o]) * 0.05; q[o + 1] += (p[o + 1] - q[o + 1]) * 0.05; q[o + 2] += (p[o + 2] - q[o + 2]) * 0.05; }
        }
        if (last && r2 > Rc) {
          const r = Math.sqrt(r2);
          touch[k] = 1; nrm[o] -= x / r; nrm[o + 1] -= y / r; nrm[o + 2] -= z / r;
        }
      }
    }

    // 滚动、静止阻尼、清理漏走的、统计动静
    const sp = this.spin, rot = this.rot;
    for (let k = n - 1; k >= 0; k--) {
      const o = k * 3;
      if (state[k] === 1) { if (p[o + 1] < -R - 3) this.removeAt(k); continue; }
      if (delay[k] > 0) continue;
      let vx = p[o] - q[o], vy = p[o + 1] - q[o + 1], vz = p[o + 2] - q[o + 2];
      const v2 = vx * vx + vy * vy + vz * vz;
      if (touch[k] && !float && v2 < 2.2e-4) {   // 有支撑且几乎不动：把残余速度压掉，堆才能真正静下来
        const kd = v2 < 2e-5 ? 0.5 : 0.1;
        q[o] += vx * kd; q[o + 1] += vy * kd; q[o + 2] += vz * kd;
        vx *= 1 - kd; vy *= 1 - kd; vz *= 1 - kd;
      }
      // 贴着东西滚：角速度 = 法线 × 速度 / 半径；悬空时保持原来的转动
      let wx = sp[o], wy = sp[o + 1], wz = sp[o + 2];
      if (touch[k]) {
        let nx = nrm[o], ny = nrm[o + 1], nz = nrm[o + 2];
        const nl = Math.hypot(nx, ny, nz);
        if (nl > 1e-4) {
          nx /= nl; ny /= nl; nz /= nl;
          const tx = (ny * vz - nz * vy) / RB, ty = (nz * vx - nx * vz) / RB, tz = (nx * vy - ny * vx) / RB;
          wx += (tx - wx) * 0.6; wy += (ty - wy) * 0.6; wz += (tz - wz) * 0.6;
        }
      } else if (!float) { wx *= 0.999; wy *= 0.999; wz *= 0.999; }
      sp[o] = wx; sp[o + 1] = wy; sp[o + 2] = wz;
      const a = Math.sqrt(wx * wx + wy * wy + wz * wz);
      if (a > 1e-7) {
        const hs = Math.sin(a * 0.5) / a, c = Math.cos(a * 0.5), ax = wx * hs, ay = wy * hs, az = wz * hs;
        const i = k * 4, x = rot[i], y = rot[i + 1], z = rot[i + 2], w = rot[i + 3];
        let nx = c * x + ax * w + ay * z - az * y, ny = c * y - ax * z + ay * w + az * x;
        let nz = c * z + ax * y - ay * x + az * w, nw = c * w - ax * x - ay * y - az * z;
        const l = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw);
        rot[i] = nx * l; rot[i + 1] = ny * l; rot[i + 2] = nz * l; rot[i + 3] = nw * l;
      }
      const m = Math.max(Math.abs(vx), Math.abs(vy), Math.abs(vz));
      if (m > moved) moved = m;
    }
    if (!float && moved < 0.002 && this.stirT <= 0) {
      if (++this.calm > 80) {
        this.asleep = true;
        q.set(p.subarray(0, this.n * 3));
        sp.fill(0, 0, this.n * 3);
      }
    } else this.calm = 0;
  }
}
