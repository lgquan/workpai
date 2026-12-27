import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';
import { normalizeApiKey } from '@deepseek-ai/dsh-credentials';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import type { BuiltinProvider } from '@earendil-works/pi-ai/providers/all';
import type { LlmConfigurableProvider, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm';
// @ts-expect-error This neighboring JavaScript utility has not been migrated yet.
import { workerDataDirectory } from '../../data-directory.mjs';
import { WorkerError } from './errors.js';
import { isArkReasoningRoute, isXiaomiReasoningRoute } from './gateway-chat.js';
import { responsesEndpoint } from './gateway-responses-endpoint.js';
import { isResponsesEffort } from './gateway-responses-request.js';
// @ts-expect-error This neighboring JavaScript utility has not been migrated yet.
import { readLegacyAdaptiveReasoning } from '../../worker/reasoning-evidence.mjs';

export type WorkerProtocol = 'anthropic-messages' | 'openai-completions' | 'openai-responses';
type ReasoningEfforts = Record<string, string | null>;
type ReasoningCatalog = {
  efforts: readonly { id: string; name?: string }[];
  defaultEffort?: string;
};
type ReasoningRoute = {
  protocol?: WorkerProtocol;
  model?: string;
  baseUrl?: string;
  reasoningDisabled?: boolean;
  reasoningEfforts?: ReasoningEfforts | false;
  modelReasoning?: ReasoningCatalog;
  adaptiveReasoning?: boolean;
  incompatibleChatEffort?: boolean;
};
type WorkerReasoningResult = {
  efforts: string[];
  defaultEffort: string;
  effort: string;
  gateway?: string | { effort: string };
  claude?: { thinking: { type: 'disabled' | 'adaptive' }; effort?: EffortLevel };
  acceptsLegacyEffort?: boolean;
};
type ProviderModelConfig = {
  id: string;
  name?: string;
  input?: string[];
  maxTokens?: number;
  reasoningEfforts?: ReasoningEfforts | false;
  compat?: Record<string, unknown>;
};
type ProviderProfile = {
  api?: string;
  apiKeyEnv?: string;
  baseURL?: string;
  defaultInput?: string[];
  headers?: Record<string, unknown>;
  compat?: Record<string, unknown>;
  transport?: string;
  reasoning?: unknown;
  modelOverrides?: Record<string, ProviderModelConfig>;
  models?: ProviderModelConfig[];
};
type SettingsDescriptor = { ns: string; value: unknown };
type WorkerModelsContext = {
  on?(event: 'settings/document-updated' | 'llm/adapters-updated', listener: () => void): unknown;
  llm: {
    listConfigurableProviders(): LlmConfigurableProvider[];
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
  };
  settings: { describe(options?: { redactSecrets?: boolean }): SettingsDescriptor[] };
  modelController: {
    catalog(): Promise<{ groups: readonly { id: string; name: string; models: readonly {
      id: string; name: string; reasoning?: ReasoningCatalog;
    }[] }[] }>;
  };
  credentials: {
    describe(ref: string): Promise<{ configured: boolean }>;
    resolve(ref: string): Promise<{ value?: string } | undefined>;
  };
};
export type WorkerModelSelection = { provider: string; model: string; reasoningEffort?: string };
export type WorkerModelBinding = WorkerModelSelection & {
  label: string;
  providerLabel: string;
  protocol: WorkerProtocol;
  routeId: string;
};
export type ResolvedWorkerModel = WorkerModelBinding & {
  auth: 'api-key' | 'bearer';
  baseUrl: string;
  apiKey: string;
  maxTokens?: number;
  contextWindow?: number;
  acceptsImages?: boolean;
  reasoningDisabled?: boolean;
  reasoningEfforts?: ReasoningEfforts | false;
  incompatibleChatEffort?: true;
  adaptiveReasoning?: true;
  modelReasoning?: ReasoningCatalog;
};
type ModelOption = WorkerModelBinding & {
  reasoning?: {
    efforts: string[];
    defaultEffort: string;
    sessionDefaultEffort?: string;
    labels?: Record<string, string>;
  };
};
type Route = {
  display: Omit<WorkerModelBinding, 'routeId'>;
  routeId: string;
  baseUrl: string;
  auth: 'api-key' | 'bearer';
  keyRef: string;
  maxTokens?: number;
  reasoningDisabled: boolean;
  reasoningEfforts?: ReasoningEfforts | false;
  incompatibleChatEffort: boolean;
  profileEffort?: unknown;
};
type ConfiguredProvider = {
  entry: LlmConfigurableProvider;
  profile: ProviderProfile;
  installed: Map<string, ReturnType<typeof getBuiltinModels>[number]>;
  sharedProtocol?: string;
};
type Target = 'worker' | 'desktop' | undefined;

function isWorkerProtocol(protocol: string | undefined): protocol is WorkerProtocol {
  return protocol === 'anthropic-messages' || protocol === 'openai-completions' || protocol === 'openai-responses';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const credentialReference = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const keyMissing = '请在「设置 → 模型」为所选模型配置 API Key。';
const modelMissing = '所选模型已移除，请检查「设置 → 模型」。';
const routeChanged = '此任务绑定的模型配置已更改，请检查「设置 → 模型」后重新派发任务。';
const arkEfforts = ['off', 'low', 'medium', 'high', 'max'];
const declaredEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const claudeEfforts: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const claudeEfforts46: EffortLevel[] = ['low', 'medium', 'high', 'max'];
// Match documented Claude Code levels by full model ID on the native Messages endpoint.
const claudeModels = new Map([
  ['claude-opus-4-6', claudeEfforts46],
  ['claude-sonnet-4-6', claudeEfforts46],
  ['claude-opus-4-7', claudeEfforts],
  ['claude-opus-4-8', claudeEfforts],
  ['claude-opus-5', claudeEfforts],
  ['claude-sonnet-5', claudeEfforts],
  ['claude-opus-5-5', claudeEfforts],
  ['claude-sonnet-5-5', claudeEfforts],
  ['claude-haiku-5-5', claudeEfforts],
  ['claude-fable-5-1', claudeEfforts],
  ['claude-fable-5-2', claudeEfforts],
]);

function arkWireEffort(level: unknown): string | undefined {
  if (level === 'medium' || level === 'xhigh') return 'high';
  if (level === 'minimal') return 'low';
  if (level === 'ultra') return 'max';
  return typeof level === 'string' && arkEfforts.includes(level) ? level : undefined;
}

export function resolveWorkerReasoning(
  route: ReasoningRoute | null | undefined,
  requested = 'default',
  { followModel = false }: { followModel?: boolean } = {},
): WorkerReasoningResult {
  const endpoint = route?.baseUrl ? URL.parse(route.baseUrl) : null;
  const ark = route?.protocol === 'openai-completions' && endpoint && isArkReasoningRoute(route.model ?? '', endpoint);
  const nativeClaude = route?.protocol === 'anthropic-messages' && endpoint?.href === 'https://api.anthropic.com/';
  const claude = nativeClaude ? (route.adaptiveReasoning ? claudeEfforts : claudeModels.get(route.model ?? '')) : undefined;
  const catalog = route?.modelReasoning;
  const configured = route?.reasoningEfforts === false ? undefined : route?.reasoningEfforts;
  if (route?.protocol === 'openai-responses' && configured && !route.reasoningDisabled) {
    const efforts = ['off', ...declaredEfforts].filter(level => {
      const wire = configured[level];
      if (catalog?.efforts && !catalog.efforts.some(entry => entry.id === level)) return false;
      return level === 'off' ? wire === 'none' : isResponsesEffort(wire) && wire !== 'none';
    });
    const defaultEffort = catalog?.defaultEffort && efforts.includes(catalog.defaultEffort) ? catalog.defaultEffort : 'default';
    // DSH can store off: null, which omits effort without guaranteeing that reasoning stops.
    const omit = requested === 'off' && configured.off === null;
    const effort = requested === 'default' ? defaultEffort : efforts.includes(requested) ? requested : 'default';
    const wire = effort === 'default' ? undefined : configured[effort];
    return { efforts, defaultEffort, effort, ...(wire && { gateway: { effort: wire } }),
      ...(omit && { acceptsLegacyEffort: true }) };
  }
  if (route?.protocol === 'openai-completions' && endpoint && isXiaomiReasoningRoute(route.model ?? '', endpoint)) {
    const toggleConfigured = configured && !route.reasoningDisabled;
    const efforts = toggleConfigured ? [
      ...([null, 'off', 'disabled'].some(value => value === configured.off) ? ['off'] : []),
      ...(['high', 'enabled'].some(value => value === configured.high) ? ['high'] : []),
    ] : [];
    const toggle = requested === 'off' || requested === 'high';
    const inherited = followModel && !toggleConfigured && !route.reasoningDisabled && toggle
      && catalog?.efforts.some(level => level.id === requested);
    const defaultEffort = catalog?.defaultEffort && efforts.includes(catalog.defaultEffort) ? catalog.defaultEffort : 'default';
    const effort = requested === 'provider-default' ? 'default'
      : inherited || efforts.includes(requested) ? requested : defaultEffort;
    return { efforts, defaultEffort, effort, gateway: effort,
      ...(!toggleConfigured && toggle && !inherited && { acceptsLegacyEffort: true }) };
  }
  if (ark) {
    const efforts = route.reasoningDisabled ? [] : configured
      ? [...(Object.hasOwn(configured, 'off') ? ['off'] : []), ...declaredEfforts.filter(level => {
        const wire = arkWireEffort(configured[level]);
        return wire === 'low' || wire === 'high' || wire === 'max';
      })] : arkEfforts;
    const defaultEffort = catalog?.defaultEffort && efforts.includes(catalog.defaultEffort) ? catalog.defaultEffort : 'default';
    const effort = efforts.includes(requested) ? requested : defaultEffort;
    return { efforts, defaultEffort, effort,
      gateway: effort === 'default' || effort === 'off' ? effort : arkWireEffort(configured?.[effort] ?? effort) };
  }
  if (claude && route) {
    const levels = configured ? [...(Object.hasOwn(configured, 'off') ? ['off'] : []),
      ...declaredEfforts.filter(level => claude.some(value => value === configured[level]))] : ['off', ...claude];
    const efforts = route.reasoningDisabled ? [] : levels.filter(level => !catalog || catalog.efforts.some(entry => entry.id === level));
    const defaultEffort = catalog?.defaultEffort && efforts.includes(catalog.defaultEffort) ? catalog.defaultEffort : 'default';
    const effort = efforts.includes(requested) ? requested : defaultEffort;
    const thinking: { type: 'disabled' | 'adaptive' } = effort === 'off' ? { type: 'disabled' } : { type: 'adaptive' };
    const mappedEffort = claude.find(value => value === (configured?.[effort] ?? effort));
    return { efforts, defaultEffort, effort,
      ...(effort !== 'default' && { claude: { thinking, ...(effort !== 'off' && { effort: mappedEffort }) } }) };
  }
  if (route?.protocol === 'openai-completions' && endpoint && endpoint.hostname !== 'api.deepseek.com'
    && configured && !route.reasoningDisabled && !route.incompatibleChatEffort) {
    const efforts = ['off', ...declaredEfforts].filter(level => typeof configured[level] === 'string' && configured[level].length > 0
      || level === 'off' && configured.off === null);
    const defaultEffort = catalog?.defaultEffort && efforts.includes(catalog.defaultEffort) ? catalog.defaultEffort : 'default';
    const effort = efforts.includes(requested) ? requested : defaultEffort;
    const wire = effort === 'default' ? undefined : configured[effort];
    return { efforts, defaultEffort, effort, ...(typeof wire === 'string' && wire && { gateway: { effort: wire } }) };
  }
  return { efforts: [], defaultEffort: 'default', effort: 'default' };
}

function ownPath(value: unknown, path: readonly string[]): unknown {
  for (const part of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function hasSetting(value: unknown): boolean {
  if (value == null) return false;
  return typeof value !== 'object' || Object.values(value).some(hasSetting);
}

function endpoint(value: unknown, protocol: string): string {
  const url = typeof value === 'string' && /^https?:\/\//iu.test(value) && !/[\s\\?#]/u.test(value)
    ? URL.parse(value) : null;
  const loopback = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || url.username || url.password || (url.protocol !== 'https:' && !loopback)) {
    throw new WorkerError('模型提供商的 API 地址须使用 HTTPS 或本机回环 HTTP，地址中不能带凭据、查询参数或片段。');
  }
  const path = url.pathname.replace(/\/+$/u, '');
  const prefix = protocol === 'anthropic-messages' ? path.replace(/\/v1(?:\/messages)?$/u, '') : path;
  return url.origin + prefix;
}

function configuredProvider(
  directory: Map<string, LlmConfigurableProvider>,
  namespaces: Map<string, SettingsDescriptor>,
  provider: string,
): ConfiguredProvider | undefined {
  const entry = directory.get(provider);
  if (!entry) return undefined;
  const namespace = namespaces.get(entry.settingsNs);
  const profileValue = ownPath(namespace?.value, entry.settingsPath);
  if (!isRecord(profileValue)) return undefined;
  const profile = profileValue as ProviderProfile;
  const installed = entry.declared === false ? getBuiltinModels(provider as BuiltinProvider) : [];
  const protocols = new Set(installed.map(model => model.api));
  return { entry, profile, installed: new Map(installed.map(model => [model.id, model])),
    sharedProtocol: protocols.size === 1 ? installed[0].api : undefined };
}

function requireDesktopInputs(modalities: readonly string[] | undefined) {
  if (!Array.isArray(modalities) || !modalities.includes('text') || !modalities.includes('image')) {
    throw new WorkerError('桌面控制模型需要支持文本和图片输入。');
  }
}

function requireWorkerInputs(info: LlmResolvedModelInfo | undefined): asserts info is LlmResolvedModelInfo {
  if (!info) throw new WorkerError('所选模型暂不可用，请检查「设置 → 模型」。');
  if (info.inputModalities && !info.inputModalities.includes('text')) {
    throw new WorkerError('所选模型需要支持文本输入。');
  }
}

function modelRoute(configured: ConfiguredProvider | undefined, { provider, model }: WorkerModelSelection, target: Target): Route {
  if (!configured) throw new WorkerError('请在「设置 → 模型」配置该模型的提供商。');
  const { entry, profile, installed, sharedProtocol } = configured;
  const builtin = installed.get(model);
  const protocol = profile.api ?? builtin?.api ?? sharedProtocol;
  if (!isWorkerProtocol(protocol)) {
    throw new WorkerError('请在「设置 → 模型」确认提供商协议。当前会话支持 Anthropic Messages、OpenAI Chat Completions 和 OpenAI Responses。');
  }

  const usesCatalog = !profile.models?.length && builtin !== undefined;
  const configuredModelValue = usesCatalog ? ownPath(profile, ['modelOverrides', model]) ?? {}
    : profile.models?.find(candidate => candidate.id === model);
  if (!configuredModelValue) throw new WorkerError(modelMissing);
  const configuredModel = configuredModelValue as ProviderModelConfig;
  const modalities = configuredModel.input?.length ? configuredModel.input : builtin?.input ?? profile.defaultInput ?? ['text'];
  if (target === 'desktop') requireDesktopInputs(modalities);
  if (!modalities.includes('text')) throw new WorkerError('所选模型需要支持文本输入。');
  if (hasSetting(profile.headers) || hasSetting(builtin?.headers) || hasSetting(profile.compat) || hasSetting(configuredModel.compat)
    || (profile.transport && !['sse', 'auto'].includes(profile.transport))) {
    throw new WorkerError('当前会话暂不支持所选提供商的专用请求头、自定义协议兼容参数或 WebSocket 传输配置。');
  }
  const keyRef = profile.apiKeyEnv;
  if (typeof keyRef !== 'string' || !credentialReference.test(keyRef)) throw new WorkerError(keyMissing);

  const baseUrl = endpoint(profile.baseURL ?? builtin?.baseUrl ?? entry.defaultBaseURL, protocol);
  let address: URL;
  try {
    address = protocol === 'openai-responses' ? responsesEndpoint(baseUrl) : new URL(baseUrl);
  } catch (error) {
    if (error instanceof TypeError) throw new WorkerError(error.message);
    throw error;
  }
  const xiaomi = protocol === 'openai-completions' && isXiaomiReasoningRoute(model, address);
  const chatCompat = protocol === 'openai-completions' && builtin?.api === protocol ? builtin.compat : undefined;
  if (chatCompat) {
    const wireTokenField = xiaomi || address.hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens';
    if (chatCompat.requiresToolResultName || chatCompat.requiresAssistantAfterToolResult || chatCompat.requiresNonNullAssistantContent
      || chatCompat.requiresToolsWithToolHistory || chatCompat.requiresThinkingAsText || chatCompat.supportsUsageInStreaming === false
      || (chatCompat.requiresReasoningContentOnAssistantMessages && !xiaomi && address.hostname !== 'api.deepseek.com')
      || (chatCompat.maxTokensField && chatCompat.maxTokensField !== wireTokenField)) {
      throw new WorkerError('此模型预设需要当前会话尚未支持的 Chat Completions 兼容配置。');
    }
  }
  const auth = protocol === 'anthropic-messages' ? 'api-key' : 'bearer';
  const maxTokens = configuredModel.maxTokens ?? builtin?.maxTokens;
  const display = {
    provider, model, label: configuredModel.name ?? builtin?.name ?? model, providerLabel: entry.displayName, protocol,
  };
  const routeId = createHash('sha256').update(JSON.stringify([
    provider, model, entry.settingsNs, entry.settingsPath, protocol, baseUrl, auth, keyRef, configuredModel.maxTokens,
  ])).digest('hex');
  const reasoningDisabled = configuredModel.reasoningEfforts === false;
  // Null on a preset means unsupported. A user-declared off: null instead means omit the field.
  const preset = target !== 'desktop' && protocol === 'openai-responses' && builtin?.api === protocol && builtin.reasoning
    ? builtin.thinkingLevelMap : undefined;
  const reasoningEfforts = configuredModel.reasoningEfforts ?? (preset
    ? Object.fromEntries(Object.entries(preset).filter((pair): pair is [string, string] => typeof pair[1] === 'string'))
    : undefined);
  const incompatibleChatEffort = !xiaomi && (chatCompat?.supportsReasoningEffort === false
    || (chatCompat?.thinkingFormat && chatCompat.thinkingFormat !== 'openai'));
  return { display, routeId, baseUrl, auth, keyRef, maxTokens, reasoningDisabled, reasoningEfforts, incompatibleChatEffort,
    profileEffort: profile.reasoning };
}

export function createWorkerModels(ctx: WorkerModelsContext, { dataRoot }: { dataRoot?: string } = {}) {
  const { llm, settings, modelController, credentials } = ctx;
  // Display-only route checks can share one settings read across frequent streaming snapshots.
  const meterRoutes = new Map<string, string>();
  ctx.on?.('settings/document-updated', () => meterRoutes.clear());
  ctx.on?.('llm/adapters-updated', () => meterRoutes.clear());
  const hasLegacyAdaptiveReasoning = readLegacyAdaptiveReasoning(dataRoot && join(workerDataDirectory(dataRoot), 'reasoning-evidence.json'));

  function readRoutes() {
    if (!llm || !settings || !modelController || !credentials) {
      throw new WorkerError('暂时无法读取桌面的模型设置。', 503);
    }
    return {
      directory: new Map<string, LlmConfigurableProvider>(llm.listConfigurableProviders().map(entry => [entry.provider, entry])),
      namespaces: new Map<string, SettingsDescriptor>(settings.describe({ redactSecrets: true }).map(entry => [entry.ns, entry])),
    };
  }

  function current(selection: WorkerModelSelection, target?: Target): Route {
    if (typeof selection?.provider !== 'string' || !selection.provider
      || typeof selection.model !== 'string' || !selection.model) {
      throw new WorkerError('请在会话中选择可用模型。');
    }
    const { directory, namespaces } = readRoutes();
    return modelRoute(configuredProvider(directory, namespaces, selection.provider), selection, target);
  }

  function pinned(binding: WorkerModelBinding, target: Target): Route {
    let route;
    try {
      route = current(binding, target);
    } catch (error) {
      if (error instanceof WorkerError && error.status === 400) throw new WorkerError(routeChanged, 409);
      throw error;
    }
    if (route.routeId !== binding.routeId) throw new WorkerError(routeChanged, 409);
    return route;
  }

  async function list(target: Target, selection?: WorkerModelSelection): Promise<ModelOption[]> {
    const { directory, namespaces } = readRoutes();
    const { groups } = await modelController.catalog();
    const keys = new Map<string, Promise<{ configured: boolean } | undefined>>();
    const routes = groups.flatMap(group => {
      if (selection && group.id !== selection.provider) return [];
      const configured = configuredProvider(directory, namespaces, group.id);
      if (!configured) return [];
      const models = selection ? group.models.filter(model => model.id === selection.model) : group.models;
      return models.map(model => ({ group, model, configured }));
    });
    const results = await Promise.all(routes.map(async ({ group, model, configured }) => {
      try {
        const route = modelRoute(configured, { provider: group.id, model: model.id }, target);
        if (!keys.has(route.keyRef)) keys.set(route.keyRef, credentials.describe(route.keyRef).catch(() => undefined));
        if (!(await keys.get(route.keyRef))?.configured) throw new WorkerError(keyMissing);
        const { display, routeId } = route;
        const option = { ...display, label: model.name, providerLabel: group.name };
        if (target === 'desktop') {
          const info = await llm.resolveModelInfo(group.id, model.id).catch(() => undefined);
          requireDesktopInputs(info?.inputModalities);
          return { ...option, routeId };
        }
        const adaptiveReasoning = await hasLegacyAdaptiveReasoning(route);
        const resolved: ReasoningRoute = { ...route, ...display, modelReasoning: model.reasoning, adaptiveReasoning };
        const { efforts, defaultEffort } = resolveWorkerReasoning(resolved);
        const selectable = (id: string) => display.protocol !== 'openai-responses' || efforts.includes(id);
        const sessionDefaultEffort = model.reasoning?.defaultEffort;
        const labels = Object.fromEntries((model.reasoning?.efforts ?? []).filter(level => level.name && selectable(level.id))
          .map(level => [level.id, level.name]));
        return { ...option,
          ...(efforts.length && { reasoning: { efforts, defaultEffort, routeId,
            ...(sessionDefaultEffort && selectable(sessionDefaultEffort) && { sessionDefaultEffort }),
            ...(Object.keys(labels).length && { labels }) } }),
        };
      } catch (error) {
        if (error instanceof WorkerError) return undefined;
        throw error;
      }
    }));
    return results.filter((entry): entry is ModelOption => Boolean(entry));
  }

  async function resolve(binding: WorkerModelBinding, target: Target): Promise<ResolvedWorkerModel> {
    const { display, routeId, baseUrl, auth, keyRef, maxTokens } = pinned(binding, target);
    const [credential, modelInfo] = await Promise.all([
      credentials.resolve(keyRef).catch(() => undefined),
      llm.resolveModelInfo(display.provider, display.model).catch(() => undefined),
    ]);
    const configured = pinned(binding, target);
    if (target === 'desktop') requireDesktopInputs(modelInfo?.inputModalities);
    else requireWorkerInputs(modelInfo);
    const { reasoningDisabled, reasoningEfforts, incompatibleChatEffort } = configured;
    if (!credential?.value) throw new WorkerError(keyMissing);
    const key = typeof credential.value === 'string' && normalizeApiKey(credential.value);
    if (!key || !key.ok) throw new WorkerError('所选模型的 API Key 格式无效，请在「设置 → 模型」重新填写。');
    const apiKey = key.value;
    if (auth === 'api-key' && apiKey.includes('sk-ant-oat')) {
      throw new WorkerError('所选 Anthropic Messages 提供商需要 API Key。');
    }
    const contextWindow = modelInfo?.context?.contextWindow;
    const acceptsImages = modelInfo?.inputModalities?.includes('image');
    const adaptiveReasoning = await hasLegacyAdaptiveReasoning(configured);
    return {
      ...display, routeId, baseUrl, auth, apiKey, maxTokens,
      ...(contextWindow && { contextWindow }), ...(acceptsImages && { acceptsImages }),
      ...(reasoningDisabled && { reasoningDisabled }),
      ...(reasoningEfforts && { reasoningEfforts }),
      ...(incompatibleChatEffort && { incompatibleChatEffort: true }),
      ...(adaptiveReasoning && { adaptiveReasoning: true }),
      ...(modelInfo?.reasoning && { modelReasoning: modelInfo.reasoning }),
    };
  }

  return {
    list: (): Promise<ModelOption[]> => list('worker'),
    listDesktop: (selection?: WorkerModelSelection): Promise<ModelOption[]> => list('desktop', selection),
    resolve: (binding: WorkerModelBinding): Promise<ResolvedWorkerModel> => resolve(binding, 'worker'),
    resolveDesktop: (binding: WorkerModelBinding): Promise<ResolvedWorkerModel> => resolve(binding, 'desktop'),

    async contextWindow(binding: WorkerModelBinding, sampledWindow: number, signal?: AbortSignal): Promise<number | undefined> {
      if (!binding.routeId) return;
      try {
        const info = await llm.resolveModelInfo(binding.provider, binding.model, signal);
        const capacity = info.context?.contextWindow;
        if (capacity === undefined || !Number.isSafeInteger(capacity) || capacity <= 0) return;
        if (capacity !== sampledWindow) {
          const key = JSON.stringify([binding.provider, binding.model]);
          const routeId = meterRoutes.get(key) ?? current(binding, 'worker').routeId;
          if (ctx.on) meterRoutes.set(key, routeId);
          if (routeId !== binding.routeId) return;
        }
        return capacity;
      } catch {
        // A removed or reconfigured route must not prevent opening the recorded conversation.
        return;
      }
    },

    async select(selection: WorkerModelSelection): Promise<WorkerModelBinding> {
      const { display, routeId, keyRef } = current(selection);
      const [modelInfo, key] = await Promise.all([
        llm.resolveModelInfo(display.provider, display.model).catch(() => undefined),
        credentials.describe(keyRef).catch(() => undefined),
      ]);
      const route = pinned({ ...display, routeId }, undefined);
      requireWorkerInputs(modelInfo);
      if (!key?.configured) throw new WorkerError(keyMissing);
      const requested = selection.reasoningEffort;
      if (display.protocol === 'openai-responses' && requested && !['default', 'provider-default'].includes(requested)) {
        const reasoning = resolveWorkerReasoning({ ...route, ...display, modelReasoning: modelInfo.reasoning }, requested);
        if (reasoning.effort !== requested && !reasoning.acceptsLegacyEffort) {
          throw new WorkerError('所选推理档位已不适用于当前模型，请重新选择默认或可用档位。');
        }
      }
      return { ...display, label: modelInfo.name, routeId };
    },
  };
}
