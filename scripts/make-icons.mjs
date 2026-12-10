/**
 * 生成 PWA/App 图标（零依赖：Node 内置 zlib 手写 PNG 编码）
 * 用法：node scripts/make-icons.mjs
 * 产出：public/icons/icon-512.png、icon-192.png、apple-touch-icon.png(180)
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'public', 'icons');
mkdirSync(outDir, { recursive: true });

/* ---------- CRC32 ---------- */
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ---------- PNG 编码 ---------- */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- 绘制：靛蓝渐变 + 参数方程白色爱心（扫描线填充，边缘锐利） ---------- */
// 经典参数方程：x=16sin³t，y=13cos t−5cos2t−2cos3t−cos4t
const HEART_N = 256;
const HEART = [];
for (let i = 0; i < HEART_N; i++) {
  const t = (i / HEART_N) * Math.PI * 2;
  const x = 16 * Math.pow(Math.sin(t), 3);
  const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
  // 归一化到 [-1,1]：纵向半幅约 17，横向约 16；整体缩放 0.44，中心上移 0.03
  HEART.push([(x / 16) * 0.44, (-y / 17) * 0.44 + 0.03]);
}

/** 在 S×S 分辨率上渲染爱心二值掩码（扫描线奇偶填充） */
function heartMask(S) {
  const mask = new Uint8Array(S * S);
  for (let j = 0; j < S; j++) {
    const ny = ((j + 0.5) / S) * 2 - 1; // 该行中心的归一化 y（向下为正）
    const xs = [];
    for (let i = 0; i < HEART_N; i++) {
      const [x1, y1] = HEART[i];
      const [x2, y2] = HEART[(i + 1) % HEART_N];
      if ((y1 <= ny) !== (y2 <= ny)) {
        const x = x1 + ((ny - y1) / (y2 - y1)) * (x2 - x1);
        xs.push(x);
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.round(((xs[k] + 1) / 2) * S));
      const xb = Math.min(S, Math.round(((xs[k + 1] + 1) / 2) * S));
      for (let i = xa; i < xb; i++) mask[j * S + i] = 1;
    }
  }
  return mask;
}

function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const c1 = [79, 70, 229];    // #4f46e5 靛蓝（沉稳主色）
  const c2 = [30, 58, 138];    // #1e3a8a 深蓝
  const SS = 2;                // 2x 超采样抗锯齿
  const mask = heartMask(size * SS);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // 2×2 盒式降采样得到覆盖率
      let cover = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          cover += mask[(y * SS + sy) * size * SS + (x * SS + sx)];
        }
      }
      cover /= SS * SS;
      const t = (x + y) / (2 * size); // 对角渐变
      const r = Math.round(c1[0] + (c2[0] - c1[0]) * t);
      const g = Math.round(c1[1] + (c2[1] - c1[1]) * t);
      const b = Math.round(c1[2] + (c2[2] - c1[2]) * t);
      const i = (y * size + x) * 4;
      px[i] = Math.round(r + (255 - r) * cover);
      px[i + 1] = Math.round(g + (255 - g) * cover);
      px[i + 2] = Math.round(b + (255 - b) * cover);
      px[i + 3] = 255;
    }
  }
  return px;
}

const targets = [
  ['icon-512.png', 512],
  ['icon-192.png', 192],
  ['apple-touch-icon.png', 180],
];
for (const [name, size] of targets) {
  writeFileSync(join(outDir, name), encodePng(size, size, render(size)));
  console.log('generated', name, size + 'x' + size);
}
