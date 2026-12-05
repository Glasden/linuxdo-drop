// 论坛卡片：/card/<slug>.svg。帖子里的 <picture> 每次打开都会来要这张图，所以份数是实时的。
// 画的是站内同一台扭蛋机（照 public/assets/pool/flat.js 的 2D 正面图），剩余份数印在球仓后面的墙上，
// 已经被领走的变成空壳散在机器脚下（落点同 public/assets/pool/gacha-floor.js）。
// SVG 当图片显示时不能加载外部资源、不跑脚本：数字和拉丁字母用内嵌的字体子集（src/card-fonts.ts），
// 中文用看帖人的系统字体；CSS 动画照常播放（prefers-reduced-motion 下停掉）。
import { CARD_MONO_FONT, CARD_NUM_FONT } from "./card-fonts";
import { DEFAULT_CARD_BRAND } from "./config";
import { formatLdcCents } from "./ldc";
import type { CampaignStatus, CampaignType, PublicLdcInfo, RewardType } from "./types";

export interface CardInput {
  slug: string;
  title: string;
  type: CampaignType;
  reward_type?: RewardType;
  status: CampaignStatus;
  total: number;
  remaining: number;
  starts_at: number | null;
  ends_at: number | null;
  closed_at?: number | null;
  ldc?: (Pick<PublicLdcInfo, "split_mode" | "total_cents" | "unit_cents"> & { held_count?: number }) | null;
  brand?: string;
}

/** SVG 的 viewBox 尺寸；论坛里按 300×400 显示（3:4） */
export const CARD_WIDTH = 720;
export const CARD_HEIGHT = 960;

// 与 public/assets/pool/palette.js、gacha.js 保持一致
const PALETTE = ["#8fa3b8", "#9fb19c", "#c9a7a2", "#d3c7b1", "#a99fbd", "#86a8a6", "#bd9479", "#deddd5", "#5a5e68"];
const BONE = "#d8d4ca", INK = "#1c1d22", MILK = "#f3f1ea", FROST = "#8c96a6";
const ACCENT = "#e4ff54", PAPER = "#f1f0eb";
const RB = 0.5, CAP = 30, FLOOR_CAP = 10;
const PITCH = 0.14, COSP = Math.cos(PITCH), SINP = Math.sin(PITCH);  // 地上的空壳略微俯视着画（同 flat.js）
const W = CARD_WIDTH, H = CARD_HEIGHT, PAD = 48;
const FLOOR = 716, MACHINE_H = 500;
const TZ = 8 * 3600 * 1000;

const CN = '-apple-system,BlinkMacSystemFont,"PingFang SC","HarmonyOS Sans SC","MiSans","Microsoft YaHei","Noto Sans SC",sans-serif';

/** 字符串 -> 稳定的伪随机序列，与 physics.js 的 seeded 相同（同一个活动和站内是同一个机身颜色） */
function seeded(str: string): () => number {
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

function visibleCount(count: number, total: number, cap: number): number {
  if (count <= 0 || total <= 0) return 0;
  if (total <= cap) return Math.min(count, cap);
  return Math.max(1, Math.round((count / total) * cap));
}

const pad2 = (v: number) => String(Math.max(0, Math.floor(v))).padStart(2, "0");
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** 坐标保留一位小数，SVG 小一点 */
const f = (v: number) => String(Math.round(v * 10) / 10);
const f3 = (v: number) => String(Math.round(v * 1000) / 1000);

function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const ch = (s: number) => Math.round(((pa >> s) & 255) * (1 - t) + ((pb >> s) & 255) * t);
  return "#" + ((1 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).slice(1);
}

/** 与 gacha-core.js 的 machineDims 相同（世界单位，扭蛋直径为 1） */
function machineDims(glass: number) {
  const Gi = glass, Go = Gi + 0.06;
  const Rb = Go * 0.9, Hb = Math.max(Go * 1.38, 3.5), plinth = 0.16, hc = 0.55;
  const Cy = Hb + 0.04 + Go;
  const ri = Math.sqrt(Go * Go - (Cy - Hb - hc) ** 2);
  return {
    Gi, Go, Rb, Hb, plinth, hc, Cy, ri, ro: ri + 0.3,
    crankY: Hb * 0.66, mouthY: Hb * 0.25, mouthW: 1.36, mouthH: 1.16,
    height: Cy + Go + 0.14,
  };
}

/** 圆角矩形，四个角各自的半径（左上、右上、右下、左下） */
function rr(x: number, y: number, w: number, h: number, r: number | [number, number, number, number]): string {
  const [a, b, c, d] = typeof r === "number" ? [r, r, r, r] : r;
  const arc = (rad: number, ex: number, ey: number) => (rad ? "A" + f(rad) + " " + f(rad) + " 0 0 1 " + f(ex) + " " + f(ey) : "");
  return "M" + f(x + a) + " " + f(y) + "H" + f(x + w - b) + arc(b, x + w, y + b) + "V" + f(y + h - c) + arc(c, x + w - c, y + h) +
    "H" + f(x + d) + arc(d, x, y + h - d) + "V" + f(y + a) + arc(a, x + a, y) + "Z";
}

/* ---------------- 时间与文字 ---------------- */

const iso8 = (ms: number) => new Date(ms + TZ).toISOString();   // UTC+8 的墙上时间
function when(ms: number, now: number): string {
  const s = iso8(ms);
  return (s.slice(0, 4) === iso8(now).slice(0, 4) ? s.slice(5, 10) : s.slice(0, 10)) + " " + s.slice(11, 16);
}

/** 估一个字符的宽度（em）：SVG 不会自动换行，标题只能按估算折行 */
function charWidth(c: string): number {
  const code = c.codePointAt(0)!;
  if (code >= 0x2e80 || (code >= 0xff00 && code <= 0xffef)) return 1;
  if (c === " ") return 0.28;
  if (/[iljI.,:;'!|]/.test(c)) return 0.28;
  if (/[A-Z0-9mwMW]/.test(c)) return /[mwMW]/.test(c) ? 0.84 : 0.64;
  return 0.54;
}

const WORD = /[A-Za-z0-9\-_'’]/;

function wrap(text: string, size: number, max: number, lines: number): string[] {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  const out: string[] = [];
  let line: string[] = [], width = 0;
  for (let i = 0; i < chars.length; i++) {
    const cw = charWidth(chars[i]) * size;
    if (width + cw > max && line.length) {
      // 英文单词不从中间断：把这一行末尾那半个词挪到下一行
      let carry: string[] = [];
      if (out.length < lines - 1 && WORD.test(chars[i])) {
        let k = line.length - 1;
        while (k >= 0 && WORD.test(line[k])) k--;
        if (k >= 0 && k < line.length - 1) carry = line.splice(k + 1);
      }
      if (out.length === lines - 1) {
        while (line.length && width + size > max) width -= charWidth(line.pop()!) * size;
        out.push(line.join("").trimEnd() + "…");
        return out;
      }
      out.push(line.join("").trimEnd());
      line = carry; width = carry.reduce((sum, c) => sum + charWidth(c) * size, 0);
      if (chars[i] === " ") continue;
    }
    line.push(chars[i]); width += cw;
  }
  if (line.length) out.push(line.join(""));
  return out.length ? out : [""];
}

/* ---------------- 扭蛋 ---------------- */

interface Ball { x: number; y: number; z: number; color: number; ux: number; uy: number; uz: number; }

/** 球仓里的扭蛋位置：密排格点里取最低的那些（带一点抖动，表面不平），或者（未开始时）散在整个球仓里 */
function placeBalls(count: number, inner: number, float: boolean, rand: () => number): Omit<Ball, "color">[] {
  const Rc = inner - RB, cand: { x: number; y: number; z: number; key: number }[] = [];
  const dz = 0.8165, layers = Math.floor(Rc / dz);
  for (let l = -layers; l <= layers; l++) {
    const z = l * dz, ox = (l & 1) * 0.5, oy = (l & 1) * 0.2887;
    for (let row = -6; row <= 6; row++) {
      const y = row * 0.866 + oy;
      for (let col = -6; col <= 6; col++) {
        const x = col + (row & 1) * 0.5 + ox;
        if (x * x + y * y + z * z <= Rc * Rc) cand.push({ x, y, z, key: float ? rand() : y + rand() * 0.5 });
      }
    }
  }
  cand.sort((a, b) => a.key - b.key);
  return cand.slice(0, count).map((p) => {
    const u = 2 * rand() - 1, a = rand() * Math.PI * 2, r = Math.sqrt(1 - u * u);
    return { x: p.x + (rand() - 0.5) * 0.1, y: p.y + (rand() - 0.5) * 0.08, z: p.z, ux: r * Math.cos(a), uy: u, uz: r * Math.sin(a) };
  });
}

/** 一颗扭蛋的正面：奶白的身子，靠帽那一侧是帽色，接缝是随朝向压扁的椭圆（同 flat.js） */
function capsule(b: Ball, cx: number, cy: number, s: number, frost: boolean, Rc: number): string {
  const p = 1 + b.z * 0.035, bx = cx + b.x * s * p, by = cy - b.y * s * p, br = RB * s * p;
  const col = frost ? FROST : PALETTE[b.color];
  const phi = Math.atan2(-b.uy, b.ux);
  const A = [bx + br * Math.cos(phi - Math.PI / 2), by + br * Math.sin(phi - Math.PI / 2)];
  const B = [bx + br * Math.cos(phi + Math.PI / 2), by + br * Math.sin(phi + Math.PI / 2)];
  const cap = "M" + f(A[0]) + " " + f(A[1]) + "A" + f(br) + " " + f(br) + " 0 0 1 " + f(B[0]) + " " + f(B[1]) +
    "A" + f(Math.max(0.01, br * Math.abs(b.uz))) + " " + f(br) + " " + f((phi * 180) / Math.PI) + " 0 " + (b.uz < 0 ? 0 : 1) + " " + f(A[0]) + " " + f(A[1]) + "Z";
  const shade = b.z < 0 ? (-b.z / Rc) * 0.38 : 0;
  return '<circle cx="' + f(bx) + '" cy="' + f(by) + '" r="' + f(br) + '" fill="' + mix(MILK, col, 0.22) + '"/>' +
    '<path d="' + cap + '" fill="' + col + '"/>' +
    '<circle cx="' + f(bx) + '" cy="' + f(by) + '" r="' + f(br) + '" fill="' + (shade ? "#08090b" : "none") + '"' + (shade ? ' fill-opacity="' + f3(shade) + '"' : "") +
    ' stroke="#08090b" stroke-opacity=".5" stroke-width="' + f(Math.max(1, br * 0.07)) + '"/>' +
    '<circle cx="' + f(bx - br * 0.35) + '" cy="' + f(by - br * 0.38) + '" r="' + f(br * 0.16) + '" fill="#fff" fill-opacity=".35"/>';
}

/* ---------------- 地上的空壳（照抄 gacha-floor.js 的 floorSpots / pose，改那边时一起改） ---------------- */

type Quat = [number, number, number, number];
interface Rest { x: number; y: number; z: number; q: Quat; }

function qmul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}
const qaxis = (x: number, y: number, z: number, a: number): Quat => { const s = Math.sin(a / 2); return [x * s, y * s, z * s, Math.cos(a / 2)]; };

/** 半颗壳躺在地上的姿势：帽一半扣着一半仰着，身多数仰着；仰着的可以歪一点 */
function pose(rand: () => number, body: boolean): { y: number; q: Quat } {
  const flip = rand() < (body ? 0.28 : 0.5);
  const bowl = body ? !flip : flip;
  const yaw = rand() * 6.2832, tilt = bowl ? 0.12 + rand() * 0.38 : 0, ta = rand() * 6.2832;
  const y = body ? (bowl ? RB * 0.92 : 0.12) : (bowl ? RB : 0.07);
  const q = qmul(qaxis(0, 1, 0, yaw), qmul(qaxis(Math.cos(ta), 0, Math.sin(ta), tilt), flip ? [1, 0, 0, 0] : [0, 0, 0, 1]));
  return { y, q };
}

/** 每个格子里一个空壳的两半放在哪：绕着底座、偏前方和两侧，从里往外填 */
function floorSpots(seed: string, d: ReturnType<typeof machineDims>): { cap: Rest; body: Rest }[] {
  const rand = seeded(seed + "#floor"), near = d.Rb + 0.72, trayW = d.mouthW / 2 + 0.6, trayZ = d.Rb + 1.05;
  const xMax = d.Rb + 3.4, zMin = -2.6, zMax = d.Rb + 1.6;
  const placed: [number, number, number][] = [], spots: { cap: Rest; body: Rest }[] = [];
  const free = (x: number, z: number, r: number) => {
    if (Math.hypot(x, z) < near || Math.abs(Math.atan2(x, z)) > 2 || Math.abs(x) > xMax || z > zMax) return false;
    if (z > 0 && z < trayZ && Math.abs(x) < trayW) return false;
    for (const p of placed) if ((x - p[0]) ** 2 + (z - p[1]) ** 2 < (r + p[2] + 0.03) ** 2) return false;
    return true;
  };
  for (let i = 0; i < FLOOR_CAP; i++) {
    const side = i < 4 ? (i & 1 ? -1 : 1) : 0;
    let best: number[] | null = null, score = Infinity, found = 0;
    for (let a = 0; a < 1500 && found < 6; a++) {
      const bx = side ? side * rand() * xMax : (rand() * 2 - 1) * xMax, bz = zMin + rand() * (zMax - zMin);
      if (!free(bx, bz, RB * 0.92)) continue;
      const t = rand() * 6.2832, gap = 1.0 + rand() * 0.45;
      const cx = bx + Math.cos(t) * gap, cz = bz + Math.sin(t) * gap;
      if (!free(cx, cz, RB)) continue;
      found++;
      const sc = Math.hypot(bx, bz) + Math.hypot(cx, cz) * 0.6 + rand() * 1.2;
      if (sc < score) { score = sc; best = [bx, bz, cx, cz]; }
    }
    if (!best) {
      const x = (i & 1 ? -1 : 1) * (xMax + 0.6 + i * 0.3);
      best = [x, 0.5, x + 0.6, 1.4];
    }
    const s = { cap: { x: best[2], z: best[3], ...pose(rand, false) }, body: { x: best[0], z: best[1], ...pose(rand, true) } };
    placed.push([s.body.x, s.body.z, RB * 0.92], [s.cap.x, s.cap.z, RB]);
    spots.push(s);
  }
  return spots;
}

interface FloorHalf { x: number; y: number; gy: number; z: number; r: number; fill: string; u: [number, number, number]; }

/** 地上的 n 个空壳，每半颗投到卡片上的位置、大小、朝向，按远近排好 */
function floorHalves(slug: string, d: ReturnType<typeof machineDims>, n: number, cx: number, s: number): FloorHalf[] {
  const spots = floorSpots(slug, d), rand = seeded(slug + "#shells"), out: FloorHalf[] = [];
  for (let i = 0; i < Math.min(n, FLOOR_CAP); i++) {
    const col = PALETTE[Math.floor(rand() * PALETTE.length)];
    for (const [h, body] of [[spots[i].cap, false], [spots[i].body, true]] as const) {
      const [x, y, z, w] = h.q, k = body ? -1 : 1, p = 1 + h.z * 0.035;
      out.push({
        x: cx + h.x * s, y: FLOOR - (h.y * COSP - h.z * SINP) * s, gy: FLOOR + h.z * SINP * s, z: h.z,
        r: (body ? RB * 0.92 : RB) * s * p, fill: body ? mix(MILK, col, 0.22) : col,
        u: [k * 2 * (x * y - w * z), k * (1 - 2 * (x * x + z * z)), k * 2 * (y * z + w * x)],
      });
    }
  }
  return out.sort((a, b) => a.z - b.z);
}

/** 半颗壳的正面（同 flat.js 的 drawHalf）：顶那侧半个圆，口那侧是压扁的口沿；口朝外时看得见里面 */
function floorHalf(h: FloorHalf): string {
  const [ux, uy0, uz0] = h.u, uy = uy0 * COSP - uz0 * SINP, uz = uy0 * SINP + uz0 * COSP;
  const phi = Math.atan2(-uy, ux), e = Math.max(0.01, Math.abs(uz)), r = h.r, deg = f((phi * 180) / Math.PI);
  const ax = h.x + r * Math.cos(phi - Math.PI / 2), ay = h.y + r * Math.sin(phi - Math.PI / 2);
  const bx = h.x + r * Math.cos(phi + Math.PI / 2), by = h.y + r * Math.sin(phi + Math.PI / 2);
  const d = "M" + f(ax) + " " + f(ay) + "A" + f(r) + " " + f(r) + " 0 0 1 " + f(bx) + " " + f(by) +
    "A" + f(r * e) + " " + f(r) + " " + deg + " 0 1 " + f(ax) + " " + f(ay) + "Z";
  // 底色 + 一层上亮下暗的渐变（有点体积感）+ 描边
  let out = '<path d="' + d + '" fill="' + h.fill + '"/><path d="' + d + '" fill="url(#shade)" stroke="#08090b" stroke-opacity=".5" stroke-width="' + f(Math.max(1, r * 0.07)) + '"/>';
  if (uz < 0) {
    out += '<ellipse cx="' + f(h.x) + '" cy="' + f(h.y) + '" rx="' + f(r * e) + '" ry="' + f(r) + '" transform="rotate(' + deg + " " + f(h.x) + " " + f(h.y) +
      ')" fill="' + mix(h.fill, "#08090b", 0.26) + '" stroke="#fff" stroke-opacity=".28" stroke-width="' + f(Math.max(1, r * 0.05)) + '"/>';
  } else {
    out += '<circle cx="' + f(h.x - r * 0.35) + '" cy="' + f(h.y - r * 0.38) + '" r="' + f(r * 0.14) + '" fill="#fff" fill-opacity=".3"/>';
  }
  return out;
}

/* ---------------- 卡片 ---------------- */

export function renderCard(card: CardInput, now: number): string {
  const total = Math.max(0, card.total), remaining = Math.max(0, Math.min(total, card.remaining));
  const heldCount = card.reward_type === "ldc" ? Math.max(0, card.ldc?.held_count ?? 0) : 0;
  const soldOut = remaining <= 0;
  const state = card.status === "upcoming"
    ? "upcoming"
    : card.status === "ended"
      ? "ended"
      : soldOut
        ? (heldCount > 0 ? "held" : "soldout")
        : "active";

  // 机器的状态，同 gacha-core.js 的 set()：球仓里是还剩的，地上的空壳是已经被领走的
  let count = visibleCount(remaining, total, CAP), spent = visibleCount(total - remaining, total, CAP), big = pad2(remaining), frost = false, float = false;
  if (card.status === "upcoming") { float = true; count = visibleCount(total, total, CAP); spent = 0; big = pad2(total); }
  else if (card.status === "ended") frost = true;
  const full = Math.max(count, visibleCount(total, total, CAP));
  const glass = Math.min(2.95, Math.max(2.3, Math.cbrt(0.5 * Math.max(1, full))));
  const d = machineDims(glass);

  const rand = seeded(card.slug);
  const tint = Math.floor(rand() * PALETTE.length);
  const colors = Array.from({ length: count }, () => Math.floor(rand() * PALETTE.length));
  const balls: Ball[] = placeBalls(count, d.Gi, float, seeded(card.slug + "#card"))
    .map((b, i) => ({ ...b, color: colors[i] }))
    .sort((a, b) => a.z - b.z);

  const s = MACHINE_H / d.height, cx = W / 2;
  const X = (x: number) => cx + x * s, Y = (y: number) => FLOOR - y * s;
  const gx = cx, gy = Y(d.Cy), Gr = d.Go * s, Rc = d.Gi - RB;
  const litter = floorHalves(card.slug, d, spent, cx, s);
  const live = state === "active" || state === "upcoming";
  const bone = mix(BONE, PALETTE[tint], 0.24);

  // 墙上的大字：和站内一样立在球仓正后方，三位数时缩小到放得下
  let fs = ((d.Go * 2.5) / 0.72) * s;
  fs = Math.min(fs, (W * 0.9) / (big.length * 0.43));
  const base = gy + fs * 0.36;

  // 文字
  const titleLines = wrap(card.title || "未命名活动", 44, W - PAD * 2, 2);
  const statusText = { upcoming: "未开始", active: "进行中", held: "待激活", soldout: "已领完", ended: "已结束" }[state];
  const isLdc = card.reward_type === "ldc" && card.ldc != null;
  const gateText = card.type === "riddle" ? "谜题" : card.type === "cdk" ? "CDK 兑换" : "直接领取";
  const typeText = isLdc
    ? (card.ldc!.split_mode === "random" ? "LDC 拼手气 · " : "LDC 定额 · ") + formatLdcCents(card.ldc!.total_cents) + " LDC"
    : gateText;
  const descType = isLdc ? typeText + "（" + gateText + "）" : gateText;
  const endedAt = card.closed_at ?? card.ends_at;
  const timeText = state === "upcoming" && card.starts_at !== null ? "开始 " + when(card.starts_at, now)
    : state === "ended" && endedAt !== null ? "结束于 " + when(endedAt, now)
    : card.ends_at !== null ? "截止 " + when(card.ends_at, now) : "长期有效";
  const cta = state === "active"
    ? (isLdc ? "点击抢红包" : "点击去扭一个")
    : "点击查看活动";
  const updated = iso8(now).slice(11, 19);
  const pillW = 24 * Array.from(statusText).length + 62;

  const o: string[] = [];
  o.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '" role="img" aria-labelledby="t d">');
  o.push('<title id="t">' + esc(card.title) + " · " + statusText + '</title><desc id="d">' +
    esc(
      descType + "；" +
      (state === "upcoming"
        ? "共 " + total + " 份"
        : "剩余 " + remaining + "/" + total + " 份" + (state === "held" ? "（" + heldCount + " 份待激活）" : "")) +
      "；" + timeText + "；数据截至 " + updated + "（UTC+8）",
    ) + "</desc>");
  o.push("<style>" +
    '@font-face{font-family:CardNum;font-weight:900;src:url(data:font/woff2;base64,' + CARD_NUM_FONT + ') format("woff2")}' +
    '@font-face{font-family:CardMono;font-weight:500;src:url(data:font/woff2;base64,' + CARD_MONO_FONT + ') format("woff2")}' +
    '.n{font-family:CardNum,"Arial Narrow",sans-serif;font-weight:900;font-stretch:condensed}' +
    ".m{font-family:CardMono,ui-monospace,Menlo,Consolas," + CN + ";font-weight:500}" +
    ".c{font-family:" + CN + "}" +
    "@keyframes crank{0%,15%{transform:rotate(0)}25%,40%{transform:rotate(90deg)}50%,65%{transform:rotate(180deg)}75%,90%{transform:rotate(270deg)}100%{transform:rotate(360deg)}}" +
    "@keyframes slot{0%,100%{opacity:1}50%{opacity:.4}}" +
    "@keyframes ping{0%{transform:scale(1);opacity:.6}100%{transform:scale(2.8);opacity:0}}" +
    "@keyframes bob{0%{transform:translateY(-7px)}100%{transform:translateY(7px)}}" +
    "@keyframes sheen{0%,55%{transform:translateX(" + f(-Gr * 2.4) + "px)}100%{transform:translateX(" + f(Gr * 2.4) + "px)}}" +
    ".crank{transform-origin:" + f(gx) + "px " + f(Y(d.crankY)) + "px;animation:crank 9s cubic-bezier(.65,0,.35,1) infinite}" +
    ".slot{animation:slot 2.6s ease-in-out infinite}" +
    ".ping{transform-box:fill-box;transform-origin:center;animation:ping 2.4s cubic-bezier(.2,.8,.2,1) infinite}" +
    ".b0,.b1,.b2{animation:bob 3.2s ease-in-out infinite alternate}.b1{animation-duration:3.9s;animation-delay:-1.3s}.b2{animation-duration:4.6s;animation-delay:-2.1s}" +
    ".sheen{animation:sheen 7s cubic-bezier(.65,0,.35,1) infinite}" +
    "@media (prefers-reduced-motion:reduce){*{animation:none!important}}" +
    "</style>");

  const fl = FLOOR / H;
  o.push("<defs>" +
    '<clipPath id="card"><rect width="' + W + '" height="' + H + '" rx="30"/></clipPath>' +
    '<linearGradient id="room" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="#101115"/><stop offset="' + f3(fl - 0.09) + '" stop-color="#16171c"/>' +
      '<stop offset="' + f3(fl) + '" stop-color="#1a1b20"/><stop offset="' + f3(fl + 0.1) + '" stop-color="#111216"/>' +
      '<stop offset="1" stop-color="#0b0c0f"/></linearGradient>' +
    '<radialGradient id="pool" cx="' + f(gx) + '" cy="' + f(gy) + '" r="' + f(d.height * s * 0.78) + '" gradientUnits="userSpaceOnUse">' +
      '<stop offset="0" stop-color="#fff" stop-opacity=".085"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>' +
    '<linearGradient id="ink" x1="0" y1="' + f(base - fs * 0.72) + '" x2="0" y2="' + f(base) + '" gradientUnits="userSpaceOnUse">' +
      '<stop offset="0" stop-color="#fff" stop-opacity=".2"/><stop offset="1" stop-color="#fff" stop-opacity=".05"/></linearGradient>' +
    '<radialGradient id="shadow"><stop offset="0" stop-opacity=".5"/><stop offset="1" stop-opacity="0"/></radialGradient>' +
    '<linearGradient id="side" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-opacity=".42"/><stop offset=".35" stop-opacity="0"/>' +
      '<stop offset=".7" stop-opacity=".08"/><stop offset="1" stop-opacity=".5"/></linearGradient>' +
    '<linearGradient id="metal" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#6d7078"/><stop offset=".3" stop-color="#e3e5ea"/>' +
      '<stop offset=".55" stop-color="#9a9da5"/><stop offset="1" stop-color="#55585f"/></linearGradient>' +
    '<linearGradient id="sheenG" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/>' +
      '<stop offset=".5" stop-color="#fff" stop-opacity=".09"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>' +
    '<linearGradient id="metalTop" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#8a8d95"/><stop offset=".32" stop-color="#f4f5f8"/>' +
      '<stop offset=".6" stop-color="#b8bbc2"/><stop offset="1" stop-color="#74777e"/></linearGradient>' +
    '<linearGradient id="collarV" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".22"/><stop offset=".22" stop-color="#fff" stop-opacity="0"/>' +
      '<stop offset=".6" stop-opacity="0"/><stop offset="1" stop-opacity=".34"/></linearGradient>' +
    '<linearGradient id="hole" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#34363d"/><stop offset=".55" stop-color="#0b0c0f"/><stop offset="1" stop-color="#050506"/></linearGradient>' +
    '<linearGradient id="seat" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#050608" stop-opacity="0"/><stop offset="1" stop-color="#050608" stop-opacity=".24"/></linearGradient>' +
    '<radialGradient id="frost"><stop offset="0" stop-color="#dfe6f0" stop-opacity=".1"/><stop offset=".8" stop-color="#dfe6f0" stop-opacity=".2"/>' +
      '<stop offset="1" stop-color="#dfe6f0" stop-opacity=".34"/></radialGradient>' +
    '<filter id="grain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="3"/>' +
      '<feColorMatrix values="0 0 0 0 .92 0 0 0 0 .94 0 0 0 0 .97 0 0 0 1.6 -.75"/><feComposite in2="SourceGraphic" operator="in"/></filter>' +
    '<filter id="glow" x="-300%" y="-60%" width="700%" height="220%"><feGaussianBlur stdDeviation="' + f(0.06 * s) + '"/></filter>' +
    '<clipPath id="globe"><circle cx="' + f(gx) + '" cy="' + f(gy) + '" r="' + f(Gr) + '"/></clipPath>' +
    '<linearGradient id="shade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".16"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/>' +
      '<stop offset="1" stop-color="#000" stop-opacity=".3"/></linearGradient>' +
    "</defs>");

  o.push('<g clip-path="url(#card)">');
  // 暗房：墙、墙角的弧、地面；球仓后面一圈光
  o.push('<rect width="' + W + '" height="' + H + '" fill="url(#room)"/><rect width="' + W + '" height="' + H + '" fill="url(#pool)"/>');
  o.push('<text class="n" x="' + f(cx) + '" y="' + f(base) + '" font-size="' + f(fs) + '" text-anchor="middle" fill="url(#ink)">' + big + "</text>");

  // 地上的影子、托、底座、金属圈
  o.push('<ellipse cx="' + f(cx) + '" cy="' + f(FLOOR) + '" rx="' + f((d.Rb + 0.9) * s) + '" ry="' + f((d.Rb + 0.9) * s * 0.16) + '" fill="url(#shadow)"/>');
  // 地上的空壳：影子先铺好；机器后面那一侧的先画（被机身挡住），前面的等机器画完再画
  for (const h of litter) o.push('<ellipse cx="' + f(h.x) + '" cy="' + f(h.gy) + '" rx="' + f(h.r * 1.3) + '" ry="' + f(h.r * 0.3) + '" fill="url(#shadow)"/>');
  for (const h of litter) if (h.z < 0) o.push(floorHalf(h));
  o.push('<path d="' + rr(X(-d.Rb - 0.12), Y(d.plinth), (d.Rb + 0.12) * 2 * s, d.plinth * s, 0.05 * s) + '" fill="' + INK + '"/>');
  const body = rr(X(-d.Rb), Y(d.Hb), d.Rb * 2 * s, (d.Hb - d.plinth) * s, [0.5 * s, 0.5 * s, 0, 0]);
  o.push('<path d="' + body + '" fill="' + bone + '"/><path d="' + body + '" fill="url(#side)"/>');

  // 金属圈：球仓坐在圈里，所以圈的前半挡住球仓下沿和沉在底下的扭蛋。机器是正面图，只有这道圈带一点
  // 俯视（同地上空壳的 PITCH），看得见圈顶的一圈环面：后半在玻璃后面先画，前半和正面等球仓画完再盖上去
  const Lt = Y(d.Hb + d.hc), Lb = Y(d.Hb), RO = d.ro * s, RI = (d.ri - 0.02) * s, eo = RO * SINP, ei = RI * SINP;
  const lip = (y: number, rx: number, ry: number, front: boolean) =>
    "M" + f(cx - rx) + " " + f(y) + "A" + f(rx) + " " + f(ry) + " 0 0 " + (front ? 0 : 1) + " " + f(cx + rx) + " " + f(y);
  // 圈在机身顶上压出的一道影子
  o.push('<ellipse cx="' + f(cx) + '" cy="' + f(Lb + eo * 0.7) + '" rx="' + f(RO * 1.1) + '" ry="' + f(eo + 0.12 * s) + '" fill="url(#shadow)"/>');
  o.push('<ellipse cx="' + f(cx) + '" cy="' + f(Lt) + '" rx="' + f(RO) + '" ry="' + f(eo) + '" fill="url(#metalTop)"/>');
  o.push('<ellipse cx="' + f(cx) + '" cy="' + f(Lt) + '" rx="' + f(RI) + '" ry="' + f(ei) + '" fill="url(#hole)"/>');
  o.push('<path d="' + lip(Lt, RO, eo, false) + '" fill="none" stroke="#fff" stroke-opacity=".2" stroke-width="1.5"/>');
  o.push('<path d="' + lip(Lt, RI, ei, false) + '" fill="none" stroke="#fff" stroke-opacity=".14" stroke-width="1.5"/>');
  // 圈里那截玻璃的底，隐约反一道光
  o.push('<path d="' + lip(Lt - ei * 0.2, RI * 0.82, ei * 0.82, true) + '" fill="none" stroke="#fff" stroke-opacity=".1" stroke-width="' + f(0.05 * s) + '" stroke-linecap="round"/>');

  // 球仓：底色、扭蛋、（封存时）霜、玻璃的边和高光
  o.push('<circle cx="' + f(gx) + '" cy="' + f(gy) + '" r="' + f(Gr) + '" fill="#fff" fill-opacity="' + (frost ? ".07" : ".035") + '"/>');
  o.push('<g clip-path="url(#globe)">');
  balls.forEach((b, i) => {
    const art = capsule(b, gx, gy, s, frost, Rc);
    o.push(float ? '<g class="b' + (i % 3) + '">' + art + "</g>" : art);
  });
  if (frost) {
    o.push('<circle cx="' + f(gx) + '" cy="' + f(gy) + '" r="' + f(Gr) + '" fill="url(#frost)"/>');
    o.push('<rect x="' + f(gx - Gr) + '" y="' + f(gy - Gr) + '" width="' + f(Gr * 2) + '" height="' + f(Gr * 2) + '" fill="#fff" filter="url(#grain)" opacity=".5"/>');
  }
  // 球仓沉进金属圈的那一截暗下去
  o.push('<rect x="' + f(gx - Gr) + '" y="' + f(Lt - 0.7 * s) + '" width="' + f(Gr * 2) + '" height="' + f(0.7 * s + ei + 2) + '" fill="url(#seat)"/>');
  if (live) o.push('<rect class="sheen" x="' + f(gx - Gr * 0.6) + '" y="' + f(gy - Gr) + '" width="' + f(Gr * 1.2) + '" height="' + f(Gr * 2) + '" fill="url(#sheenG)" transform="rotate(18 ' + f(gx) + " " + f(gy) + ')"/>');
  o.push("</g>");
  const arc = (r: number, a0: number, a1: number) =>
    "M" + f(gx + r * Math.cos(a0)) + " " + f(gy + r * Math.sin(a0)) + "A" + f(r) + " " + f(r) + " 0 0 1 " + f(gx + r * Math.cos(a1)) + " " + f(gy + r * Math.sin(a1));
  o.push('<circle cx="' + f(gx) + '" cy="' + f(gy) + '" r="' + f(Gr) + '" fill="none" stroke="#fff" stroke-opacity=".22" stroke-width="' + f(Math.max(1, s * 0.04)) + '"/>');
  o.push('<path d="' + arc(Gr * 0.86, Math.PI * 1.08, Math.PI * 1.36) + '" fill="none" stroke="#fff" stroke-opacity="' + (frost ? ".5" : ".3") + '" stroke-width="' + f(s * 0.12) + '" stroke-linecap="round"/>');
  o.push('<path d="' + arc(Gr * 0.9, Math.PI * 0.12, Math.PI * 0.26) + '" fill="none" stroke="#fff" stroke-opacity=".12" stroke-width="' + f(s * 0.05) + '" stroke-linecap="round"/>');
  // 金属圈的前半：圈顶环面的前一半 + 正面，盖住球仓下沿
  const face = "M" + f(cx - RO) + " " + f(Lt) + "V" + f(Lb) + "A" + f(RO) + " " + f(eo) + " 0 0 0 " + f(cx + RO) + " " + f(Lb) +
    "V" + f(Lt) + "A" + f(RO) + " " + f(eo) + " 0 0 1 " + f(cx - RO) + " " + f(Lt) + "Z";
  const ring = lip(Lt, RO, eo, true) + "L" + f(cx + RI) + " " + f(Lt) + "A" + f(RI) + " " + f(ei) + " 0 0 1 " + f(cx - RI) + " " + f(Lt) + "Z";
  o.push('<path d="' + face + '" fill="url(#metal)"/><path d="' + face + '" fill="url(#collarV)"/>');
  o.push('<path d="' + ring + '" fill="url(#metalTop)"/>');
  o.push('<path d="' + lip(Lt, RI, ei, true) + '" fill="none" stroke="#08090b" stroke-opacity=".75" stroke-width="2.5"/>');
  o.push('<path d="' + lip(Lt, RO, eo, true) + '" fill="none" stroke="#fff" stroke-opacity=".6" stroke-width="2"/>');
  o.push('<path d="' + lip(Lb, RO, eo, true) + '" fill="none" stroke="#08090b" stroke-opacity=".5" stroke-width="2"/>');
  // 顶盖
  o.push('<path d="' + rr(X(-0.56), Y(d.Cy + d.Go + 0.14), 1.12 * s, 0.3 * s, 0.1 * s) + '" fill="' + INK + '"/>');
  o.push('<path d="M' + f(X(-0.44)) + " " + f(Y(d.Cy + d.Go + 0.14) + 1.5) + "H" + f(X(0.44)) + '" stroke="#fff" stroke-opacity=".16" stroke-width="2" stroke-linecap="round"/>');

  // 旋钮：墨色底座 + 骨白转盘 + 握把，握把一端一颗强调色的点；进行中时隔一会儿咔哒转一格
  const ky = Y(d.crankY);
  o.push('<circle cx="' + f(gx) + '" cy="' + f(ky) + '" r="' + f(0.76 * s) + '" fill="' + INK + '"/><circle cx="' + f(gx) + '" cy="' + f(ky) + '" r="' + f(0.6 * s) + '" fill="' + bone + '"/>');
  o.push("<g" + (state === "active" ? ' class="crank"' : "") + '><line x1="' + f(gx - 0.41 * s) + '" y1="' + f(ky) + '" x2="' + f(gx + 0.41 * s) + '" y2="' + f(ky) +
    '" stroke="' + INK + '" stroke-width="' + f(0.3 * s) + '" stroke-linecap="round"/><circle cx="' + f(gx + 0.42 * s) + '" cy="' + f(ky) + '" r="' + f(0.085 * s) + '" fill="' + (frost ? FROST : ACCENT) + '"/></g>');
  // 投币口：全场唯一一处发光的强调色
  o.push('<path d="' + rr(X(1.1), Y(d.crankY + 0.37), 0.2 * s, 0.66 * s, 0.1 * s) + '" fill="' + INK + '"/>');
  const slot = rr(X(1.183), Y(d.crankY + 0.23), 0.034 * s, 0.38 * s, 0.017 * s);
  if (live) o.push('<g class="slot"><path d="' + slot + '" fill="' + ACCENT + '" filter="url(#glow)"/><path d="' + slot + '" fill="' + ACCENT + '"/></g>');
  else o.push('<path d="' + slot + '" fill="' + ACCENT + '" opacity=".18"/>');
  // 出蛋口与托盘
  const mw = d.mouthW, mh = d.mouthH;
  o.push('<path d="' + rr(X(-mw / 2 - 0.11), Y(d.mouthY + mh / 2 + 0.11), (mw + 0.22) * s, (mh + 0.22) * s, 0.28 * s) + '" fill="' + INK + '"/>');
  o.push('<path d="' + rr(X(-mw / 2), Y(d.mouthY + mh / 2), mw * s, mh * s, 0.2 * s) + '" fill="#060608"/>');
  o.push('<path d="' + rr(X(-mw / 2 + 0.04), Y(d.mouthY + mh / 2 - 0.04), (mw - 0.08) * s, (mh - 0.1) * s, 0.16 * s) + '" fill="#2a2c33" fill-opacity=".75"/>');
  o.push('<path d="' + rr(X(-mw / 2 - 0.07), Y(d.mouthY - mh / 2 + 0.06), (mw + 0.14) * s, 0.24 * s, 0.1 * s) + '" fill="#26272d"/>');
  for (const h of litter) if (h.z >= 0) o.push(floorHalf(h));

  // 顶部：站名 + 状态
  const brand = card.brand?.trim() || DEFAULT_CARD_BRAND;
  o.push('<text class="m" x="' + PAD + '" y="66" font-size="22" letter-spacing="3" fill="' + PAPER + '" fill-opacity=".5">' + esc(brand) + "</text>");
  const px = W - PAD - pillW;
  o.push('<g transform="translate(' + px + ' 36)"><rect width="' + pillW + '" height="42" rx="21" fill="' + PAPER + '" fill-opacity=".06" stroke="' + PAPER + '" stroke-opacity=".16"/>');
  if (state === "active") o.push('<circle class="ping" cx="23" cy="21" r="6" fill="' + ACCENT + '"/><circle cx="23" cy="21" r="6" fill="' + ACCENT + '"/>');
  else if (state === "upcoming") o.push('<circle cx="23" cy="21" r="5.5" fill="none" stroke="' + PAPER + '" stroke-width="2"/>');
  else if (state === "held") o.push('<circle cx="23" cy="21" r="5.5" fill="none" stroke="' + ACCENT + '" stroke-width="2"/>');
  else o.push('<circle cx="23" cy="21" r="6" fill="' + PAPER + '" fill-opacity=".35"/>');
  o.push('<text class="c" x="40" y="29.5" font-size="24" font-weight="600" fill="' + PAPER + '" fill-opacity="' + (live || state === "held" ? ".92" : ".6") + '">' + statusText + "</text></g>");
  o.push('<text class="c" font-size="44" font-weight="700" fill="' + PAPER + '">' +
    titleLines.map((l, i) => '<tspan x="' + PAD + '" y="' + (140 + i * 54) + '">' + esc(l) + "</tspan>").join("") + "</text>");

  // 底部：剩余份数、类型和时间、入口
  o.push('<text class="c" x="' + PAD + '" y="772" font-size="26" fill="' + PAPER + '" fill-opacity=".5">' + (state === "upcoming" ? "份数" : "剩余份数") + "</text>");
  o.push('<text class="n" x="' + PAD + '" y="860" font-size="104" fill="' + (state === "active" ? PAPER : mix(PAPER, "#14151a", 0.35)) + '">' +
    (state === "upcoming" ? total : remaining) + (state === "upcoming" ? "" : '<tspan font-size="44" fill="' + PAPER + '" fill-opacity=".42" dx="12">/ ' + total + "</tspan>") + "</text>");
  o.push('<text class="c" x="' + (W - PAD) + '" y="818" font-size="26" text-anchor="end" fill="' + PAPER + '" fill-opacity=".5">' + esc(typeText) + "</text>");
  o.push('<text class="m" x="' + (W - PAD) + '" y="858" font-size="26" text-anchor="end" fill="' + PAPER + '" fill-opacity=".86">' + esc(timeText) + "</text>");
  o.push('<path d="M' + PAD + " 892H" + (W - PAD) + '" stroke="' + PAPER + '" stroke-opacity=".12" stroke-width="2"/>');
  o.push('<text class="c" x="' + PAD + '" y="930" font-size="26" font-weight="600" fill="' + (state === "active" ? ACCENT : PAPER) + '"' + (state === "active" ? "" : ' fill-opacity=".7"') + ">" + cta + " ↗</text>");
  o.push('<text class="m" x="' + (W - PAD) + '" y="929" font-size="22" text-anchor="end" fill="' + PAPER + '" fill-opacity=".4">更新 ' + updated + " · UTC+8</text>");
  o.push("</g>");
  o.push('<rect x="1" y="1" width="' + (W - 2) + '" height="' + (H - 2) + '" rx="29" fill="none" stroke="' + PAPER + '" stroke-opacity=".08" stroke-width="2"/>');
  o.push("</svg>");
  return o.join("");
}
