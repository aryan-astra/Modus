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

function bracket(x, y, outline) {
  return roundedRect(x, y, 11 - outline, 16 - outline, 25 + outline, 112 + outline, 4 + outline) ||
    roundedRect(x, y, 11 - outline, 16 - outline, 46 + outline, 31 + outline, 4 + outline) ||
    roundedRect(x, y, 11 - outline, 97 - outline, 46 + outline, 112 + outline, 4 + outline);
}

const dots = [
  [48, 47, 4.7], [64, 47, 5.3], [80, 47, 4.7],
  [48, 64, 4.7], [64, 64, 7.6], [80, 64, 4.7],
  [48, 81, 4.7], [64, 81, 5.3], [80, 81, 4.7],
];

function sample(x, y, size) {
  const edge = Math.min(x, 128 - x);
  if (bracket(edge, y, 0)) {
    const blend = (y - 16) / 96;
    return [Math.round(99 - 42 * blend), Math.round(155 - 44 * blend), Math.round(250 - 17 * blend), 255];
  }
  if (bracket(edge, y, 1.7)) return [32, 65, 156, 255];

  for (const [cx, cy, radius] of dots) {
    if (size <= 16 && (cx !== 64 || cy !== 64)) continue;
    const distance = Math.hypot(x - cx, y - cy);
    if (distance <= radius) return cx === 64 && cy === 64 ? [62, 121, 252, 255] : [91, 143, 241, 255];
    if (distance <= radius + (size > 32 ? 2.4 : 0)) return [110, 170, 255, 65];
  }
  return [0, 0, 0, 0];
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
            (y + (sy + 0.5) / steps) * 128 / size, size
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
