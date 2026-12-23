// The pinned DSH conversation renders a directory picker for unregistered blank
// sessions. Keep its native chat and composer and bypass that picker for this ID.
const conversationChanges = [
  // Use the same blank state for the native header style and the title and tabs slot.
  ['const blank=session===void 0||conversation===void 0||session.blank&&conversationPhase(session,conversation)===`blank`;return(0,react_jsx_runtime.jsxs)(`header`',
    'const blank=!window.isWorkPaiGlobalRouter?.(sessionId)&&(session===void 0||conversation===void 0||session.blank&&conversationPhase(session,conversation)===`blank`);return(0,react_jsx_runtime.jsxs)(`header`'],
  ['ConversationRoot_module_css_default.crumbCurrent),children:summary.displayTitle}',
    'ConversationRoot_module_css_default.crumbCurrent),children:window.isWorkPaiGlobalRouter?.(summary.id)?window.workPaiGlobalRouterName:summary.displayTitle}'],
  ['if(session.blank&&conversationPhase(session,conversation)===`blank`)return null;const viewId=view??active?.id;',
    'const viewId=view??active?.id;if(session.blank&&conversationPhase(session,conversation)===`blank`&&!(window.isWorkPaiGlobalRouter?.(session.sessionId)&&viewId===`workpai-workspace-memory`))return null;'],
  ['const inert=sessionId===void 0||hero&&chipTitle===void 0;',
    'const globalChat = window.isWorkPaiGlobalRouter?.(sessionId);const inert=sessionId===void 0||!globalChat&&hero&&chipTitle===void 0;'],
  ['hero&&heroWorkspaceRow,zone', 'hero&&!globalChat&&heroWorkspaceRow,zone'],
  ['"data-conversation-session":sessionId,"data-conversation-region":`chat`',
    '"data-conversation-session":sessionId,"data-workpai-global-chat":globalChat?"":undefined,"data-conversation-region":`chat`'],
  ['const promptDenied=useAccess(`session/prompt`)', 'const globalChat = window.isWorkPaiGlobalRouter?.(sessionId);const promptDenied=useAccess(`session/prompt`)'],
  ['const placeholderText=placeholder??(disabled?', 'const placeholderText=globalChat&&!disabled&&!canSteerQueue?t(`input.send`):placeholder??(disabled?'],
];

const sidebarChanges = [
  ['const toggle=(0,react_jsx_runtime.jsx)',
    'const globalLogoRail=window.workPaiGlobalRouterId&&!wide&&!windowsTitlebar&&document.documentElement.hasAttribute(`data-workpai-titlebar`);const toggle=(0,react_jsx_runtime.jsx)'],
  ['label:toggleLabel,shortcutKeys:shortcut?.keys,delayMs:500,side:captionTooltipSide,portal:drawer',
    'label:globalLogoRail?()=>window.workPaiGlobalRouterName+(document.documentElement.lang.startsWith(`zh`)?` · 个人助理`:` · Personal assistant`):toggleLabel,'
    + 'shortcutKeys:globalLogoRail?undefined:shortcut?.keys,delayMs:500,side:captionTooltipSide,portal:drawer||!!globalLogoRail'],
  ['className:SidebarRoot_module_css_default.brandIdentity,"aria-hidden":`true`',
    'className:SidebarRoot_module_css_default.brandIdentity,"aria-hidden":window.workPaiGlobalRouterId?undefined:`true`'],
  ['className:SidebarRoot_module_css_default.brandMark,children:renderSlot(`sidebar.brand.mark`,{size:24}',
    'className:SidebarRoot_module_css_default.brandMark,children:renderSlot(`sidebar.brand.mark`,{size:24,wide:true}'],
  ['return darwinDesktop||!canStartSession?(0,react_jsx_runtime.jsx)(`span`,{className:clsx(SidebarRoot_module_css_default.brand,SidebarRoot_module_css_default.wide)',
    'return window.workPaiGlobalRouterId||darwinDesktop||!canStartSession?(0,react_jsx_runtime.jsx)(`span`,{className:clsx(SidebarRoot_module_css_default.brand,SidebarRoot_module_css_default.wide)'],
];

// Archive positions exist only on the visible timeline. Never send them to a
// DSH log cursor, projection, submission receipt or assistant stream.
const historyChanges = [
  ['async loadOlder(options){const request=this.prepareOlder();',
    `async marinaPage(before) {
      const response = await fetch('/api/global-router/history', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: this.sessionId, before }),
      });
      if (!response.ok) throw new Error('Marina history unavailable');
      return response.json();
    }
    async loadOlder(options){const request=this.prepareOlder();`],
  ['await events.prepend({beforeSeq:request.beforeSeq,...HISTORY_PAGE_OPTIONS});',
    `if (request.beforeSeq <= 0 && window.isWorkPaiGlobalRouter?.(this.sessionId)) {
      request.page = await this.marinaPage(request.beforeSeq);
    } else {
      await events.prepend({beforeSeq:request.beforeSeq,...HISTORY_PAGE_OPTIONS});
      if (request.page && !request.page.hasMore && window.isWorkPaiGlobalRouter?.(this.sessionId)) {
        request.page.hasMore = true;
      }
    }`],
  ['this.baseSeq=entries[0]===void 0?this.baseSeq:SessionLogOffset(entries[0].event.seq);',
    `if (entries.length) {
      const first = entries[0].event.seq;
      if (first < 0 && window.isWorkPaiGlobalRouter?.(this.sessionId)) {
        this.baseSeq = first;
        this.marinaHistory = true;
        this.blankBit = false;
      } else this.baseSeq = SessionLogOffset(first);
    }`],
  ['this.eventSource.replace(visible,hasMore);',
    `this.eventSource.replace(visible,hasMore);
    const revision = this.marinaWindow = {};
    if (!hasMore && window.isWorkPaiGlobalRouter?.(this.sessionId)) {
      const stream = this.events;
      const current = () => this.events === stream && this.marinaWindow === revision;
      this.marinaPage(0).then(page => {
        if (!current() || !page.entries.length) return;
        this.prependWindow(page.entries, page.hasMore);
        this.notifier.markDirty();
      }).catch(() => {
        if (!current()) return;
        this.historyLoadStatus = 'error';
        this.hasMore = true;
        this.eventSource.prepend([], true);
        this.notifier.markDirty();
      });
    }`],
  ['handleBlank(blank){blank=blank&&this.projections.values()',
    'handleBlank(blank){blank=blank&&!this.marinaHistory&&this.projections.values()'],
  // Keep the native retry button visible on a fresh segment. If the retry
  // comes back empty, the native blank state applies again automatically.
  ['blank:this.blankBit,', 'blank:this.blankBit&&!(this.hasMore&&window.isWorkPaiGlobalRouter?.(this.sessionId)),'],
];

export function globalRouterClientAdapter(bundle) {
  const changes = [];
  if (bundle.includes('@deepseek-ai/dsh-api-session-controller/client.js')) changes.push(...historyChanges);
  if (bundle.includes('@deepseek-ai/dsh-client-ui-conversation/client.js')) changes.push(...conversationChanges);
  if (bundle.includes('@deepseek-ai/dsh-client-ui-sidebar/client.js')) changes.push(...sidebarChanges);
  if (!changes.length) return;
  return source => {
    for (const [anchor, replacement] of changes) {
      if (source.split(anchor).length !== 2) throw new Error('DSH global chat anchor changed: ' + anchor);
      source = source.replace(anchor, replacement);
    }
    return source;
  };
}
