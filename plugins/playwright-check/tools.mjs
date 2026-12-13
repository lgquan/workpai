import { randomUUID } from 'node:crypto';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { localSiteUrl } from './local-proxy.mjs';
import { normalizeWindowScreenshot, screenshotRegion, windowScreenshotShape } from './regions.mjs';

export const playwrightServer = 'workpai_playwright';
export const playwrightTool = `mcp__${playwrightServer}__check_site`;
export const windowScreenshotTool = `mcp__${playwrightServer}__capture_test_window`;
export const playwrightApproval = 'PlaywrightCheck';
export const windowScreenshotApproval = 'WindowScreenshot';
export const playwrightRunMs = 90_000;

const target = z.strictObject({
  by: z.enum(['role', 'text', 'label', 'test_id']),
  value: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(200).optional(),
}).refine(({ by, name }) => !name || by === 'role', 'name is the accessible name for a role locator');
const step = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('click'), target }),
  z.strictObject({ action: z.literal('fill'), target, text: z.string().max(4000) }),
  z.strictObject({ action: z.literal('press'), target, key: z.string().min(1).max(40) }),
  z.strictObject({ action: z.literal('wait_for'), target }),
]);

const inputSchema = z.strictObject({
  url: z.string().max(2000).refine(localSiteUrl).describe('Local project HTTP(S) URL with an explicit port, e.g. http://127.0.0.1:5173/.'),
  viewports: z.array(z.strictObject({ width: z.int().min(280).max(1920), height: z.int().min(240).max(1600) }))
    .min(1).max(4).default([{ width: 1440, height: 900 }]),
  steps: z.array(step).max(12).default([]).describe('Run in order in each fresh viewport. Use role (value=ARIA role and optional name), text, label, or test_id. wait_for checks visibility.'),
  screenshot: z.union([z.boolean(), z.strictObject({ target }), z.strictObject({ region: screenshotRegion })]).default(true)
    .describe('After the last step, true captures the viewport, false skips capture, {target} captures one located element, and {region} crops using viewport CSS pixels.'),
});

export function playwrightInput(input) {
  return inputSchema.safeParse(input).data;
}

export function createPlaywrightServer(checkSite, approvalMs, captureTestWindow, { imageHandler }) {
  return createSdkMcpServer({ name: playwrightServer, alwaysLoad: true, timeout: approvalMs + playwrightRunMs + 5000,
    tools: [tool('check_site',
      'Verify a running project website in a fresh headless browser. The host applies the current session permission and requests one-time approval when needed. Repeats the steps in each viewport, checks horizontal overflow, and returns viewport screenshots. Only the specified local origin is accessible. Keep the development server running until the check finishes. If an approved check fails, fix the cause before retrying once.',
      inputSchema.shape, imageHandler(checkSite, playwrightInput, '网页验收'),
      { annotations: { readOnlyHint: false, openWorldHint: false } }),
      ...(captureTestWindow ? [tool('capture_test_window',
        'Capture one open Windows test window by exact title, including its native title-bar buttons. Runs directly in Full Access; other access modes require one-time approval. Optionally crop a rectangle in the captured frame. Use anchor top-right for window controls. Keep the window restored and visible. Does not start or operate the app.',
        windowScreenshotShape, imageHandler(captureTestWindow, normalizeWindowScreenshot, '测试窗口截图'),
        { annotations: { readOnlyHint: true, openWorldHint: false } })] : []),
    ],
  });
}

export function createVisualToolResults(acceptsImages) {
  const results = new Map();
  function imageHandler(run, parse, label) {
    return async (input, context) => {
      try {
        const options = parse(input);
        if (!options) throw new Error('截图参数无效。');
        const { frames = [], ...result } = await run(options, context?.signal);
        const images = acceptsImages ? frames.map(({ data, mediaType }) => ({ type: 'image', data: data.toString('base64'), mimeType: mediaType })) : [];
        const token = randomUUID();
        const preview = result.reason ?? result.preview ?? result.viewports?.map(({ width, height, ok, overflow, issue }) =>
          `${width} × ${height} px · ${ok ? (overflow ? '有横向溢出' : '检查完成') : issue}`).join('\n')
          ?? result.checks?.map(({ width, horizontalOverflow, missingImages }) =>
            `${width} × 900 px · ${horizontalOverflow ? '有横向溢出' : '无横向溢出'} · 缺失图片 ${missingImages}`).join('\n');
        results.set(token, { state: ['completed', 'checked'].includes(result.status) ? 'completed' : 'failed', preview,
          images: frames.map(frame => frame.attachment), viewed: images.length > 0 });
        return { content: [{ type: 'text', text: JSON.stringify({ ...result, token,
          ...(frames.length > 0 && !acceptsImages && { imageNote: '截图已保存供用户查看。当前模型不支持图像输入。' }),
        }) }, ...images] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error?.name === 'TimeoutError' ? `${label}超时。` : error.message || `${label}失败。` }] };
      }
    };
  }

  return { imageHandler, takeResult(response) {
    const blocks = Array.isArray(response) ? response : response?.content;
    const text = typeof response === 'string' ? response : blocks?.find(part => part.type === 'text')?.text;
    try {
      const { token } = JSON.parse(text);
      const result = results.get(token);
      results.delete(token);
      return result;
    } catch { return undefined; }
  } };
}
