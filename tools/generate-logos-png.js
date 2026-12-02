import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

function chunk(type, data) {
  const payload = Buffer.concat([Buffer.from(type), data]);
  let crc = -1;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE((crc ^ -1) >>> 0);
  return Buffer.concat([length, payload, checksum]);
}

function roundedRect(x, y, left, top, right, bottom, radius) {
  const dx = Math.max(left + radius - x, 0, x - right + radius);
  const dy = Math.max(top + radius - y, 0, y - bottom + radius);
  return dx * dx + dy * dy <= radius * radius;
}

const transparent = [0, 0, 0, 0];
const rim = [121, 125, 137, 255];
const ink = [18, 19, 22, 255];
const mark = [246, 246, 245, 255];

function sample(x, y) {
  if (!roundedRect(x, y, 7, 7, 121, 121, 17)) return transparent;
  if (!roundedRect(x, y, 9, 9, 119, 119, 15)) return rim;

  const markX = (x - 64) / 0.78 + 64;
  const markY = (y - 64) / 0.78 + 64;
  const edge = Math.min(markX, 128 - markX);
  const bracket = markY >= 16 && markY < 112 && edge >= 15 &&
    edge < (markY < 44 || markY >= 84 ? 55 : 41);
  const center = markX >= 56 && markX < 72 && markY >= 46 && markY < 82;
  return bracket || center ? mark : ink;
}

function createIcon(size) {
  const stride = size * 4 + 1;
  const rows = Buffer.alloc(size * stride);
  const steps = size > 128 ? 2 : 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0, 0];
      for (let sy = 0; sy < steps; sy++) {
        for (let sx = 0; sx < steps; sx++) {
          const [r, g, b, alpha] = sample(
            (x + (sx + 0.5) / steps) * 128 / size,
            (y + (sy + 0.5) / steps) * 128 / size
          );
          sum[0] += r * alpha;
          sum[1] += g * alpha;
          sum[2] += b * alpha;
          sum[3] += alpha;
        }
      }
      if (!sum[3]) continue;
      const offset = y * stride + 1 + x * 4;
      for (let channel = 0; channel < 3; channel++) rows[offset + channel] = Math.round(sum[channel] / sum[3]);
      rows[offset + 3] = Math.round(sum[3] / steps ** 2);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const size of [16, 32, 48, 128, 512]) {
  writeFileSync(new URL('../assets/modus-' + size + 'x' + size + '.png', import.meta.url), createIcon(size));
}
