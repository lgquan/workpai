import { defineDomain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';

export const modelProviderOrderEndpoint = '/api/model-provider-order';

const providerOrderDomain = defineDomain({
  name: 'workpai_model_provider_order',
  version: 1,
  global: {
    schema: z.object({ providerIds: z.array(z.string().min(1).max(256)).max(256)
      .refine(ids => new Set(ids).size === ids.length) }),
    initial: { providerIds: [] },
  },
  tables: {},
});

const orderLabels = {
  zh: { up: '上移 {name}', down: '下移 {name}', error: '无法保存供应商顺序，请重试。' },
  en: { up: 'Move {name} up', down: 'Move {name} down', error: 'Could not save provider order. Try again.' },
  ja: { up: '{name}を上へ移動', down: '{name}を下へ移動', error: 'プロバイダーの順序を保存できませんでした。もう一度お試しください。' },
  es: { up: 'Mover {name} hacia arriba', down: 'Mover {name} hacia abajo', error: 'No se pudo guardar el orden de los proveedores. Inténtalo de nuevo.' },
  fr: { up: 'Monter {name}', down: 'Descendre {name}', error: 'Impossible d’enregistrer l’ordre des fournisseurs. Réessayez.' },
  de: { up: '{name} nach oben verschieben', down: '{name} nach unten verschieben', error: 'Die Anbietersortierung konnte nicht gespeichert werden. Versuchen Sie es erneut.' },
  ru: { up: 'Переместить {name} вверх', down: 'Переместить {name} вниз', error: 'Не удалось сохранить порядок провайдеров. Повторите попытку.' },
  pt: { up: 'Mover {name} para cima', down: 'Mover {name} para baixo', error: 'Não foi possível salvar a ordem dos provedores. Tente novamente.' },
};

function validProviderIds(value) {
  return Array.isArray(value) && value.length <= 256
    && value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(id))
    && new Set(value).size === value.length;
}

export function sortProviders(items, providerId, providerIds, fallback = items) {
  const saved = new Map(providerIds.map((id, index) => [id, index]));
  const original = new Map(fallback.map((item, index) => [providerId(item), index]));
  return items.toSorted((left, right) => {
    const leftRank = saved.get(providerId(left));
    const rightRank = saved.get(providerId(right));
    if (leftRank !== undefined || rightRank !== undefined) {
      if (leftRank === undefined) return 1;
      if (rightRank === undefined) return -1;
      if (leftRank !== rightRank) return leftRank - rightRank;
    }
    return (original.get(providerId(left)) ?? 0) - (original.get(providerId(right)) ?? 0);
  });
}

export function moveProvider(ids, providerId, direction) {
  if (!validProviderIds(ids) || ![-1, 1].includes(direction)) return;
  const from = ids.indexOf(providerId);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= ids.length) return;
  const next = [...ids];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

function createClientModelProviderOrder(initial, endpoint, labels) {
  let providerIds = initial;
  let resolveText;
  let snapshot = { providerIds, pending: false, error: null };
  const listeners = new Set();
  const publish = next => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const persist = async next => {
    if (snapshot.pending) return false;
    publish({ ...snapshot, pending: true, error: null });
    try {
      const response = await fetch(endpoint, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ providerIds: next }),
      });
      if (!response.ok) throw new Error('provider-order-write-failed');
      const result = await response.json();
      providerIds = result.providerIds;
      publish({ providerIds, pending: false, error: null });
      return true;
    } catch {
      publish({ ...snapshot, pending: false, error: label('error') });
      return false;
    }
  };
  function label(action, name) {
    const dictionary = Object.fromEntries(Object.entries(labels).map(([language, copy]) => [language, copy[action]]));
    const language = (document.documentElement.lang || navigator.language || 'en').slice(0, 2).toLowerCase();
    const template = resolveText?.(dictionary) ?? dictionary[language] ?? dictionary.en;
    return template.replace('{name}', () => name ?? '');
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    label,
    setLocaleResolver(resolver) { resolveText = resolver; },
    sort(items, getId, fallback = items) {
      return sortProviders(items, getId, providerIds, fallback);
    },
    ensure(ids) {
      if (!validProviderIds(ids) || snapshot.pending) return Promise.resolve(false);
      const present = new Set(ids);
      const next = [...providerIds.filter(id => present.has(id)), ...ids.filter(id => !providerIds.includes(id))];
      return next.length === providerIds.length && next.every((id, index) => id === providerIds[index])
        ? Promise.resolve(false)
        : persist(next);
    },
    move(ids, id, direction) {
      if (snapshot.pending || !validProviderIds(ids)) return Promise.resolve(false);
      const next = moveProvider(ids, id, direction);
      return next === undefined ? Promise.resolve(false) : persist(next);
    },
  };
}

export async function createModelProviderOrder(ctx) {
  const domain = await ctx.storageDomain.open(providerOrderDomain);
  const global = domain.global;

  function injection() {
    return {
      kind: 'script',
      text: `globalThis.workPaiModelProviderOrder=(()=>{${validProviderIds.toString()};${sortProviders.toString()};${moveProvider.toString()};return (${createClientModelProviderOrder.toString()})(${JSON.stringify(global.get().providerIds)},${JSON.stringify(modelProviderOrderEndpoint)},${JSON.stringify(orderLabels)});})();`,
    };
  }

  async function handle(request, pathname) {
    if (pathname !== modelProviderOrderEndpoint) return;
    if (request.method !== 'PUT') return new Response(null, { status: 405, headers: { allow: 'PUT' } });
    if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return new Response(null, { status: 403 });
    const body = await request.json().catch(() => undefined);
    if (!validProviderIds(body?.providerIds)) return new Response(null, { status: 400 });
    try {
      await global.set({ providerIds: body.providerIds });
    } catch {
      return Response.json({ error: 'provider-order-write-failed' }, { status: 500 });
    }
    return Response.json({ providerIds: body.providerIds }, { headers: { 'cache-control': 'no-store' } });
  }

  function sortModels(models) {
    return sortProviders(models, model => model.provider, global.get().providerIds);
  }

  return { injection, handle, sortModels, close: () => domain.close() };
}

export function adaptModelProviderOrderClient(bundle) {
  const adaptations = [adaptModelSettingsClient(bundle), adaptModelSelectionClient(bundle)].filter(Boolean);
  if (!adaptations.length) return;
  return source => adaptations.reduce((current, adapt) => adapt(current), source);
}

function adaptModelSettingsClient(bundle) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-settings-models/client.js')) return;
  return source => {
      const factory = 'id:`@deepseek-ai/dsh-client-ui-settings-models`,factory:require=>{';
      const sectionEnd = 'function Loaded({injected,renderSlot})';
      const end = source.indexOf('return module.exports', source.indexOf(factory));
      const start = source.indexOf(factory);
      const section = source.slice(start, end);
      const stateAnchor = 'const snapshot=injected.useSnapshot(value=>value);const state={...snapshot,rows:snapshot.rows.map(';
      const configuredAnchor = 'const configured=state.rows.filter(row=>row.configured);';
      const mapAnchor = 'configured.map(row=>{';
      const rowCardAnchor = 'className:`${ModelsSection_module_css_default[`rowCard`]}';
      const actionsAnchor = 'className:ModelsSection_module_css_default[`rowActions`],children:[';
      const noticeAnchor = '!state.writable&&state.status===`ready`?';
      if (start < 0 || end < 0 || !section.includes(sectionEnd)
        || ![stateAnchor, configuredAnchor, mapAnchor, rowCardAnchor, actionsAnchor, noticeAnchor].every(anchor => section.includes(anchor))) {
        throw new Error('DSH model settings client contract changed');
      }
      const buttons = [
        '(0,react_jsx_runtime.jsx)(`button`,{type:`button`,className:`workpai-provider-order-button`,'
          + '"aria-label":providerOrder.label(`up`,row.entry.displayName),'
          + 'disabled:!state.writable||state.status!==`ready`||providerOrderSnapshot.pending||orderIndex===0,'
          + 'onClick:()=>{void providerOrder.move(configuredIds,row.entry.provider,-1)},'
          + 'children:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconChevronUpOutlineRegular,{size:16})}),',
        '(0,react_jsx_runtime.jsx)(`button`,{type:`button`,className:`workpai-provider-order-button`,'
          + '"aria-label":providerOrder.label(`down`,row.entry.displayName),'
          + 'disabled:!state.writable||state.status!==`ready`||providerOrderSnapshot.pending||orderIndex===configuredIds.length-1,'
          + 'onClick:()=>{void providerOrder.move(configuredIds,row.entry.provider,1)},'
          + 'children:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconChevronDownOutlineRegular,{size:16})}),',
      ].join('');
      return source.slice(0, start) + section
        .replace(stateAnchor, 'const snapshot=injected.useSnapshot(value=>value);'
          + 'const providerOrder=globalThis.workPaiModelProviderOrder;'
          + 'const providerOrderSnapshot=(0,react.useSyncExternalStore)(providerOrder.subscribe,providerOrder.getSnapshot);'
          + 'const initialConfiguredIds=snapshot.rows.filter(row=>row.configured).map(row=>row.entry.provider);'
          + 'const initialConfiguredKey=initialConfiguredIds.join(`\\0`);'
          + '(0,react.useEffect)(()=>{if(snapshot.status===`ready`)void providerOrder.ensure(initialConfiguredIds)},[snapshot.status,initialConfiguredKey]);'
          + 'const orderedRows=providerOrder.sort(snapshot.rows,row=>row.entry.provider,snapshot.rows);'
          + 'const state={...snapshot,rows:orderedRows.map(')
        .replace(configuredAnchor, configuredAnchor + 'const configuredIds=configured.map(row=>row.entry.provider);')
        .replace(mapAnchor, 'configured.map((row,orderIndex)=>{')
        .replace(rowCardAnchor, rowCardAnchor + ' workpai-provider-order-row')
        .replace(actionsAnchor, actionsAnchor + `(0,react_jsx_runtime.jsxs)(\`span\`,{className:\`workpai-provider-order-actions\`,children:[${buttons}]}),`)
        .replace(noticeAnchor, 'providerOrderSnapshot.error?(0,react_jsx_runtime.jsx)(`p`,{className:`workpai-provider-order-error`,role:`alert`,children:providerOrderSnapshot.error}):null,' + noticeAnchor)
        + source.slice(end);
  };
}

// The settings shell exposes its shared instance through the sidebar slot.
// Resolve it when the empty menu is shown, after the plugins have registered.
function renderModelSetup({ h, css, Chevron, getSettings, t, resolveText, itemRef, close, triggerRef }) {
  const settings = getSettings();
  if (!settings?.openSection) return null;
  function configure() {
    close();
    triggerRef.current?.focus();
    settings.openSection('models');
  }
  return h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
    h('div', { role: 'status', className: css.empty }, t('empty.models')),
    h('div', { role: 'menu', 'aria-label': t('menu.model') },
      h('button', { ref: itemRef(), type: 'button', role: 'menuitem', className: css.cell, onClick: configure },
        h('span', { className: css.cellLabel }, resolveText({ zh: '去配置模型', en: 'Set up a model' })),
        h(Chevron, { className: css.cellChevron }))));
}

function adaptModelSelectionClient(bundle) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-model-selection/client.js')) return;
  return source => {
      const factory = 'id:`@deepseek-ai/dsh-client-ui-model-selection`,factory:require=>{';
      const start = source.indexOf(factory);
      const end = source.indexOf('return module.exports', start);
      const section = source.slice(start, end);
      const sorter = 'function orderModelProviders(groups){return groups.toSorted((left,right)=>(left.id===`deepseek-account`?0:left.id===`deepseek-official`?1:2)-(right.id===`deepseek-account`?0:right.id===`deepseek-official`?1:2))}';
      const selectionState = 'const state=(0,react.useSyncExternalStore)(fn=>directory.subscribe(fn),()=>directory.getSnapshot());';
      const groups = 'orderModelProviders(state.groups)';
      const dependencies = '[state.groups,accountProviderName]';
      const component = 'function ModelSelect({locked,available,directory,';
      const inject = 'return{available,directory:directory.store,';
      const empty = '(0,react_jsx_runtime.jsx)(`div`,{className:ModelSelect_module_css_default.empty,role:`status`,children:t(choices.length===0?`empty.models`:`search.empty`)})';
      const anchors = [sorter, selectionState, groups, dependencies, component, inject, empty];
      if (start < 0 || end < 0 || !anchors.every(anchor => section.includes(anchor))) {
        throw new Error('DSH model selection client contract changed');
      }
      const setup = `(${renderModelSetup.toString()})({h:react.createElement,css:ModelSelect_module_css_default,`
        + 'Chevron:_deepseek_ai_dsh_client_ui_primitives_client.IconChevronRightOutlineRegular,'
        + 'getSettings,t,resolveText,itemRef,close,triggerRef})';
      const defaultOrder = 'function defaultModelProviderOrder(groups){return groups.toSorted((left,right)=>(left.id===`deepseek-account`?0:left.id===`deepseek-official`?1:2)-(right.id===`deepseek-account`?0:right.id===`deepseek-official`?1:2))}';
      const customOrder = 'function orderModelProviders(groups){return globalThis.workPaiModelProviderOrder.sort(groups,group=>group.id,defaultModelProviderOrder(groups))}';
      return source.slice(0, start) + section
        .replace(sorter, defaultOrder + customOrder)
        .replace(selectionState, selectionState + 'const providerOrder=globalThis.workPaiModelProviderOrder;'
          + 'const providerOrderSnapshot=(0,react.useSyncExternalStore)(providerOrder.subscribe,providerOrder.getSnapshot);')
        .replace(groups, 'providerOrder.sort(state.groups,group=>group.id,defaultModelProviderOrder(state.groups))')
        .replace(dependencies, '[state.groups,accountProviderName,providerOrderSnapshot]')
        .replace(component, component + 'getSettings,')
        .replace(inject, inject + 'getSettings:()=>ctx.slots.entriesOfSlot(`sidebar.settings`)[0]?.store?.create().actions,')
        .replace(empty, () => `((choices.length===0&&${setup})||${empty})`)
        + source.slice(end);
  };
}
