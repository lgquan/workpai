import { Button, IconFolderOpenOutlineRegular, Input } from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { SettingsProps, Slots, UsageProps } from './slots.js';

const formatNumber = new Intl.NumberFormat('zh-CN');

function Usage({ usage }: UsageProps) {
  if (!usage) return null;
  const fields: [string, number | undefined][] = [
    ['未缓存输入', usage.inputTokens],
    ['输出', usage.outputTokens],
    ['缓存读取', usage.cacheReadTokens],
    ['缓存写入', usage.cacheWriteTokens],
  ];
  return (
    <dl className="usage" aria-label="最近一轮 Token 用量">
      {fields.map(([label, value]) => (
        <div key={label} title={`${label} Token`}>
          <dt>{label}</dt>
          <dd>{value === undefined ? '—' : formatNumber.format(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

function ModelSettings({ settings, change, disabled }: SettingsProps) {
  return (
    <fieldset className="settings-section" disabled={disabled}>
      <legend>模型连接</legend>
      <label>模型名称
        <Input value={settings.model} onChange={change('model')} data-modal-autofocus required />
      </label>
      <label>API 地址
        <Input value={settings.endpoint} onChange={change('endpoint')} placeholder="留空使用 DeepSeek 默认地址" />
      </label>
      <label>API Key
        <Input type="password" autoComplete="off" value={settings.apiKey} onChange={change('apiKey')}
          placeholder={settings.hasApiKey ? '已配置，留空保留' : '输入 DeepSeek API Key'} />
      </label>
    </fieldset>
  );
}

function GeneralSettings({ settings, change, pickWorkspace, disabled }: SettingsProps) {
  return (
    <fieldset className="settings-section" disabled={disabled}>
      <legend>通用设置</legend>
      <label htmlFor="workspace">默认工作目录</label>
      <div className="path-field">
        <Input id="workspace" value={settings.workspace} onChange={change('workspace')} required />
        <Button type="button" variant="outline" icon={<IconFolderOpenOutlineRegular size={16} />} onClick={pickWorkspace}>浏览</Button>
      </div>
    </fieldset>
  );
}

export function registerBuiltInContributions(slots: Slots) {
  slots.register('conversation.composer.dock', 'workpai.usage', 10, Usage);
  slots.register('settings.section', 'workpai.model', 10, ModelSettings);
  slots.register('settings.section', 'workpai.general', 20, GeneralSettings);
}
