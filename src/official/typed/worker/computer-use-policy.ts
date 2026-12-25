import type { WorkerAccess } from './access.js';

export type ComputerUseAction = 'inspect' | 'invoke' | 'setValue' | 'select' | 'scroll' | 'handoff';
export type ComputerUseDecision = 'auto' | 'confirm' | 'handoff' | 'deny';

export interface ComputerUseControl {
  role?: string;
  name?: string;
  automationId?: string;
}

export interface ComputerUsePolicyInput {
  access: WorkerAccess;
  action: string;
  controlled?: boolean;
  target?: string;
  value?: string;
  direction?: string;
  control?: ComputerUseControl;
}

export interface ComputerUseAuthorization {
  allowed: boolean;
  decision: ComputerUseDecision;
}

const sensitivePattern = /密码|口令|验证码|校验码|动态码|安全码|登录|登陆|身份验证|私钥|密钥|访问令牌|授权码|pass\s*(?:word|code|wd)|captcha|(?:one\s*time|verification|security|auth(?:entication)?)\s*code|(?:api|private|access)\s*key|access\s*token|\b(?:sign|log)\s*in\b|\b(?:pin|pwd|t?otp)(?:\b|code|input|field|box)/iu;
const highRiskPattern = /删除|移除|清空|回收站|覆盖|撤销|保存|发送|提交|发布|公开|评论|邮件|消息|下单|购买|付款|支付|转账|安装|卸载|权限|安全|隐私|网络|防火墙|共享|导出|上传|delete|remove|clear\s+all|overwrite|revoke|save|send|submit|publish|post|buy|purchase|pay|checkout|transfer|install|uninstall|permission|security|privacy|firewall|share|export|upload/iu;
const mutationActions = new Set<ComputerUseAction>(['invoke', 'setValue', 'select']);

function normalize(value: unknown) {
  return typeof value === 'string' ? value.normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, ' ') : '';
}

function contextText(input: Pick<ComputerUsePolicyInput, 'target' | 'control'>) {
  return [input.target, input.control?.role, input.control?.name, input.control?.automationId]
    .map(normalize).filter(Boolean).join(' ');
}

export function isComputerUseSensitive(input: Pick<ComputerUsePolicyInput, 'target' | 'value' | 'control'>) {
  return sensitivePattern.test([input.target, input.value, input.control?.name, input.control?.automationId]
    .map(normalize).filter(Boolean).join(' '));
}

export function isComputerUseHighRisk(input: Pick<ComputerUsePolicyInput, 'target' | 'value' | 'control'>) {
  return highRiskPattern.test(contextText(input) + ' ' + normalize(input.value));
}

export function isComputerUseMutation(action: string) {
  return mutationActions.has(action as ComputerUseAction);
}

export function decideComputerUseAction(input: ComputerUsePolicyInput): ComputerUseDecision {
  const action = input.action as ComputerUseAction;
  if (action === 'handoff') return 'handoff';
  if (isComputerUseSensitive(input)) return 'handoff';
  if (input.access === 'read-only' && isComputerUseMutation(input.action)) return 'deny';
  if (input.access === 'full-access' && input.controlled !== true) return 'confirm';
  if (input.access === 'full-access' && isComputerUseHighRisk(input)) return 'confirm';
  if (input.access === 'full-access') return 'auto';
  return 'confirm';
}

export function authorizeComputerUseAction(input: ComputerUsePolicyInput, approved = true): ComputerUseAuthorization {
  const decision = decideComputerUseAction(input);
  if (decision === 'auto') return { allowed: true, decision };
  if (decision === 'deny' || decision === 'handoff') return { allowed: false, decision };
  return { allowed: approved, decision };
}
