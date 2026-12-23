import { z } from 'zod';
import { windowScreenshotShape } from './regions.mjs';

export const windowStep = z.strictObject({
  title: windowScreenshotShape.title,
  action: z.enum(['inspect', 'invoke', 'setValue', 'select', 'scroll']),
  target: z.string().trim().min(1).max(240).regex(/^[^\p{Cc}\p{Cf}]+$/u).optional()
    .describe('Unique automationId or complete accessible name of a control returned by inspect.'),
  value: z.string().max(4000).optional(),
  direction: z.enum(['up', 'down']).optional(),
});

export function windowCheckInput(input) {
  const parsed = windowStep.safeParse(input).data;
  if (!parsed) return;
  if ((parsed.action !== 'inspect') !== Boolean(parsed.target)) return;
  if ((parsed.action === 'setValue') !== (parsed.value !== undefined)) return;
  if ((parsed.action === 'scroll') !== Boolean(parsed.direction)) return;
  return parsed;
}

export const operateWindowShape = {
  ...windowStep.shape,
  title: windowStep.shape.title.describe('Exact title of the single Windows window specified by the user.'),
  action: z.enum([...windowStep.shape.action.options, 'handoff']),
};
const windowHandoff = z.strictObject({ title: operateWindowShape.title, action: z.literal('handoff') });

// UIA providers may expose the name or AutomationId without marking a field as sensitive.
export function isSensitiveWindowTarget(target) {
  if (typeof target !== 'string') return false;
  const name = target.normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, '')
    .replace(/([a-z\d])([A-Z])/gu, '$1 $2').replace(/[_-]+/gu, ' ');
  return /密码|口令|验证码|校验码|动态码|安全码|登录|登陆|身份验证|私钥|密钥|访问令牌|授权码/u.test(name)
    || /pass\s*(?:word|code|wd)|captcha|(?:one\s*time|verification|security|auth(?:entication)?)\s*code/iu.test(name)
    || /(?:api|private|access)\s*key|access\s*token|\b(?:sign|log)\s*in\b/iu.test(name)
    || /\b(?:pin|pwd|t?otp)(?:\b|code|input|field|box)/iu.test(name);
}

export function operateWindowInput(input) {
  if ([input?.title, input?.target].some(text => typeof text === 'string' && /[\p{Cc}\p{Cf}\p{Cs}]/u.test(text))) return;
  if (input?.action === 'handoff') return windowHandoff.safeParse(input).data;
  const parsed = windowCheckInput(input);
  if (!parsed || isSensitiveWindowTarget(parsed.target)) return;
  if (parsed.value && /[\p{Cc}\p{Cf}\p{Cs}]/u.test(parsed.value.replace(/[\r\n\t]/gu, ''))) return;
  if (parsed.value && /(?:password|passcode|api[ _-]?key|access[ _-]?token|密码|验证码)\s*[:=：]\s*\S|\bBearer\s+\S+/iu.test(parsed.value)) return;
  return parsed;
}
