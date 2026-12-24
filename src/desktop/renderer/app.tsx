import {
  Button, IconCloseOutlineRegular, IconFolderOpenOutlineRegular,
  IconNewChatOutlineRegular, IconPlusOutlineRegular, IconSendOutlineRegular, IconSettingsOutlineRegular,
  MarkdownDelegateProvider, MarkdownText, Modal, Tag, TextShimmer, UserMessageBubble,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import '@deepseek-ai/dsh-client-ui-theme/src/client/styles.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { VisibleState } from '../typed/contract.js';
import type { SettingsProps } from './slots.js';
import { createRoot } from 'react-dom/client';
import appIcon from '../../../assets/branding/workpai/WorkPai-App.png';
import { registerBuiltInContributions } from './contributions.js';
import { mountIconSprite } from './icon-sprite.js';
import { createSlots, Slot } from './slots.js';
import './app.css';

const desktop = window.workpai;
const slots = createSlots();
const markdownLabels = { code: { copyLabel: '复制代码', copiedLabel: '已复制' }, footnotes: '脚注' };
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  document.body.toggleAttribute('data-ds-dark-theme', systemTheme.matches);
}
applyTheme();
systemTheme.addEventListener('change', applyTheme);
mountIconSprite();
registerBuiltInContributions(slots);

function errorMessage(error: unknown) {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  if (message.startsWith('llm-deepseek: no API key for provider route')) {
    return '请先在「设置 → 模型连接」中填写当前 API 地址对应的 Key。';
  }
  return message;
}

function Settings({ settings, onSave, onClose }: {
  settings: VisibleState['settings'];
  onSave(state: VisibleState): void;
  onClose(): void;
}) {
  const [draft, setDraft] = useState({ ...settings, apiKey: '' });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const disabled = saving || picking;
  const close = () => { if (!disabled) onClose(); };

  const change: SettingsProps['change'] = field => event => {
    const value = event.target.value;
    setDraft(previous => ({ ...previous, [field]: value }));
  };

  async function pickWorkspace() {
    setPicking(true);
    try {
      const workspace = await desktop.pickWorkspace();
      if (workspace) setDraft(previous => ({ ...previous, workspace }));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPicking(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    setSaving(true);
    setError('');
    try {
      const snapshot = await desktop.saveSettings(draft);
      onSave(snapshot);
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
      setSaving(false);
    }
  }

  return (
    <Modal open title="设置" headless className="settings-dialog" onClose={close}>
      <form onSubmit={save} className="settings-form">
        <div className="settings-heading">
          <h2>设置</h2>
          <Button type="button" size="sm" className="icon-button" aria-label="关闭设置" disabled={disabled}
            onClick={close} icon={<IconCloseOutlineRegular size={16} />} />
        </div>
        <div className="settings-body">
          <Slot registry={slots} name="settings.section" settings={draft} change={change}
            disabled={disabled} pickWorkspace={pickWorkspace} />
          {error && <p className="error" role="alert">{error}</p>}
        </div>
        <div className="settings-actions">
          <Button type="button" variant="outline" disabled={disabled} onClick={close}>取消</Button>
          <Button type="submit" variant="primary" disabled={disabled}>{saving ? '保存中…' : '保存'}</Button>
        </div>
      </form>
    </Modal>
  );
}

function Message({ role, text, pending = false }: { role: 'user' | 'assistant'; text: string; pending?: boolean }) {
  if (role === 'user') return (
    <article className="message user" aria-label="你的消息">
      <UserMessageBubble className="user-bubble">{text}</UserMessageBubble>
    </article>
  );

  return (
    <article className="message assistant" aria-busy={pending}>
      <div className="message-author"><img src={appIcon} alt="" /> WorkPai</div>
      {text ? <MarkdownText text={text} labels={markdownLabels} omitHtml /> : (
        <TextShimmer active className="pending-message">正在处理…</TextShimmer>
      )}
    </article>
  );
}

function App() {
  const [snapshot, setSnapshot] = useState<VisibleState | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<{ text: string; reply: string } | null>(null);
  const [error, setError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const endOfMessages = useRef<HTMLDivElement>(null);
  const sending = useRef(false);
  const openLink = useCallback((href: string) => {
    desktop.openLink(href).catch(failure => setError(errorMessage(failure)));
  }, []);

  useEffect(() => {
    desktop.load().then(loaded => {
      setSelectedId(loaded.conversations[0]?.id ?? null);
      setSnapshot(loaded);
    }).catch(failure => setError(errorMessage(failure)));
    return desktop.onReply(chunk => setPending(previous => previous && {
      ...previous, reply: previous.reply + chunk,
    }));
  }, []);

  const current = snapshot?.conversations.find(conversation => conversation.id === selectedId);
  const messages = current?.messages ?? [];
  const usage = messages.at(-1)?.usage;
  const hasContent = Boolean(messages.length || pending);
  const workspace = snapshot?.settings.workspace;
  const workspaceName = workspace?.split(/[\\/]/).filter(Boolean).at(-1) ?? workspace;
  useEffect(() => { endOfMessages.current?.scrollIntoView({ block: 'end' }); }, [current, pending]);

  function selectConversation(id: string | null) {
    setSelectedId(id);
    setDraft('');
    setError('');
    composer.current?.focus();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || sending.current || !snapshot) return;
    sending.current = true;
    setError('');
    setDraft('');
    setPending({ text, reply: '' });
    try {
      const result = await desktop.send({ text, conversationId: selectedId });
      setSnapshot(result);
      setSelectedId(result.conversationId);
    } catch (failure) {
      setDraft(text);
      setError(errorMessage(failure));
    } finally {
      sending.current = false;
      setPending(null);
    }
  }

  return (
    <div className="desktop">
      <aside className="sidebar" aria-label="会话导航">
        <div className="brand"><img src={appIcon} alt="" /><span>WorkPai</span></div>
        <Button type="button" variant="outline" className="new-chat" disabled={!snapshot || Boolean(pending)}
          icon={<IconPlusOutlineRegular size={17} />} onClick={() => selectConversation(null)}>新建会话</Button>
        {Boolean(snapshot?.conversations.length) && <div className="session-label">最近会话</div>}
        <nav className="sessions" aria-label="最近会话">
          {snapshot?.conversations.map(conversation => (
            <Button key={conversation.id} type="button" aria-current={conversation.id === selectedId ? 'page' : undefined}
              disabled={Boolean(pending)} title={conversation.title} icon={<IconNewChatOutlineRegular size={15} />}
              onClick={() => selectConversation(conversation.id)}><span>{conversation.title}</span></Button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <Button type="button" className="settings-button" disabled={!snapshot || Boolean(pending)}
            icon={<IconSettingsOutlineRegular size={17} />} onClick={() => setSettingsOpen(true)}>设置</Button>
        </div>
      </aside>
      <main className={hasContent ? 'chat-content' : 'chat-content is-empty'}>
        <header className="chat-header">
          <div className="chat-heading" title={current?.title}>{current?.title ?? '新会话'}</div>
          {workspace && <span className="workspace-label" title={workspace}>
            <IconFolderOpenOutlineRegular size={16} aria-hidden="true" /><span>{workspaceName}</span>
          </span>}
        </header>
        {hasContent && (
          <section className="conversation" aria-label="对话记录">
            <div className="conversation-inner" aria-live="polite">
              <MarkdownDelegateProvider openExternalLink={openLink}>
                {messages.map((message, index) => <Message key={index} {...message} />)}
                {pending && <>
                  <Message role="user" text={pending.text} />
                  <Message role="assistant" text={pending.reply} pending />
                </>}
              </MarkdownDelegateProvider>
              <div ref={endOfMessages} />
            </div>
          </section>
        )}
        <div className="composer-area">
          {!hasContent && (
            <div className="empty-state">
              <img src={appIcon} alt="" />
              <h1>今天要做什么？</h1>
              <p>在工作区读写文件、整理资料，或搜索最新信息。</p>
            </div>
          )}
          {error && <p className="error" role="alert">{error}</p>}
          <form className="composer" onSubmit={submit}>
            <textarea aria-label="消息" ref={composer} value={draft} onChange={event => setDraft(event.target.value)}
              placeholder="输入消息" rows={2} readOnly={Boolean(pending)} disabled={!snapshot}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }} />
            <div className="composer-controls">
              {snapshot && <Tag tone="neutral" className="model-label">{snapshot.settings.model}</Tag>}
              <Button type="submit" variant="primary" className="send-button" aria-label="发送"
                title="发送" disabled={!snapshot || !draft.trim() || Boolean(pending)}
                icon={<IconSendOutlineRegular size={18} />} />
            </div>
          </form>
          <div className="composer-footer">
            <span><kbd>Shift</kbd> + <kbd>Enter</kbd> 换行</span>
            <Slot registry={slots} name="conversation.composer.dock" usage={usage} />
          </div>
        </div>
      </main>
      {settingsOpen && snapshot && <Settings settings={snapshot.settings} onSave={setSnapshot} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('未找到备用界面容器。');
createRoot(root).render(<App />);
