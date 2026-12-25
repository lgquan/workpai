import type { SkillResult } from './service-execute-types.js';
import { lookupWorkPaiHelp } from './workpai-help.js';

const installStatus = {
  available: '尚未安装', installed: '已安装并核验', already_installed: '已安装，无需重复写入',
  disabled: '已安装，保留停用状态', conflict: '文件或来源冲突，保留原件', needs_repair: '缺少文件，请查看技能详情',
  version_mismatch: '版本不一致，未升级', cancelled: '已取消', failed: '未能确认安装结果，请检查已安装列表',
};

// Keep tool evidence separate from the model's text. Only the correction for the settled
// assistant message is persisted. Tool arguments and error strings can contain local paths.
export function skillTurnReceipts() {
  const pending = new Map<string, 'create' | 'install' | 'use'>();
  const market = new Map<string, keyof typeof installStatus>();
  let helpMatched: boolean | undefined;

  function record(action: string, ids: readonly string[], result?: SkillResult) {
    if (action !== 'create' && action !== 'install') return;
    const key = (id: string) => action + ':' + id.toLowerCase();
    if (!result) {
      for (const id of ids.length ? ids : ['']) pending.set(key(id), action);
      return;
    }
    pending.delete(key(''));
    for (const id of ids) pending.delete(key(id));
    const items = 'results' in result ? result.results : [result];
    for (const item of items) {
      if (!('id' in item)) continue;
      if ('status' in item) market.set(item.id, item.status);
      if ('verified' in item && !item.verified) pending.set(key(item.id), action);
      else pending.delete(key(item.id));
    }
  }

  function mounted(id: string | undefined, success: boolean) {
    const key = 'use:' + (id ?? '');
    if (success) pending.delete(key);
    else pending.set(key, 'use');
  }

  function finish(text: string, prompt?: string) {
    const actions = new Set(pending.values());
    const notices: string[] = [];
    if (actions.has('create') && /(?:已|成功|完成).{0,14}(?:创[建作]|新建|生成|保存|写入|添加)|(?:创建|生成|保存|写入|添加).{0,8}(?:成功|完成|好了)|\b(?:created|saved|added|written)\b/iu.test(text)) {
      notices.push('WorkPai 未能确认技能已创建。请先核对「技能 → 已安装」。纯文字技能需要名称、简介和正文，带文件的技能需要草稿目录和资源清单。');
    }
    const needsCheck = actions.has('install') || [...market.values()].includes('disabled');
    if (needsCheck && /(?:已|成功|完成).{0,14}(?:安装|装好|导入|添加|启用)|(?:安装|导入|添加).{0,8}(?:成功|完成|好了)|\b(?:installed|imported|added|enabled)\b/iu.test(text)) {
      const report = [...market].map(([id, status]) => '- ' + id + '　' + installStatus[status]);
      if (report.length) notices.push('WorkPai 已逐项核对技能状态。\n\n' + report.join('\n'));
      if ([...pending].some(([key, action]) => action === 'install' && !market.has(key.slice('install:'.length)))) {
        notices.push('WorkPai 未能确认技能已安装。请在「技能 → 已安装」核对各项目标，只重试未完成的项。');
      }
    }
    if (actions.has('use') && /(?:已|成功).{0,12}(?:加载|挂载|调用|启用)|(?:加载|挂载|调用).{0,6}(?:成功|完成)|\b(?:loaded|mounted|activated)\b/iu.test(text)) {
      notices.push('WorkPai 未能确认技能已加载。请在「技能 → 已安装」检查名称和启用开关，再用输入框的「＋ → 技能」选择它。');
    }
    if (helpMatched === false && /查阅|查到|根据|手册|指南|设置|点击|菜单|\b(?:guide|manual|settings|click)\b/iu.test(text)) {
      // The tool may have mixed query and topic. Retry locally with the user's own
      // question only. Never reuse an invalid model argument or guess menu names.
      const guide = prompt && lookupWorkPaiHelp({ query: prompt });
      const section = guide && guide.sections[0];
      notices.push(guide && section
        ? `已按原问题查到《WorkPai 使用指南》（${guide.version}）中的「${section.title}」。\n\n${section.text}`
        : 'WorkPai 未能核实本版使用指南。请用具体的功能名称重新查询，暂时无法确认操作步骤。');
    }
    pending.clear();
    market.clear();
    helpMatched = undefined;
    return notices.join('\n\n') || undefined;
  }

  return { record, mounted, finish, onHelpLookup(matched: boolean) { helpMatched ||= matched; } };
}
