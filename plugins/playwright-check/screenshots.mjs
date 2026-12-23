import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const screenshotSelectionSchema = z.strictObject({
  images: z.array(z.strictObject({
    id: z.string().regex(/^shot_[a-f0-9]{16}$/u),
    label: z.string().trim().min(1).max(28).regex(/^[^\p{Cc}\p{Cf}]+$/u).optional()
      .describe('Optional short state label for this tile in a grid.'),
  })).min(1).max(9),
  layout: z.enum(['gallery', 'grid']).default('gallery'),
});
export const screenshotSelectionShape = screenshotSelectionSchema.shape;
export const screenshotSelection = input => screenshotSelectionSchema.safeParse(input).data;

async function contactSheet(images, attachments, signal) {
  const { default: sharp } = await import('sharp');
  const columns = images.length <= 4 ? 2 : 3;
  const rows = Math.ceil(images.length / columns);
  const width = Math.floor(1800 / columns);
  const height = Math.floor(width * 0.625);
  const layers = [];
  for (const [index, { attachment, label }] of images.entries()) {
    signal.throwIfAborted();
    const { data } = await attachments.readImage(attachment, signal);
    const left = index % columns * width;
    const top = Math.floor(index / columns) * (height + 40);
    const input = await sharp(data).resize(width - 12, height, { fit: 'contain', background: 'white' }).png().toBuffer();
    layers.push({ input, left: left + 6, top });
    const name = label ?? `${attachment.width} × ${attachment.height}`;
    const escaped = name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const caption = `<svg width="${width}" height="40" xmlns="http://www.w3.org/2000/svg"><text x="10" y="26"
      font-family="Segoe UI,Microsoft YaHei,sans-serif" font-size="18" fill="#222">${index + 1}. ${escaped}</text></svg>`;
    layers.push({ input: Buffer.from(caption), left, top: top + height });
  }
  signal.throwIfAborted();
  const data = await sharp({ create: { width: width * columns, height: rows * (height + 40), channels: 3, background: '#f5f6f8' } })
    .composite(layers).jpeg({ quality: 90 }).toBuffer();
  signal.throwIfAborted();
  const mediaType = 'image/jpeg';
  const attachment = await attachments.saveImage({ data, mediaType, name: `验收总览-${columns}x${rows}.jpg` });
  return { attachment, data, mediaType };
}

// Expose turn-local handles rather than file paths or global attachment hashes.
export function createScreenshotSelection(attachments, signal) {
  const available = new Map();
  const revoked = new Set();
  let selected = [];
  let busy = false;
  const current = () => selected.map(row => row.attachment);
  return {
    register(frames, source) {
      if (revoked.has(source)) throw new Error('本轮截图授权已经失效。');
      return frames.map(({ attachment }) => {
        const id = 'shot_' + randomUUID().replaceAll('-', '').slice(0, 16);
        available.set(id, { attachment, source });
        return { id, width: attachment.width, height: attachment.height };
      });
    },
    revoke(source) {
      revoked.add(source);
      for (const [id, row] of available) if (row.source === source) available.delete(id);
      // A gallery can lose individual frames. A composite still contains every source.
      selected = selected.filter(row => row.ids.every(id => available.has(id)));
    },
    async present({ images, layout }, toolSignal) {
      if (busy) throw new Error('请等待上一组验收截图处理完成。');
      const live = AbortSignal.any([signal, toolSignal].filter(Boolean));
      live.throwIfAborted();
      const sources = images.map(({ id, label }) => ({ attachment: available.get(id)?.attachment, label }));
      if (sources.some(row => !row.attachment)) throw new Error('只能选用本轮验收返回的截图编号。');
      if (new Set(images.map(row => row.id)).size !== images.length) throw new Error('请移除重复的截图编号。');
      busy = true;
      try {
        const grid = layout === 'grid' && sources.length > 1;
        const frames = grid ? [await contactSheet(sources, attachments, live)] : [];
        if (!grid) {
          for (const { attachment } of sources) await attachments.readImage(attachment, live);
        }
        live.throwIfAborted();
        if (images.some(({ id }) => !available.has(id))) throw new Error('本轮截图已经过期。');
        selected = grid ? [{ attachment: frames[0].attachment, ids: images.map(row => row.id) }]
          : sources.map(({ attachment }, i) => ({ attachment, ids: [images[i].id] }));
        return { status: 'completed', count: selected.length, preview: `已选取 ${sources.length} 张截图用于本轮回复。`, frames };
      } finally {
        busy = false;
      }
    },
    current,
    settle() {
      available.clear();
      revoked.clear();
      const images = current();
      selected = [];
      return images;
    },
  };
}

// An off-screen window can yield a well-formed PNG with a title bar but an
// empty client area. A flat crop may be intentional, so check whole windows only.
export async function verifyWindowScreenshot(data, width, height, region) {
  if (!data.length || data.length > 8 * 1024 * 1024) throw new Error('窗口截图大小异常，请缩小截图范围。');
  const { default: sharp } = await import('sharp');
  const source = sharp(data, { limitInputPixels: 40_000_000 });
  const info = await source.metadata();
  if (info.format !== 'png' || info.width !== width || info.height !== height) throw new Error('窗口截图格式或尺寸无效。');
  if (region && (width !== region.width || height !== region.height)) throw new Error('窗口截图与批准的区域尺寸不一致。');
  if (region || height < 120 || width < 100) {
    await source.resize(1, 1).raw().toBuffer();
    return;
  }
  const top = Math.min(96, Math.floor(height / 3));
  const body = await source.extract({ left: 10, top, width: width - 20, height: height - top - 10 })
    .resize(160, 120, { fit: 'fill' }).flatten().raw().toBuffer({ resolveWithObject: true });
  const { channels } = body.info;
  if (body.data.every((byte, i) => byte === body.data[i % channels])) {
    throw new Error('窗口正文为纯色，无法确认截图有效。请将测试窗口还原到屏幕内，核对内容后重试。');
  }
}
