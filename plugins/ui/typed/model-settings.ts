type Selection = { provider: string; model: string };
type Catalog = {
  groups: { id: string; models: { id: string }[] }[];
  failures: { id: string }[];
  default?: Selection;
};
type DirectorySnapshot = Catalog & { routable: boolean | null; pending: boolean; current?: Selection };
interface ComposerContext {
  get(key: 'sessions'): { subagentAddress(id: string): { mode: string } | undefined };
  get(key: 'modelDirectories'): { directoryFor(id: string): {
    store: { getSnapshot(): DirectorySnapshot }; load(): Promise<DirectorySnapshot>;
  } | undefined } | undefined;
  locale: { resolveText(copy: { zh: string; en: string }): string };
}
interface Remote {
  models: { catalog(): Promise<Catalog> };
  session: { projections(request: { sessionId: string }): Promise<{ values: { modelSelection?: { next?: Selection } } }> };
}
type Settle = <T>(operation: () => Promise<T>) => Promise<{ ok: true; value: T } | { ok: false } | undefined>;
type Target = { kind: 'session'; sessionId: string } | { kind: 'new_once' } | undefined;
type Replacement = [string, string | ((anchor: string) => string)];
interface ClientAdapter {
  adaptClientModule(source: string, name: string, transform: (code: string) => string): string;
  replaceClientAnchors(code: string, replacements: Replacement[], label: string): string;
}

const catalog = '{value:`catalog`,label:t(`addCatalog`),disabled:!catalogEnabled,...catalogEnabled?{}:{title:t(`addCatalogExhausted`)}}';
const custom = '{value:`custom`,label:t(`addCustom`),disabled:!customEnabled,...customEnabled?{}:{title:t(`addCustomUnavailable`)}}';

const providerHints = {
  zh: {
    intro: '添加提供商后，请在会话输入框右上角选择模型。',
    addCustomHint: '请按服务商提供的说明填写 API 地址、协议和模型，使用你自己的 API 密钥。',
    addCatalogHint: '从内置目录选择提供商，填写你自己的 API 密钥。',
  },
  en: {
    intro: 'After adding a provider, choose a model at the top right of the message box.',
    addCustomHint: 'Enter the API URL, protocol, and model from your provider’s documentation. Use your own API key.',
    addCatalogHint: 'Choose a provider from the catalog and enter your own API key.',
  },
};

// Run in the DSH client. Read the same resolved choice as the composer menu.
async function composerModelHint(ctx: ComposerContext, sessionId: string) {
  if (sessionId.startsWith('workpai-task-question-') || sessionId.startsWith('workpai-worker-')) return;
  const address = ctx.get('sessions').subagentAddress(sessionId);
  if (address && address.mode !== 'continuable') return;
  const directory = ctx.get('modelDirectories')?.directoryFor(sessionId);
  if (!directory) return;
  let state: DirectorySnapshot | undefined = directory.store.getSnapshot();
  if (state.routable === null) state = await directory.load().catch(() => undefined);
  if (state?.routable && !state.pending) return;
  if (!state || state.routable === null || state.pending || state.failures.some(item => item.id === state.current?.provider)) {
    return ctx.locale.resolveText({ zh: '暂时无法确认模型，请稍后重试。', en: 'Could not verify the model. Please try again.' });
  }
  return ctx.locale.resolveText(state.groups.some(group => group.models.length)
    ? { zh: '请先在输入框右上角选择模型。', en: 'Choose a model at the top right of the message box first.' }
    : { zh: '请先在「设置 → 模型」中添加提供商和模型。', en: 'Add a provider and a model in Settings → Models first.' });
}

const taskHints = {
  zh: {
    'host.configureModel': '请先在「设置 → 模型」中添加提供商和模型，再打开 Marina 选择模型。',
    'host.chooseModel': '请先打开 Marina，在输入框右上角选择模型，再回来继续。',
    'host.chooseLinkedModel': '请先在关联会话中重新选择可用的模型。',
    'host.modelCheckFailed': '暂时无法确认任务模型，请稍后重试。',
  },
  en: {
    'host.configureModel': 'Add a provider and a model in Settings → Models, then choose a model in Marina.',
    'host.chooseModel': 'Open Marina and choose a model at the top right of the message box, then try again.',
    'host.chooseLinkedModel': 'Choose an available model in the linked session first.',
    'host.modelCheckFailed': 'Could not verify the task model. Please try again.',
  },
};

// The first new_once delivery turns its reserved target into a session.
// Until then it uses the default. Linked sessions use their own choice first.
async function taskModelFailure(remote: Remote, settle: Settle, target: Target) {
  const catalog = await settle(() => remote.models.catalog());
  if (!catalog?.ok) return { failed: 'host.modelCheckFailed' };
  const { groups, failures } = catalog.value;
  let selected;
  if (target?.kind === 'session') {
    const projection = await settle(() => remote.session.projections({ sessionId: target.sessionId }));
    if (!projection?.ok) return { failed: 'host.modelCheckFailed' };
    selected = projection.value?.values.modelSelection?.next;
  }
  const choice = selected ?? catalog.value.default;
  if (failures.some(item => item.id === choice?.provider)) return { failed: 'host.modelCheckFailed' };
  if (!groups.some(group => group.models.length)) return { failed: 'host.configureModel' };
  if (!groups.some(group => group.id === choice?.provider && group.models.some(model => model.id === choice.model))) {
    return { failed: selected ? 'host.chooseLinkedModel' : 'host.chooseModel' };
  }
}

function withHints(anchor: string, hints: { zh: object; en: object }): Replacement {
  return [anchor, anchor.replace('{zh,en,', () =>
    `{zh:{...zh,...${JSON.stringify(hints.zh)}},en:{...en,...${JSON.stringify(hints.en)}},`)];
}

const adaptations: Record<string, Replacement[]> = {
  '@deepseek-ai/dsh-client-ui-settings-models': [
    withHints('ctx.locale.register(NS,{zh,en,ja,es,fr,de,ru,pt}),`ui-settings-models: copy dictionaries`', providerHints),
    [`options:[${catalog},${custom}]`, `options:[${custom},${catalog}]`],
    ['const initial=catalogEnabled?`catalog`:`custom`', 'const initial=customEnabled?`custom`:`catalog`'],
  ],
  '@deepseek-ai/dsh-client-ui-conversation': [
    ['sink(session,text,attachmentIds,mode,signal,accept){', anchor => `async ${anchor}
      const hint = await (${composerModelHint})(this.rootCtx, session.sessionId);
      signal.throwIfAborted();
      if (hint) return {kind:'error', text:hint};`],
  ],
  '@deepseek-ai/dsh-client-ui-schedule': [
    ['const inject=[`slots`,`locale`,`remote`,`remote.schedule`,', anchor => anchor + '`remote.models`,`remote.session`,'],
    withHints('const managerDictionaries={zh,en,ja,es,fr,de,ru,pt};', taskHints),
    ['const detail={hooks:manager.hooks,', anchor => `
      const taskModelFailure = (${taskModelFailure}).bind(null,ctx.remote,settle);
      const taskTarget = id => manager.hooks.catalog.getSnapshot().records.find(row => row.id === id)?.target;
      ${anchor}`],
    ['onCreateTask:async request=>{', anchor => `${anchor}
      const failure = await taskModelFailure(request.target);
      if (failure) return failure;`],
    ['edit:async request=>{', anchor => `${anchor}
      if (request.patch?.active || request.patch?.target) {
        const failure = await taskModelFailure(request.patch.target ?? taskTarget(request.id));
        if (failure) return failure;
      }`],
    ['run:async id=>{', anchor => `${anchor}
      const failure = await taskModelFailure(taskTarget(id));
      if (failure) return failure;`],
  ],
};

export function modelSettingsAdapter(bundle: string, { adaptClientModule, replaceClientAnchors }: ClientAdapter) {
  const modules = Object.entries(adaptations).filter(([name]) => bundle.includes(name + '/client.js'));
  if (!modules.length) return;
  return (source: string) => {
    for (const [name, replacements] of modules) {
      source = adaptClientModule(source, name, module =>
        replaceClientAnchors(module, replacements, `DSH model guidance in ${name}`));
    }
    return source;
  };
}
