// 生成 public/assets/vendor 下的自托管依赖：three.js（摇树 + 压缩）和字体。
// 前端本身不需要构建；只有升级 three 或字体时才跑一次：npm run vendor
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = (p) => join(root, 'node_modules', p);
const out = join(root, 'public/assets/vendor');
mkdirSync(join(out, 'fonts'), { recursive: true });

const three = JSON.parse(readFileSync(nm('three/package.json'), 'utf8'));
const tmp = join(out, 'three.build.tmp');
const r = spawnSync('npx', ['esbuild', join(root, 'scripts/three-entry.js'), '--bundle', '--format=esm', '--minify',
  '--target=es2022', '--legal-comments=none', '--banner:js=/* three.js ' + three.version + ' | MIT | https://threejs.org */',
  '--outfile=' + tmp], { stdio: 'inherit', cwd: root });
if (r.status !== 0) process.exit(r.status ?? 1);
// 文件名带内容哈希：_headers 里对它是永久缓存，导出列表一变就必须换名字
const hash = createHash('sha256').update(readFileSync(tmp)).digest('hex').slice(0, 8);
const threeFile = 'three-r' + three.version.split('.')[1] + '.' + hash + '.min.js';
for (const f of readdirSync(out)) if (/^three-r[\w.]+\.min\.js$/.test(f)) rmSync(join(out, f));
renameSync(tmp, join(out, threeFile));
const stage = join(root, 'public/assets/pool/stage.js');
writeFileSync(stage, readFileSync(stage, 'utf8').replace(/\.\.\/vendor\/three-r[\w.]+\.min\.js/, '../vendor/' + threeFile));

const fonts = [
  ['@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2', 'archivo-latin.woff2'],
  ['@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2', 'geist-mono-latin.woff2'],
];
for (const [src, dst] of fonts) cpSync(nm(src), join(out, 'fonts', dst));
writeFileSync(join(out, 'fonts/LICENSE.txt'),
  'Archivo — Copyright The Archivo Project Authors — SIL Open Font License 1.1\n' +
  'Geist Mono — Copyright Vercel, in collaboration with basement.studio — SIL Open Font License 1.1\n' +
  'https://openfontlicense.org\n');
console.log('vendor ok:', threeFile, fonts.map((f) => f[1]).join(', '));
await import('./card-fonts.mjs');
