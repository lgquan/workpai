import { adaptClientModule, replaceClientAnchors } from '../client-module.mjs';

export const workerSessionPrefix = 'workpai-worker-';
export const projectClaudeSessionPrefix = 'workpai-claude-';

const isWorker = value => `typeof ${value}===\`string\`&&(${value}.startsWith(${JSON.stringify(workerSessionPrefix)})||${value}.startsWith(${JSON.stringify(projectClaudeSessionPrefix)}))`;
const isMarina = value => `typeof ${value}===\`string\`&&${value}.startsWith(${JSON.stringify('session-workpai-global-router')})`;

// Adapt the pinned DSH client for worker conversation presentation and controls.
const adaptations = {
  '@deepseek-ai/dsh-client-ui-user-questions/client.js': [
    // These Worker answers belong to the native tool row only.
    ['kind:`answered-user-question`,target:`chat`,match:event=>{',
      'kind:`answered-user-question`,target:`chat`,match:event=>{if(event.data?.meta?.workPaiQuestionInProcess===true)return null;'],
  ],
  '@deepseek-ai/dsh-client-ui-conversation/client.js': [
    // The projected Claude conversation and its registered sidebar owner have different IDs.
    ['const composerSeat=',
      'const archivedChat=workspaces.archivedSessionIds.includes(props.projectSessionId??sessionId);const composerSeat='],
    ['"data-composer-seat":``,', '"data-composer-seat":``,inert:archivedChat,"aria-disabled":archivedChat||undefined,'],
    ['variant===`composer`&&input!==void 0&&sessionId!==void 0?renderSlot(`conversation.composer.dock`,{}):null,activity?null:(0,react_jsx_runtime.jsx)(ContextMeter,{useProjection,t,Portal})',
      'variant===`composer`&&input!==void 0&&sessionId!==void 0&&!marinaComposer?renderSlot(`conversation.composer.dock`,{}):null,activity||marinaComposer?null:(0,react_jsx_runtime.jsx)(ContextMeter,{useProjection,t,Portal,worker:workerComposer})'],
    ['const onToggleCommandMenu=()=>{', 'const onToggleCommandMenu=event=>{'],
    ['toggleCommandMenu?.(keyboard.caretSpan())', 'toggleCommandMenu?.(keyboard.caretSpan(),event.currentTarget)'],
    ['void 0:selection=>{shell.dismissPopup();const snapshot=shell.snapshot;',
      `void 0:(selection,anchor)=>{shell.dismissPopup();const snapshot=shell.snapshot;
      const projectMenu = sessionId.startsWith(${JSON.stringify(projectClaudeSessionPrefix)});`],
    ['span:{...selection,draftRev:snapshot.draftRev}})},stop:()=>{stop(sessionId)}',
      `span:{...selection,draftRev:snapshot.draftRev}, composerAnchor: projectMenu ? anchor : undefined},
        projectMenu ? ['skill', 'workpai-connector', 'workpai-knowledge'] : []
      )},stop:()=>{stop(sessionId)}`],
    // Claude plan claims send the same resource references as ordinary prompts.
    ['return claim.submit(args,this.deps.actx,attachments)',
      `if (claim.name === 'plan' && attempt.occurrences.some(reference => reference.source?.startsWith('workpai-'))) {
        const triggers = this.deps.inputTriggers();
        const draft = snapshotDraft(attempt.draftSnapshot, attempt.occurrences, void 0, attempt.quotes);
        const serialized = await serializeDraftPrompt(draft, (source, ref) => triggers.serializeReference(source, ref, attempt.signal));
        if (this.dead(attempt)) return;
        args = argsAfter(serialized, claim.token);
      }
      return claim.submit(args,this.deps.actx,attachments)`],
    // The transient Claude projection belongs to its registered project's session.
    ['workspaces.items.find(workspace=>workspace.sessionIds.includes(sessionId));const pendingWorkspace=',
      'workspaces.items.find(workspace=>workspace.sessionIds.includes(props.projectSessionId??sessionId));const pendingWorkspace='],
    // The sidebar chooses the project before opening its Claude chat.
    ['children:[(0,react_jsx_runtime.jsx)(WorkspaceChip,{buttonRef:pickerAnchor,',
      'children:[props.projectSessionId===void 0&&(0,react_jsx_runtime.jsx)(WorkspaceChip,{buttonRef:pickerAnchor,'],
    ['renderSlot(`conversation.hero.workspace`,{open:pickerOpen,anchorRef:pickerAnchor,',
      'props.projectSessionId===void 0&&renderSlot(`conversation.hero.workspace`,{open:pickerOpen,anchorRef:pickerAnchor,'],
    ['placeholder,accessory}){const input=useInput(s=>s);', 'placeholder,accessory,singleSubmitAction}){const input=useInput(s=>s);'],
    // Use the native Continue control, with the project turn ID in place of the DSH failure sequence.
    ['const retryableFailure=useProjection(`conversationContinuation`)',
      `const retryableFailure=useProjection(sessionId?.startsWith(${JSON.stringify(projectClaudeSessionPrefix)}) ? 'workPaiProjectResume' : 'conversationContinuation')`],
    ['binding.session.projections.faceOf(`conversationContinuation`).getSnapshot()!==failureSeq',
      `binding.session.projections.faceOf(id.startsWith(${JSON.stringify(projectClaudeSessionPrefix)}) ? 'workPaiProjectResume' : 'conversationContinuation').getSnapshot()!==failureSeq`],
    ['const primaryStops=running&&steeringAvailable&&!sending&&(empty||blocked!==void 0);',
      'const primaryStops=running&&(singleSubmitAction||steeringAvailable&&!sending&&(empty||blocked!==void 0));'],
    ['const interruptible=running&&steeringAvailable&&sending;',
      'const interruptible=running&&!singleSubmitAction&&steeringAvailable&&sending;'],
    // The WorkPai file channel accepts non-image files on continuable Worker views too.
    ['const continuable=subagent?.address.mode===`continuable`;',
      `const continuable=subagent?.address.mode===\`continuable\`;
       const workerComposer = ${isWorker('sessionId')};
       const marinaComposer = ${isMarina('sessionId')};
       const imagesOnly = continuable && !workerComposer;`],
    ['if(continuable&&files.some', 'if(imagesOnly&&files.some'],
    ['[uploadDenied,locked,machineBusy,subagent,continuable,addFiles,',
      '[uploadDenied,locked,machineBusy,subagent,continuable,imagesOnly,addFiles,'],
    ['accept:continuable?IMAGE_MEDIA_TYPES.join', 'accept:imagesOnly?IMAGE_MEDIA_TYPES.join'],
    ['if(path===``||!directory&&isImageMediaType(file.type)){uploads.push(file);',
      `if(path===\`\`||!directory&&(isImageMediaType(file.type)||(${isWorker('sessionId')}))){uploads.push(file);`],
    ['"data-composer-card":true,onClick:workspaceTrigger',
      '"data-composer-card":true,"data-composer-empty":empty&&!claimActive,onClick:workspaceTrigger'],
    ['placeholderText,placeholderSessionId:editable', 'placeholderText:workerComposer?``:placeholderText,placeholderSessionId:editable'],
    ['onWorkspaceKeyDown,hint,showPlaceholder:draft===``',
      'onWorkspaceKeyDown,hint,showPlaceholder:!workerComposer&&draft===``'],
    ['function ContextMeter({useProjection,t,Portal}){const pressure=useProjection(`contextPressure`);const breakdown=useProjection(`contextBreakdown`);',
      `function ContextMeter({useProjection,t,Portal,worker}){
        const sample = useProjection(worker ? 'workPaiWorkerContext' : 'contextPressure');
        const nativeBreakdown = useProjection('contextBreakdown');
        const pressure = worker && sample ? { pressureTokens: sample.usedTokens, contextWindow: sample.contextWindow } : sample;
        const breakdown = worker ? sample?.breakdown : nativeBreakdown;`],
    ['const percent=context.percent;const reading=`${percent}%`;',
      `const percent = worker ? Math.min(100, context.usedTokens / context.contextWindow * 100) : context.percent;
       const reading = worker && percent > 0 && percent < 0.01 ? '<0.01%' : Number(percent.toFixed(2)) + '%';`],
    ['className:ContextMeter_module_css_default.trigger,', 'className:ContextMeter_module_css_default.trigger,"data-worker-context-meter":worker ? "" : undefined,'],
  ],
  '@deepseek-ai/dsh-client-ui-input-trigger/client.js': [
    // The project popover owns focus while searching. Preserve the original
    // composer selection and close if the draft changes under the popover.
    ['track(draft,caret,guard,draftRev){if(this.disposed)return;',
      `track(draft,caret,guard,draftRev){if(this.disposed)return;
      const addHit = this.menu.getSnapshot().hit;
      if (addHit?.composerAnchor) {
        if (guard.tier === 'frozen' || addHit.span.draftRev !== draftRev) this.dismiss();
        else return;
      }`],
    ['const highlight=state.open?state.highlight:null;',
      'const nativeOpen=state.open&&!state.hit?.composerAnchor;const highlight=nativeOpen?state.highlight:null;'],
    ['if(!state.open)return;const onPointerDown=ev=>', 'if(!nativeOpen)return;const onPointerDown=ev=>'],
    ['[state.open,onDismiss]);if(!state.open)return null;', '[nativeOpen,onDismiss]);if(!nativeOpen)return null;'],
    ['const groups=state.groups.filter(g=>g.source!==ev.source);',
      `const groups=state.hit?.composerAnchor
        ? state.groups.map(group => group.source === ev.source ? {...group, status: 'failed', items: []} : group)
        : state.groups.filter(g=>g.source!==ev.source);`],
    ['const roster=this.deps.roster.sources(hit.trigger);',
      'const roster=this.deps.roster.sources(hit.trigger).filter(source=>!source.composerOnly);'],
    ['if(launched||!prev.open||prev.hit===null||prev.hit.trigger!==hit.trigger)this.menu.set(seedGroups(this.menu.getSnapshot(),roster));',
      `if (launched || !prev.open || prev.hit?.trigger !== hit.trigger || prev.groups.length !== roster.length
          || prev.groups.some((group, index) => group.source !== roster[index].name)) {
        this.menu.set(seedGroups(this.menu.getSnapshot(), roster));
      }`],
    ['toggleSource(source,hit){', 'toggleSource(source,hit,additionalSources=[]){'],
    ['const match=this.deps.roster.sources(hit.trigger).find(item=>item.name===source);if(match===void 0){this.dismiss();return}',
      `const sources = this.deps.roster.sources(hit.trigger).filter(item => item.name === source || additionalSources.includes(item.name));
      if (!sources.some(item => item.name === source)) { this.dismiss(); return; }`],
    ['seedGroups(this.menu.getSnapshot(),[match])', 'seedGroups(this.menu.getSnapshot(),sources)'],
    ['this.refreshHeaders(hit,[match]);this.fetchCandidates(hit,[match])', 'this.refreshHeaders(hit,sources);this.fetchCandidates(hit,sources)'],
    // Preserve DSH's group priority while the earlier sources are still loading.
    ['if(g.items.length>0)return{source:g.source,index:0}',
      'const index=g.items.findIndex(item=>!item.disabled);if(index!==-1)return{source:g.source,index}'],
    ['highlight.index<g.items.length?highlight:null', 'highlight.index<g.items.length&&!g.items[highlight.index].disabled?highlight:null'],
    ['for(let i=0;i<g.items.length;i++)out.push({source:g.source,index:i})',
      'for(let i=0;i<g.items.length;i++)if(!g.items[i].disabled)out.push({source:g.source,index:i})'],
    ['if(candidate===void 0)return;const src=', 'if(candidate===void 0||candidate.disabled)return;const src='],
    ['"aria-selected":active,className:clsx(MenuView_module_css_default.item,',
      '"aria-selected":active,disabled:item.disabled,title:item.description,className:clsx(MenuView_module_css_default.item,'],
    ['const launched=this.launcher.getSnapshot();const roster=this.deps.roster.sources(this.hit.trigger).filter(source=>launched===null||source.name===launched);',
      'const roster=this.deps.roster.sources(this.hit.trigger).filter(source=>this.menu.getSnapshot().groups.some(group=>group.source===source.name));'],
    ['this.fetchCandidates(hit,this.deps.roster.sources(hit.trigger))', 'this.refreshOpenMenu()'],
    ['owner.codec.serialize(ref,signal)', 'owner.codec.serialize(ref,signal,this.project())'],
  ],
  '@deepseek-ai/dsh-client-ui-skill/client.js': [
    // The installed Worker catalog shares the native skill section and search.
    ['return new TextSearchIndex(skills,skill=>({fuzzy:[skill.name]})).search(query).map(skill=>({name:skill.name,description:skill.modelInvocable?skill.description:`${t(`menu.userOnly`)} · ${skill.description}`}))',
      `const rows = skills.map(skill => ({ name: skill.name, description: skill.modelInvocable ? skill.description : t('menu.userOnly') + ' · ' + skill.description }));
      if (session.sessionId.startsWith(${JSON.stringify(projectClaudeSessionPrefix)})) {
        try {
          const response = await fetch('/api/worker/skill-market', {signal, cache: 'no-store'});
          if (!response.ok) throw new Error('WorkPai skill catalog unavailable');
          const { skills: installed } = await response.json();
          rows.push(...installed.filter(skill => skill.installed && (!skill.external ||
            (skill.enabled && skill.external.status !== 'unavailable'))).map(skill => ({
            name: skill.external ? skill.name : skill.id, label: skill.name, value: skill.id, disabled: !skill.enabled,
            description: skill.enabled ? skill.description : [document.documentElement.lang.startsWith('zh') ? '未启用' : 'Disabled', skill.description].filter(Boolean).join(' · '),
          })));
        } catch (error) {
          if (!signal.aborted) console.warn('[WorkPai] Could not load installed skills:', error);
        }
        if (skills.some(skill => skill.name === 'office')) {
          for (const [name, description] of [['office-docx', 'Word'], ['office-pptx', 'PowerPoint'], ['office-xlsx', 'Excel']]) {
            if (!rows.some(skill => skill.name === name)) rows.push({ name, description });
          }
        }
      }
      return signal.aborted ? [] : new TextSearchIndex(rows, skill => ({ fuzzy: [skill.name, skill.label] })).search(query);`],
    ['onPick({candidate}){return{text:`/${candidate.name} `}}',
      `onPick({candidate}){
        if (candidate.value === undefined) return {text: '/' + candidate.name + ' '};
        const label = candidate.label ?? candidate.name;
        return {insert: {source: 'workpai-skill', ref: candidate.value, label, clipboardText: '@' + label}};
      }`],
  ],
  '@deepseek-ai/dsh-api-session-controller/client.js': [
    ['if(this.address===void 0){const clientTimeZone=resolvedClientTimeZone();result=await this.remote.session.prompt',
      `if(this.address===void 0||(${isWorker('this.sessionId')})&&content.some(part=>part.type===\`file\`)){const clientTimeZone=resolvedClientTimeZone();result=await this.remote.session.prompt`],
    ['sessionId:this.sessionId,mode,content,clientTimeZone},signal)',
      `sessionId:this.sessionId,mode,content,clientTimeZone,
        ...(content.length === 0 && this.sessionId.startsWith(${JSON.stringify(projectClaudeSessionPrefix)}) && {
          resumeFrom: this.projections.faceOf('workPaiProjectResume').getSnapshot(),
          resumeLanguage: document.documentElement.lang.startsWith('zh') ? 'zh' : 'en',
        })},signal)`],
    ['observeSubmissionEvent(event){if(this.submissionSettlements.size===0)return;',
      `observeSubmissionEvent(event){if(this.submissionSettlements.size===0)return;
       // Project Router queries persist separately from the Worker transcript.
       if (event.type === 'plugin:workpai/project-router-reply' && event.data?.status === 'pending') {
         const requestId = event.data.id;
         if (this.submissionSettlements.has(requestId)) {
           this.firstPromptPendingTurn = false;
           this.acceptPrompt(requestId);
           this.scheduleObservedRetirement(requestId, []);
         }
         return;
       }`],
  ],
};

export function workerComposerAdapter(url) {
  const entries = Object.entries(adaptations).filter(([name]) => url.includes(name));
  if (!entries.length) return undefined;
  return source => {
    for (const [entry, replacements] of entries) {
      const packageName = entry.slice(0, -'/client.js'.length);
      source = adaptClientModule(source, packageName, module =>
        replaceClientAnchors(module, replacements, `Worker composer adaptation did not match ${entry}`));
    }
    return source;
  };
}
