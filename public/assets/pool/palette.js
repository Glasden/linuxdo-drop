// 胶囊的颜色池：几种低饱和度的颜色，每颗随机取一种
export const PALETTE = [
  '#8fa3b8', // 雾蓝
  '#9fb19c', // 鼠尾草
  '#c9a7a2', // 藕粉
  '#d3c7b1', // 燕麦
  '#a99fbd', // 香芋
  '#86a8a6', // 灰青
  '#bd9479', // 陶土
  '#deddd5', // 月白
  '#5a5e68', // 炭灰
];

/** 字符串 -> 稳定的伪随机序列（同一个活动每次打开都是同一池颜色） */
export { seeded } from './physics.js';

export const pad2 = (n) => String(Math.max(0, n | 0)).padStart(2, '0');

/** 库存数量 -> 画面里的胶囊数量：不超过上限时一颗对一份，超过时按比例映射 */
export function visibleCount(count, total, cap) {
  if (count <= 0 || total <= 0) return 0;
  if (total <= cap) return Math.min(count, cap);
  return Math.max(1, Math.round((count / total) * cap));
}
