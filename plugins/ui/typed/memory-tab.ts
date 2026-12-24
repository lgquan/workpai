export const memoryTabStatusSlot = 'workpai.memory.tab-status';
export const memoryView = 'workpai-workspace-memory';

export function memoryTabAdapter(bundle: string) {
  const moduleId = '@deepseek-ai/dsh-client-ui-conversation';
  if (!bundle.includes(`${moduleId}/client.js`)) return;
  return (source: string) => {
    const tabLabel = 'children:(0,react_jsx_runtime.jsx)(ViewTabLabel,{label:viewTab.label})},viewTab.id)';
    const slotDefinition = '"conversation.session.header.views.actions":{kind:`list`,scope:`root`}';
    const start = source.indexOf(`id:\`${moduleId}\`,factory:`);
    const end = source.indexOf('return module.exports', start);
    const code = source.slice(start, end);
    if (start < 0 || end < 0 || !code.includes(tabLabel) || !code.includes(slotDefinition)) {
      throw new Error('DSH conversation tab status slot contract changed');
    }
    const adapted = code.replace(tabLabel,
      `children:viewTab.id===${JSON.stringify(memoryView)}`
      + `?(0,react_jsx_runtime.jsxs)("span",{className:"workpai-memory-tab-label",children:[`
      + `(0,react_jsx_runtime.jsx)(ViewTabLabel,{label:viewTab.label}),renderSlot(${JSON.stringify(memoryTabStatusSlot)},{})]})`
      + `:(0,react_jsx_runtime.jsx)(ViewTabLabel,{label:viewTab.label})},viewTab.id)`)
      .replace(slotDefinition, `${slotDefinition},"${memoryTabStatusSlot}":{kind:\`single\`,scope:\`root\`}`);
    return source.slice(0, start) + adapted + source.slice(end);
  };
}
