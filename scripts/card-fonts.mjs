// 论坛卡片（src/card.ts）内嵌的字体：SVG 当图片显示时不能加载外部字体，只能把用到的字形以 base64 塞进去。
// 只取卡片上会出现的字符，变体轴固定成一个实例（Archivo 900 / 最窄，Geist Mono 500），生成 src/card-fonts.ts。
// 由 npm run vendor 调用，也可以单独跑：node scripts/card-fonts.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import subsetFont from 'subset-font';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = (p) => readFileSync(join(root, 'node_modules', p));

const num = await subsetFont(nm('@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2'), '0123456789/ ', {
  targetFormat: 'woff2', variationAxes: { wght: 900, wdth: 62 },
});
const mono = await subsetFont(nm('@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2'),
  ' 0123456789:-/.+·ABCDEFGHIJKLMNOPQRSTUVWXYZ', { targetFormat: 'woff2', variationAxes: { wght: 500 } });

writeFileSync(join(root, 'src/card-fonts.ts'),
  '// 由 scripts/card-fonts.mjs 生成，不要手改。Archivo、Geist Mono 均为 SIL Open Font License 1.1。\n' +
  'export const CARD_NUM_FONT = "' + num.toString('base64') + '";\n' +
  'export const CARD_MONO_FONT = "' + mono.toString('base64') + '";\n');
console.log('card fonts ok:', num.length, '+', mono.length, 'bytes');
