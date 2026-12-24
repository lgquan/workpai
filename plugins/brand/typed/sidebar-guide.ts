const guideSlot = 'workpai.sidebar.guide-search';

export function sidebarGuideAdapter(bundle: string) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-sidebar-right/client.js')) return;
  return (source: string) => {
    const render = 'fallback:(0,react_jsx_runtime.jsxs)(ShippedGuide,{children:[visibleEntries.map(';
    const entryEnd = '),hasEntryActions&&';
    const entryClass = 'className:GuideBody_module_css_default.entryCell,';
    const described = 'const described=visibleEntries.length<=MAX_DESCRIBED_ENTRIES;';
    const declaration = 'key:GUIDE_ID,locale:NS,children:{';
    // The stored guide tab title reflects the language at creation, even after a restart.
    const titleRegistration = 'name:`sidebar.right.pane.tab.title`,key:GUIDE_ID},GuideTitle';
    const titleComponent = 'function GuideTitle({useTabInfo}){const{tab}=useTabInfo();';
    const titleText = 'GuideBody_module_css_default.titleIcon}),tab.title';
    if (![titleRegistration, titleComponent, titleText].every(part => source.includes(part))) {
      throw new Error('DSH sidebar guide title contract changed');
    }
    const start = source.indexOf(render);
    const end = source.indexOf(entryEnd, start + render.length);
    const entry = source.slice(start + render.length, end);
    if (start < 0 || end < 0 || !entry.includes(entryClass) || !entry.includes(described) || !source.includes(declaration)) {
      throw new Error('DSH sidebar guide contract changed');
    }

    // Keep the DSH entry renderer and terminal provider, including their tab actions and Shell menu.
    const renderEntry = entry
      .replace('entry=>{', '(entry, compact = false)=>{')
      .replace(described, `
        const described = !compact && visibleEntries.length <= MAX_DESCRIBED_ENTRIES;
        if (compact) {
          const title = entry.title();
          const shortTitle = { '工作区文件': '文件', '新建终端': '终端', 'Workspace files': 'Files', 'New terminal': 'Terminal' }[title] ?? title;
          entry = { ...entry, title: () => shortTitle };
        }`)
      .replace(entryClass, `${entryClass}"data-workpai-guide-card":compact ? entry.kind : void 0,`);
    const guide = `fallback:(0,react_jsx_runtime.jsxs)(ShippedGuide,{children:[
      renderSlot(${JSON.stringify(guideSlot)},{},{hookContext:useTabInfo}),
      (renderEntry => {
        const isCompact = entry => entry.kind === 'files' || entry.kind === 'terminal' || entry.kind === 'browser';
        return [
          (0,react_jsx_runtime.jsx)('div', {
            className: 'workpai-guide-cards',
            children: visibleEntries.filter(isCompact).map(entry => renderEntry(entry, true)),
          }, 'workpai-guide-cards'),
          visibleEntries.filter(entry => !isCompact(entry)).map(entry => renderEntry(entry)),
        ];
      })(${renderEntry})`;
    return (source.slice(0, start) + guide + source.slice(end + 1))
      .replace(titleRegistration, 'name:`sidebar.right.pane.tab.title`,key:GUIDE_ID,locale:NS},GuideTitle')
      .replace(titleComponent, 'function GuideTitle({t}){')
      .replace(titleText, 'GuideBody_module_css_default.titleIcon}),t(`tab.guide.title`)')
      .replace(declaration, `${declaration}"${guideSlot}":{kind:\`list\`,scope:\`session\`,inject:{hooks:{tabInfo:guideTabInfoFactory}}},`);
  };
}
