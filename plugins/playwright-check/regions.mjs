import { z } from 'zod';

export const screenshotRegion = z.strictObject({
  x: z.int().min(0).max(8192), y: z.int().min(0).max(8192),
  width: z.int().min(1).max(8192), height: z.int().min(1).max(8192),
  anchor: z.enum(['top-left', 'top-right']).optional(),
});

export function resolveScreenshotRegion(region, frame) {
  const { x, y, width, height, anchor } = region;
  const left = anchor === 'top-right' ? frame.width - x - width : x;
  if (left < 0 || left + width > frame.width || y + height > frame.height) {
    throw new Error(`截图区域超出画面范围（${frame.width} × ${frame.height} px）。`);
  }
  return { x: left, y, width, height };
}

const windowInput = z.strictObject({
  title: z.string().trim().min(1).max(240).regex(/^[^\p{Cc}\p{Cf}]+$/u).describe('Exact title of the open Windows test window.'),
  region: screenshotRegion.optional().describe('Pixels in the captured window frame. top-right measures x inward from its right edge. Omit for the entire window.'),
});

export const windowScreenshotShape = windowInput.shape;
export const normalizeWindowScreenshot = input => windowInput.safeParse(input).data;
