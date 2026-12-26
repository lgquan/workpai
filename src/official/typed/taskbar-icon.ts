// Small, pixel-aligned numeral masks. Each hex digit is the coverage of white
// over the dark circle, so the icon does not depend on installed fonts or DPI.
const large = [
  '',
  '003fc0 05ffc0 9fdfc0 620fc0 000fc0 000fc0 000fc0 000fc0 000fc0 000fc0',
  '2bffc3 df87fc e6009f 00009f 0002fd 001ee3 00dc20 1fd100 df4444 ffffff',
  '3bffb2 ef78fd b4007f 0003fa 006fe2 0007fb 00007f d5007f ef87fb 3bffb2',
  '0007f5 002ff5 00caf5 06d6f5 1f36f5 9a06f5 ffffff 4448f8 0006f5 0006f5',
  'bffffb d94443 e50000 f8ffb2 fb87fb 10008f 00007f e5009f df87f9 2bffb1',
  '05dfd3 5f96e7 cc0000 f70000 f9dfc2 fe87fb f6007f cc009f 6f87fa 06efa2',
  'ffffff 4444df 0005f6 000cd0 003f50 00ad00 01f700 08f100 0e9000 4f4000',
  '1bffb1 af77fa e5005e 9e44e9 1cffc1 be55eb f5005f f6006f cf88fc 2bffb2',
  '2affb1 bf88fa f700ac f7006f bf78ff 2cfd9f 00008e 0000db 7e69f4 3cfc50',
].map(rows => rows.split(' '));

// Two digits get narrower strokes so adjacent numbers stay separate.
const small = [
  '4efe4 ea09e f303f f202f f202f f303f ea09e 4efe4',
  '00db0 0bfb0 6aeb0 00fb0 00fb0 00fb0 00fb0 00fb0',
  '5efd4 f707f 8004f 000cc 00ad1 09e20 8e200 fffff',
  '5efc2 f709e 0006e 00ec2 001ac 8004f f709f 5efd3',
  '000f3 00bf3 05ef3 0c8f3 8a3f3 fffff 002f3 002f3',
  'bffff d4000 f1000 fefc2 4009e 9004f f709d 5efd2',
  '3cfe4 ca067 f3000 fdfc2 f609e f304f da08e 3dfe3',
  'fffff 0008e 000e7 006f0 00cd0 03f30 09d00 0f600',
  '4efe4 e909e d606d 3efd3 c808c f404f f707f 4efe4',
  '3efd3 e809e f403f e906f 2cfcf 0004f 660ac 4efc2',
].map(rows => rows.split(' '));

// At 100 or more, keep both nines and a plus sign legible at 16 px.
const overflow = [
  '8ff8 8ff8 000', 'f00f f00f 000', 'f00f f00f 0f0', '8fff 8fff fff',
  '000f 000f 0f0', 'a00f a00f 000', '7ff6 7ff6 000',
];

export function taskbarIconBitmap(count: number): Buffer {
  const pixels = Buffer.alloc(16 * 16 * 4);
  if (!Number.isSafeInteger(count) || count < 1) return pixels;
  const rows = count < 10 ? large[count] : count > 99 ? overflow
    : small[Math.floor(count / 10)].map((row, i) => row + '00' + small[count % 10][i]);
  const left = Math.round((16 - rows[0].length) / 2);
  const top = Math.floor((16 - rows.length) / 2);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const offset = (y * 16 + x) * 4;
      const alpha = Math.min(1, Math.max(0, 8.5 - Math.hypot(x - 7.5, y - 7.5)));
      const ink = (parseInt(rows[y - top]?.[x - left], 16) || 0) / 15;
      // Electron on Windows consumes premultiplied BGRA.
      pixels[offset] = Math.round((48 + 207 * ink) * alpha);
      pixels[offset + 1] = Math.round((38 + 217 * ink) * alpha);
      pixels[offset + 2] = Math.round((37 + 218 * ink) * alpha);
      pixels[offset + 3] = Math.round(255 * alpha);
    }
  }
  return pixels;
}
