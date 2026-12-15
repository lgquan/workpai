import { z } from 'zod';

const id = z.string().trim().min(1).max(512);
const heading = z.string().trim().min(1).max(240);
const detail = z.string().trim().min(1).max(8000);
const text = detail.nullable();
export const taskStatus = z.enum(['pending', 'in_progress', 'in_review', 'paused', 'blocked', 'completed', 'cancelled', 'superseded'])
  .describe('状态。pending 待开始，in_progress 已着手，in_review 已交付待验收，paused 已决定暂时搁置，blocked 想继续但缺少必要条件，completed 当前方案验收通过或用户明确确认完成，cancelled 已取消，superseded 已被另一事项替代。');
const source = z.strictObject({ conversationId: id, messageId: id });
const messageEvidence = z.strictObject({ kind: z.literal('message'), source, label: heading.optional() });
const gitEvidence = z.strictObject({ kind: z.literal('git'),
  hash: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).describe('关联产物中的 Git 提交。使用实际存在的完整提交哈希。'),
  label: heading.optional() });
const fileEvidence = z.strictObject({ kind: z.literal('file'), path: id.describe('已存在的项目文件，填写相对于来源会话工作目录的路径。'), label: heading.optional() });
const linkEvidence = z.strictObject({ kind: z.literal('link'), url: z.url({ protocol: /^https?$/u }).max(2048)
  .refine(value => { const url = URL.parse(value); return url && !url.username && !url.password; })
  .describe('已知的 HTTP 或 HTTPS 产物地址，例如原型、报告或 PR。'), label: heading.optional() });
const workerEvidence = [messageEvidence, gitEvidence, fileEvidence, linkEvidence];
const evidence = z.discriminatedUnion('kind', [...workerEvidence,
  z.strictObject({ kind: z.literal('artifact'), source, label: heading, ref: id }),
]);
const fields = z.strictObject({
  title: heading.describe('事项列。用简短的动作和对象描述可跟进的工作，例如「校对第三章初稿」。'),
  goal: text.describe('目标。写用户确认的交付物、范围或预期结果。'),
  acceptance: z.array(detail).max(30).describe('验收条件。逐条填写已明确、可核对的通过标准。'),
  status: taskStatus,
  progress: text.describe('当前进展列。简述已完成或验证了什么，以及当前结果。更新时写可核查的事实。'),
  nextStep: text.describe('下一步。填写接下来可执行的具体动作，例如「请负责人确认印刷样稿」。'),
  blocker: text.describe('暂停或受阻的原因，以及恢复所需条件。'),
  notes: text.describe('备注列。记录仍有用的例外、特殊约定和补充说明。null 清空备注。'),
  priority: z.enum(['high', 'medium', 'low']).nullable().describe('优先级列。根据明确的轻重缓急填写 high 高、medium 中、low 低。优先级未定时留空。'),
  dueOn: z.iso.date().nullable().describe('计划完成列。填写已经约定的日期，格式 YYYY-MM-DD。日期未定时留空。'),
  completedOn: z.iso.date().nullable().describe('实际完成列。标记已完成时宿主默认记为当天。已有明确的验收或确认日期时可指定，格式 YYYY-MM-DD。'),
  assignee: heading.nullable().describe('执行者列。填写明确承担此事项的人员、会话名称或角色。未分派时留空。'),
  groupId: id.nullable().describe('分组列。沿用看板返回的分组 ID，可按模块、主题、阶段或交付物归类。未明确归属时留空。'),
  milestone: heading.nullable().describe('里程碑。填写事项关联的已约定阶段或交付节点。'),
  tags: z.array(heading).max(30).describe('标签。填写方便检索的短词，优先沿用项目已有用语。'),
  replacementTaskId: id.nullable().describe('替代事项。被替代时填写接替事项的真实任务 ID。'),
  archived: z.boolean().describe('是否移到已归档视图。仅在明确需要归档或恢复时修改。'),
});
const changes = fields.partial();
const ledgerChanges = changes.extend({ schedule: z.enum(['now', 'next', 'later', 'deferred']).nullable().optional() });
const edit = { requestId: id, evidence: z.array(evidence).max(24).default([]), note: detail.optional() };
const target = { taskId: id, expectedRevision: id };
const updateFields = changes.refine(value => Object.keys(value).length > 0);
const updateLedgerFields = ledgerChanges.refine(value => Object.keys(value).length > 0);

export const sessionIdSchema = id;
const taskGroup = id.nullable().describe('分组 ID，使用读表工具返回的值。null 只查询未分组的事项，省略则不限分组。');
const overdueFilter = z.boolean().describe('true 只查计划完成日早于今天且尚未完成的在册事项。');
export const workerReadShape = {
  overview: z.boolean().optional().describe('true 读取全工作区进度概览，单独使用。'),
  taskId: id.optional().describe('指定事项 ID 查看详情，单独使用。'),
  query: heading.optional().describe('按标题、目标、验收条件、进展、受阻原因、分组名称或产物等内容搜索。'),
  status: taskStatus.optional(),
  groupId: taskGroup.optional(),
  archived: z.boolean().optional().describe('false 只查未归档事项，true 只查归档事项，省略则不限。'),
  overdue: overdueFilter.optional(),
  offset: z.int().nonnegative().optional().describe('从返回的 nextOffset 继续翻页，首次查询可省略。'),
};
export const ledgerReadSchema = z.strictObject(workerReadShape);

export function ledgerReadInput(raw, limit = 30) {
  const { taskId, overview, ...filters } = ledgerReadSchema.parse(raw);
  if (overview && (taskId || Object.values(filters).some(value => value !== undefined))) {
    throw new Error('查看项目概览时，请单独传入 overview。');
  }
  if (taskId) return { action: 'get', taskId };
  if (overview) return { action: 'overview' };
  return { action: 'list', ...filters, sort: filters.overdue ? 'due' : 'updated', limit, offset: filters.offset ?? 0 };
}

const workerEdit = {
  note: detail.describe('本次变更的说明或依据，显示在变更记录。任务表的备注列使用 fields.notes。').optional(),
  evidence: z.array(z.discriminatedUnion('kind', workerEvidence)).max(23).default([])
    .describe('附上已确认的项目文件、链接、Git 提交或原话。宿主会自动关联本轮原话。'),
};
const workerTarget = { ...target, planId: id };
export const workerChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('createGroup'), name: heading }),
  z.strictObject({ action: z.literal('renameGroup'), groupId: id, expectedRevision: id, name: heading }),
  z.strictObject({ action: z.literal('createTask'), ...workerEdit, fields: changes.required({ title: true }) }),
  z.strictObject({ action: z.literal('updateTask'), ...workerEdit, ...workerTarget, fields: updateFields }),
  z.strictObject({ action: z.literal('revisePlan'), ...workerEdit, ...workerTarget, fields: changes.required({ title: true }), note: detail }),
  z.strictObject({ action: z.literal('addEvidence'), ...workerEdit, ...workerTarget }),
]);
export const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.literal('configure'), enabled: z.boolean() }),
  z.strictObject({ action: z.literal('overview') }),
  z.strictObject({ action: z.literal('list'), query: heading.optional(), status: taskStatus.optional(), groupId: id.nullable().optional(),
    archived: z.boolean().optional(), overdue: overdueFilter.optional(), sort: z.enum(['updated', 'due', 'completed']).default('updated'),
    related: z.boolean().default(false), limit: z.int().min(1).max(200).default(100), offset: z.int().nonnegative().default(0) }),
  z.strictObject({ action: z.literal('get'), taskId: id }),
  z.strictObject({ action: z.literal('createGroup'), requestId: id, name: heading }),
  z.strictObject({ action: z.literal('renameGroup'), requestId: id, groupId: id, expectedRevision: id, name: heading }),
  z.strictObject({ action: z.literal('deleteGroup'), requestId: id, groupId: id, expectedRevision: id }),
  z.strictObject({ action: z.literal('createTask'), ...edit, fields: ledgerChanges.required({ title: true }) }),
  z.strictObject({ action: z.literal('updateTask'), ...edit, ...target, planId: id.optional(), fields: updateLedgerFields }),
  z.strictObject({ action: z.literal('revisePlan'), ...edit, ...target, planId: id.optional(), fields: ledgerChanges.required({ title: true }), note: detail }),
  z.strictObject({ action: z.literal('addEvidence'), ...edit, ...target, planId: id, evidence: z.array(evidence).min(1).max(24) }),
]);
