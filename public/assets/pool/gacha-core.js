// 一台扭蛋机的状态与尺寸，与渲染方式无关（WebGL 和 2D 降级共用）
import { BallWorld, RB, seeded } from './gacha-physics.js';
import { ShellFloor } from './gacha-floor.js';
import { PALETTE, pad2, visibleCount } from './palette.js';

const io = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/** 机器各部分的尺寸（世界单位，扭蛋直径为 1）。球仓内径随满仓数量变化，出蛋口按扭蛋大小固定。 */
export function machineDims(glass) {
  const Gi = glass, Go = Gi + 0.06;
  const Rb = Go * 0.9, Hb = Math.max(Go * 1.38, 3.5), plinth = 0.16, hc = 0.55;
  const Cy = Hb + 0.04 + Go;                                   // 球仓底刚好落在底座顶面上
  const ri = Math.sqrt(Go * Go - (Cy - Hb - hc) ** 2);         // 金属圈上沿贴着玻璃的半径
  return {
    Gi, Go, Rb, Hb, plinth, hc, Cy, ri, ro: ri + 0.3,
    crankY: Hb * 0.66, mouthY: Hb * 0.25, mouthW: 1.36, mouthH: 1.16,
    height: Cy + Go + 0.14, width: 2 * Math.max(Go, Rb + 0.12),
  };
}

/**
 * 一块文字区域实际占到的范围（CSS 像素；bottom 按页面顶部算，滚动不影响）。
 * 文字取行盒（块级标题的盒子总是撑满整栏，用它会把右边能放机器的空间全算成被占用）；
 * 控件和带底色、描边的元素取边框盒——按钮的字会在"扭一个"和"验证中…"之间换，量字的话一提交机器就跳一下。
 */
const SOLID = new Set(['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'IMG', 'svg', 'CANVAS', 'VIDEO']);
export function inkBox(el) {
  let right = 0, bottom = 0;
  const range = document.createRange(), sy = window.scrollY;
  const add = (rects) => { for (const q of rects) if (q.width > 1 && q.height > 1) { right = Math.max(right, q.right); bottom = Math.max(bottom, q.bottom + sy); } };
  const walk = (node) => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) { if (c.data.trim()) { range.selectNodeContents(c); add(range.getClientRects()); } }
      else if (c.nodeType === 1) {
        if (SOLID.has(c.tagName)) { add(c.getClientRects()); continue; }
        const s = getComputedStyle(c);
        if (s.display === 'none' || s.visibility === 'hidden') continue;
        const boxed = !/^(transparent|rgba\(.*, 0\))$/.test(s.backgroundColor) || (s.borderStyle !== 'none' && parseFloat(s.borderWidth) > 0);
        if (boxed || !(c.firstElementChild || c.textContent.trim())) add(c.getClientRects());
        if (!SOLID.has(c.tagName)) walk(c);
      }
    }
  };
  walk(el);
  return { right, bottom };
}

/**
 * 活动页里机器站在哪、多大（W×H 是画面的 CSS 像素，ratio 是机器的宽高比，box 是文字的范围）。
 * 文字右边和文字下面各算一个能放下的最大高度，哪边大站哪边；两边都太挤就退到 0.3 屏高，宁可压一点字。
 * 返回 fH（机器高度 / 画面高度）、cx（机器中线）和 bottom（机器底边），后两个是 CSS 像素。
 */
export function roomSpot(W, H, ratio, box) {
  const a = W / H, margin = Math.max(16, W * 0.03);
  const left = box ? box.right + Math.max(28, W * 0.025) : W * 0.5;
  const freeW = W - margin - left;
  const fR = Math.min(0.74, freeW / ratio / H);
  const top = box ? box.bottom + 24 : H * 0.5;
  const fB = Math.min(a < 0.9 ? 0.42 : 0.52, (H * 0.945 - top) / H, (W * 0.86) / ratio / H);
  if (a >= 0.9 && fR >= fB) {
    const fH = Math.max(fR, 0.3), half = (fH * H * ratio) / 2;
    const want = (W * ((a > 1.7 ? 0.47 : 0.5) + 1)) / 2;                 // 宽屏时的默认站位：右半边偏中
    const cx = Math.min(Math.max(want, left + half), W - margin - half);
    return { fH, cx, bottom: H * 0.88 };                                 // 底下留一条地面给散落的空壳
  }
  return { fH: Math.max(fB, 0.3), cx: W / 2, bottom: H * 0.945 };   // 底下留一条地面给散落的空壳
}

export class GachaCore {
  constructor({ cap = 48 } = {}) {
    this.cap = cap;
    this.world = new BallWorld(cap + 8);
    this.cfg = null;
    this.colorOf = new Uint8Array(cap + 8);
    this.ground = new ShellFloor();   // 机器脚下的空壳（领走一颗落一个，有上限）
    this.frost = 0;              // 0..1 冻结程度（限流、封存）
    this.frostTarget = 0;
    this.art = { big: '00', small: '' };
    this.aspect = 1.6;
    this.reduced = false;
    this.glass = 0;
    this.dims = null;
    this.tint = 0;               // 机身微微带一点这个活动的颜色
    this.crank = 0;              // 旋钮角度（弧度，顺时针为正）
    this.crankFrom = 0; this.crankTo = 0; this.crankT = 1; this.crankDur = 1;
    this.rattle = 0;             // 机身晃动 0..1
    this.slot = 0;               // 投币口亮度 0..1
  }

  /** 活动页：盯着文字区域，文字的范围变了（倒计时换成输入框、出了提示……）就重新摆机器 */
  watchText(el) {
    this.textEl = el || null;
    this.textBox = null;
    if (!el || typeof MutationObserver === 'undefined') return;
    const kick = () => { clearTimeout(this.textT); this.textT = setTimeout(() => this.textChanged(), 150); };
    this.textMo = new MutationObserver(kick);
    this.textMo.observe(el, { childList: true, subtree: true, characterData: true });
    document.fonts?.ready.then(kick);
  }
  textChanged() {
    if (this.dead || !this.textEl || !this.dims) return;
    const b = inkBox(this.textEl), o = this.textBox;
    if (o && Math.abs(b.right - o.right) < 12 && Math.abs(b.bottom - o.bottom) < 30) return;
    if (this.hero) { this.textT = setTimeout(() => this.textChanged(), 600); return; }   // 揭晓途中不挪机器
    this.fit();
  }
  unwatchText() { this.textMo?.disconnect(); clearTimeout(this.textT); }
  /** fit() 用：画面 W×H（CSS 像素）里机器的站位；不在活动页右侧构图时返回 null */
  spot(W, H) {
    if (!this.direct || this.artAlign !== 'right' || !this.dims || !(W > 1 && H > 1)) return null;
    this.textBox = this.textEl ? inkBox(this.textEl) : null;
    return roomSpot(W, H, this.dims.width / this.dims.height, this.textBox);
  }

  /** cfg: { seed, total, remaining, status: 'active'|'upcoming'|'ended'|'idle'|'mine', frozen? } */
  set(cfg) {
    const prev = this.cfg;
    this.cfg = cfg;
    const w = this.world, cap = this.cap, { total, remaining, status } = cfg;
    // 球仓里是还剩的，地上的空壳是已经被领走的（同样按比例映射，地上另有上限）
    let mode = 'pile', count = visibleCount(remaining, total, cap), spent = visibleCount(total - remaining, total, cap), frost = 0, big = pad2(remaining);
    if (status === 'idle') { count = 0; spent = 5; big = '00'; }
    else if (status === 'mine') { count = Math.min(total, cap); spent = 0; big = pad2(total); }
    else if (status === 'upcoming') { mode = 'float'; count = visibleCount(total, total, cap); spent = 0; big = pad2(total); }
    else if (status === 'ended') frost = 1;
    this.art = { big, small: status === 'idle' ? '' : '/ ' + total };
    this.frostTarget = Math.max(frost, cfg.frozen ? 1 : 0);
    w.frozen = !!cfg.frozen;

    const same = prev && prev.seed === cfg.seed && this.mode === mode;
    if (same) {
      // 同一台机器的数量变化：少了就自己转一圈、从底部漏走几颗（空壳随后从出蛋口滚出来散到地上），多了就从顶上再落几颗
      const live = this.liveCount();
      if (count < live) {
        for (let i = 0; i < live - count; i++) {
          const id = w.take();
          if (id >= 0) this.ground.eject(this.colorOf[id], 0.5 + i * 0.35);
        }
        this.turn();
        w.stir(0.6, 0.8);
      } else if (count > live) this.spawn(count - live);
      this.onArt?.();
      return;
    }
    this.mode = mode;
    this.fullCount = Math.max(count, visibleCount(total, total, cap));
    w.mode = mode;
    w.clear();
    this.rand = seeded(String(cfg.seed));
    this.tint = Math.floor(this.rand() * PALETTE.length);
    this.nextId = 0;
    this.glass = Math.min(2.95, Math.max(2.3, Math.cbrt(0.5 * Math.max(1, this.fullCount))));
    this.dims = machineDims(this.glass);
    w.radius = this.glass - RB;
    this.ground.reduced = this.reduced;
    this.ground.reset(cfg.seed, this.dims, spent);
    this.layout?.();
    this.spawn(count);
    if (this.reduced) w.settle();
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

  /** 转旋钮：连续调用会接着上一次的终点继续转 */
  turn(amount = Math.PI * 2, dur = 1.1) {
    const to = (this.crankT < 1 ? this.crankTo : this.crank) + amount;
    if (this.reduced) { this.crank = this.crankTo = to; this.crankT = 1; return; }
    this.crankFrom = this.crank; this.crankTo = to; this.crankT = 0; this.crankDur = dur;
  }

  get animating() { return this.crankT < 1 || this.rattle > 0 || this.slot > 0 || this.ground.busy; }

  tick(dt) {
    this.frost += (this.frostTarget - this.frost) * Math.min(1, dt * 3);
    if (this.crankT < 1) {
      this.crankT = Math.min(1, this.crankT + dt / this.crankDur);
      this.crank = this.crankFrom + (this.crankTo - this.crankFrom) * io(this.crankT);
    }
    if (this.rattle > 0) this.rattle = Math.max(0, this.rattle - dt * 2.2);
    if (this.slot > 0) this.slot = Math.max(0, this.slot - dt * 1.4);
    this.ground.tick(dt);
    return this.world.step(dt);
  }

  /* 交互：和胶囊池同名，页面不用区分 */
  stir() { if (this.cfg?.frozen) return; this.turn(Math.PI / 3, 0.5); this.world.stir(0.45, 0.4); }
  shock(s = 1) { this.rattle = 1; this.world.shock(s); }
  coin() { this.slot = 1; this.stir(); }
}
