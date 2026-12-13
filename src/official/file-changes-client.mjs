const factory = 'id:`@deepseek-ai/dsh-client-ui-deliverables`,factory:';
const nativeTail = /ctx\.slots\.inject\(`conversation\.chat\.turnTail`,\(\)=>ctx\.slots\.register\(\{name:`conversation\.chat\.turnTail`,id:`@deepseek-ai\/dsh-client-ui-deliverables`,([\s\S]+?)\},DeliverablesTail\)\);/u;

export function adaptFileChangesClient(bundle) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-deliverables/client.js')) return;
  return source => {
    const start = source.indexOf(factory);
    if (start === -1) throw new Error('DSH file changes client factory missing');
    const end = source.indexOf('return module.exports', start);
    if (end === -1) throw new Error('DSH file changes client factory changed');
    const module = source.slice(start, end);
    const gate = 'const announced=showCodeDiff?matched.changes:null;';
    const codeSetting = 'const showCodeDiff=useShowCodeDiff(value=>value);';
    const child = 'children:{"deliverables.file.actions":{kind:`list`,scope:`session`}},';
    const reviewAction = 'children:[changes!==null&&(0,react_jsx_runtime.jsx)(ChangedFiles,';
    const reviewSlot = 'workpai.worktree.changes-action';
    const reviewTab = 'function ReviewTab({useTabInfo,sessionId,';
    const reviewCoordinates = 'const{seq}=coordinates;const cwd=useSessions(sessions=>sessions.byId[sessionId]?.cwd);';
    const matchPresented = 'if(event.type===`deliverables/presented`)return isPresentedData(event.data)?';
    if (!nativeTail.test(module)
      || ![gate, codeSetting, child, matchPresented, reviewAction, reviewTab, reviewCoordinates].every(anchor => module.includes(anchor))) {
      throw new Error('DSH file changes client contract changed');
    }
    // The group delivery is a chat node. Reuse the same component, hooks and review tab as the native turn tail.
    const adapted = module.replace(nativeTail, (_whole, options) =>
      'const registerDeliverables=(name,render,children)=>ctx.slots.inject(name,()=>ctx.slots.register({name,id:`@deepseek-ai/dsh-client-ui-deliverables`,children,'
      + options.replace(child, '') + '},render));'
      + `registerDeliverables(\`conversation.chat.turnTail\`,DeliverablesTail,{"deliverables.file.actions":{kind:\`list\`,scope:\`session\`},"${reviewSlot}":{kind:\`list\`,scope:\`session\`}});`
      + 'registerDeliverables(`workpai.worker.changed-files`,props=>(0,react_jsx_runtime.jsx)(Deliverables,'
      + '{...props,renderSlot:()=>null,matched:{changes:Number.isSafeInteger(props.changesSeq)?{seq:props.changesSeq}:null,presented:props.presented??[]}}));')
      .replace(matchPresented, 'if(event.type===`deliverables/presented`)return isPresentedData(event.data)&&!event.data.callId.startsWith(`workpai-group:`)?')
      .replace(codeSetting, '')
      .replace(reviewAction, `children:[changes!==null&&renderSlot(\`${reviewSlot}\`,{}),changes!==null&&(0,react_jsx_runtime.jsx)(ChangedFiles,`)
      // The sidebar belongs to the registered chat, but a change card can come from its Claude view.
      .replace(reviewTab, 'function ReviewTab({useTabInfo,sessionId:sidebarSessionId,')
      .replace(reviewCoordinates, 'const{seq,sessionId}=coordinates;'
        + 'const cwd=useSessions(sessions=>sessions.byId[sessionId]?.cwd??sessions.byId[sidebarSessionId]?.cwd);')
      .replace(gate, 'const announced=matched.changes;');
    return source.slice(0, start) + adapted + source.slice(end);
  };
}
