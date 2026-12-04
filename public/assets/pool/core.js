// 一个"池"的状态与布局，与渲染方式无关（WebGL 和 2D 降级共用）
import { World, seeded } from './physics.js';
import { PALETTE, pad2, visibleCount } from './palette.js';

export const DEPTH = 3.2;      // 房间进深
const VOL = 1.5;               // 一颗胶囊的体积

export class PoolCore {
  constructor({ cap = 64, fill = 0.5, roomy = 1 } = {}) {
    this.cap = cap;
    this.roomy = roomy;          // 最小世界宽度的倍数：全屏房间里胶囊不该大到压住文字
    this.fillTarget = fill;      // 满池时堆到视窗高度的大致比例
    this.world = new World(cap + 8);
    this.world.bounds.hd = DEPTH / 2;
    this.cfg = null;
    this.colorOf = new Uint8Array(cap + 8);
    this.shells = false;         // 画成空壳（已被领走 / 没有活动）
    this.frost = 0;              // 0..1 冻结程度（限流、封存）
    this.frostTarget = 0;
    this.art = { big: '00', small: '' };
    this.aspect = 1.6;
    this.width = 10;
    this.reduced = false;
  }

  /** cfg: { seed, total, remaining, status: 'active'|'upcoming'|'ended'|'idle' } */
  set(cfg) {
    const prev = this.cfg;
    this.cfg = cfg;
    const w = this.world, cap = this.cap;
    const { total, remaining, status } = cfg;
    let mode = 'pile', count = visibleCount(remaining, total, cap), shells = false, frost = 0, big = pad2(remaining);
    let opened = false;
    if (status === 'idle') { mode = 'float'; count = 7; shells = true; big = '00'; }
    else if (status === 'mine') { mode = 'float'; count = Math.min(total, cap); opened = true; big = pad2(total); }
    else if (status === 'upcoming') { mode = 'float'; count = visibleCount(total, total, cap); big = pad2(total); }
    else if (remaining <= 0) { count = Math.min(visibleCount(total, total, cap), 7); shells = true; }
    else if (status === 'ended') frost = 1;
    this.art = { big, small: status === 'idle' ? '' : '/ ' + total };
    this.frostTarget = Math.max(frost, cfg.frozen ? 1 : 0);
    w.frozen = !!cfg.frozen;

    this.opened = opened;                // 已经打开过的胶囊：帽拉开一截，缝里透出强调色的光
    const same = prev && prev.seed === cfg.seed && this.mode === mode && this.shells === shells;
    if (same) {
      // 同一个池的数量变化：少了就从堆顶抽走，多了就再落下几颗
      const live = this.liveCount();
      if (count < live) { for (let i = 0; i < live - count; i++) w.take(); }
      else if (count > live) this.spawn(count - live);
      this.onArt?.();
      return;
    }
    this.mode = mode; this.shells = shells;
    this.fullCount = status === 'idle' ? 7 : status === 'mine' ? Math.max(count, 6) : Math.max(count, visibleCount(total, total, cap));
    w.mode = mode;
    w.clear();
    this.rand = seeded(String(cfg.seed));
    this.nextId = 0;
    this.layout();
    this.spawn(count);
    if (this.reduced && mode === 'pile') w.settle();
    this.onArt?.();
  }

  liveCount() {
    let n = 0;
    for (let k = 0; k < this.world.n; k++) if (!this.world.state[k]) n++;
    return n;
  }

  spawn(n) {
    const ids = [];
    for (let i = 0; i < n; i++) {
      const id = this.nextId++ % this.colorOf.length;
      this.colorOf[id] = Math.floor(this.rand() * PALETTE.length);
      ids.push(id);
    }
    this.world.fill(ids, this.rand, { instant: this.reduced });
  }

  /** 世界宽度：让满池时大约堆到 fillTarget 的高度；数量少时胶囊就显得大 */
  layout() {
    const a = this.aspect, n = Math.max(this.fullCount || 1, 1);
    const want = Math.sqrt((n * VOL * a) / (0.55 * this.fillTarget * DEPTH));
    const min = (a < 0.8 ? 5.6 : a < 1.25 ? 7 : 8.6) * this.roomy;
    this.width = this.mode === 'float' ? Math.max(want * 1.2, min * 1.6) : Math.min(Math.max(want, min), 30);
    this.world.bounds.hw = this.width / 2 - 0.04;
    this.world.wake();
    this.fit?.();
  }

  tick(dt) {
    this.frost += (this.frostTarget - this.frost) * Math.min(1, dt * 3);
    return this.world.step(dt);
  }
}
