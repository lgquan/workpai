import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expandAssistantStream } from '@deepseek-ai/dsh-llm';

import { createTestSession } from '../test/session-fixture.mjs';
import { deriveTurnTokenUsage } from '@deepseek-ai/dsh-token-meter/client';
import { createNativeWorkerHistory, omitPresentedFileChanges } from './native-history.mjs';
import { createSdkChatTranscript } from './claude-stream.mjs';
import { createWorkerOutput } from './worker-output.mjs';
import { readWorkerEntries } from './worker-history.mjs';
import { workerSubagentEvent, workerSubagentProjection, workerTodoProjection } from './native-progress.mjs';
import { recordTrajectoryTiming, workerTrajectoryTimingProjection } from './native-trajectory.mjs';

const sourceId = 'b334a0ec-e545-4a24-9cb0-5e829d17ac20';
const user = { id: `user:${sourceId}`, type: 'user', text: 'Read the project.', taskId: 'task-a', at: '2026-12-01T10:00:00.000Z' };
const tool = { id: 'tool:call-a:claude-a', type: 'tool', tool: 'Read', target: 'README.md', state: 'running', at: '2026-12-01T10:00:01.000Z' };
const assistant = { id: 'assistant:msg-a:claude-a', type: 'assistant', text: 'It is a desktop assistant.', at: '2026-12-01T10:00:02.000Z' };
const model = { provider: 'fixture', model: 'test-model' };
const entriesFor = session => session.snapshotEvents().filter(event => event.type !== 'session/end-seed');

test('auto compaction finishes once inside the current turn before the next reply in live chat and replay', () => {
  const progress = { type: 'compaction', id: 'pending', at: tool.at };
  const complete = { ...progress, id: 'boundary', finishedAt: assistant.at };
  for (const live of [true, false]) {
    const session = createTestSession('auto-compact-' + live);
    const history = createNativeWorkerHistory({ session, model });
    const sync = (rows, status = 'running') => history.sync({ entries: [user, ...rows], session: { status } });
    const compactEvents = () => entriesFor(session).filter(event => event.type.startsWith('compaction/'));
    if (live) {
      sync([progress]);
      sync([progress]);
      sync([]); // The SDK clears its status just before publishing the boundary.
      assert.deepEqual(compactEvents().map(event => event.type), ['compaction/start']);
      sync([complete]);
      assert.deepEqual(compactEvents().map(event => event.type), ['compaction/start', 'compaction/end']);
    }
    const rows = [complete, { ...complete, id: 'another' }, assistant];
    sync(rows, 'completed');
    sync(rows, 'completed');
    const events = entriesFor(session);
    assert.deepEqual(events.filter(event => !event.type.startsWith('plugin:')).map(event => event.type), [
      'turn/start', 'step/start', 'user/message', 'compaction/start', 'compaction/end',
      'compaction/start', 'compaction/end', 'assistant/message', 'step/end', 'turn/end',
    ]);
    const [start, end, next, last] = compactEvents();
    assert.equal(start.data.turn, 1);
    assert.match(start.data.compactionId, /^workpai-auto-compact:/u);
    assert.deepEqual(start.data, end.data);
    assert.deepEqual(next.data, last.data);
    assert.notEqual(start.data.compactionId, next.data.compactionId);
    const timing = events.findLast(event => event.type === 'plugin:workpai-worker/trajectory-timing' && event.data.seq === start.seq);
    assert.deepEqual(timing.data.sample, { startedAt: Date.parse(progress.at), finishedAt: Date.parse(assistant.at) });
  }
});

test('auto compaction between tool steps stays after the preceding assistant output in the same turn', () => {
  const session = createTestSession('compact-after-tool');
  const history = createNativeWorkerHistory({ session, model });
  const call = { ...tool, at: assistant.at, assistantId: assistant.id, state: 'completed', text: 'result' };
  const compact = { type: 'compaction', id: 'boundary', at: '2026-12-01T10:00:03.000Z', finishedAt: '2026-12-01T10:00:05.000Z' };
  const final = { ...assistant, id: 'assistant:msg-b:claude-a', at: '2026-12-01T10:00:06.000Z', text: 'Done' };
  history.sync({ entries: [user, assistant, call, compact, final], session: { status: 'completed' } });
  const timeline = entriesFor(session).filter(event => ['turn/start', 'assistant/message', 'compaction/start',
    'compaction/end', 'turn/end'].includes(event.type));
  assert.deepEqual(timeline.map(event => event.data.message?.id ?? event.type), [
    'turn/start', assistant.id, 'compaction/start', 'compaction/end', final.id, 'turn/end',
  ]);
});

test('auto compaction without a boundary cannot report success on failure, fallback or closure', () => {
  for (const status of ['failed', 'cancelled', 'closed', 'fallback']) {
    const session = createTestSession('unfinished-' + status);
    const history = createNativeWorkerHistory({ session, model });
    history.sync({ entries: [user, { type: 'compaction', id: 'pending', at: tool.at }], session: { status: 'running' } });
    if (status === 'closed') history.close();
    else if (status === 'fallback') history.sync({ entries: [user, { ...assistant, partial: true }], task: { status: 'running' } });
    else history.sync({ entries: [user], task: { status } });
    const ends = entriesFor(session).filter(event => event.type === 'compaction/end');
    assert.equal(ends.length, 1);
    assert.ok(ends[0].data.error);
    history.close();
  }
});

test('external skill names replace IDs in sent bubbles and replay but keep editable queue references', async () => {
  const text = '@技能:ext_0123456789abcdef-ego-browser  查天气 @技能:anysearch\n保留 @技能:ext_example';
  const expected = '@技能:ego-browser  查天气 @技能:anysearch\n保留 @技能:ext_example';
  const input = { id: sourceId, at: user.at, text, fromProjectComposer: true };
  const project = state => readWorkerEntries([{ workerId: 'workpai-project-worker', origin: 'direct', prompt: text,
    chatInputs: [{ ...input, state }] }], {});
  for (const live of [true, false]) {
    const session = createTestSession('external-reference-' + live);
    const history = createNativeWorkerHistory({ session, model, projectQueue: true });
    if (live) {
      history.sync({ entries: await project('queued'), session: { status: 'queued' } });
      const queue = entriesFor(session).find(event => event.type === 'agent/inbox/spliced');
      assert.equal(queue.data.inserted[0].content[0].text, text);
    }
    history.sync({ entries: await project('accepted'), session: { status: 'completed' } });
    const messages = entriesFor(session).filter(event => event.type === 'user/message');
    assert.deepEqual(messages.map(event => event.data.content[0].text), [expected]);
  }
});

test('voice markers disappear from both project chat streams and replay without changing the original text', () => {
  const text = '[laughs]你好[laughing]！`[sad]` [giggles](link) 「[laughs]」';
  const expected = '你好！`[sad]` [giggles](link) 「[laughs]」';
  const reply = { ...assistant, text };
  for (const live of [true, false]) {
    const session = createTestSession(`voice-tags-${live}`);
    const frames = [];
    const history = createNativeWorkerHistory({ session, model, publishAssistantStream: frame => frames.push(frame) });
    const prompt = { ...user, text: '[laughs]' };
    if (live) {
      for (let i = 1; i < text.length; i++) {
        history.sync({ session: { status: 'running' }, entries: [prompt, { ...reply, text: text.slice(0, i), partial: true }] });
      }
    }
    history.sync({ session: { status: 'completed' }, entries: [prompt, reply] });
    if (live) assert.equal(frames.filter(frame => frame.chunk?.type === 'text-delta').map(frame => frame.chunk.text).join(''), expected);
    const events = entriesFor(session);
    assert.equal(events.find(event => event.type === 'assistant/message').data.message.content[0].text, expected);
    assert.equal(events.find(event => event.type === 'user/message').data.content[0].text, prompt.text);
    assert.equal(reply.text, text);
  }
});

test('projects all screenshots for a live tool step and a cold replay', () => {
  const attachment = { attachmentId: 'a'.repeat(64), mediaType: 'image/png', bytes: 4200, width: 660, height: 440, name: '项目窗口.png' };
  const detail = { ...attachment, attachmentId: 'b'.repeat(64), width: 240, height: 180, name: '局部截图.png' };
  const call = { ...tool, tool: 'mcp__we_hive_desktop__capture_window', target: undefined };
  const result = { ...call, state: 'completed', finishedAt: assistant.at, text: '查看了 2 张图像', resultImages: [attachment, detail] };
  function project(live) {
    const session = createTestSession(`desktop-capture-${live}`);
    const history = createNativeWorkerHistory({ session, model });
    if (live) history.sync({ entries: [user, call], session: { status: 'running' } });
    history.sync({ entries: [user, result, assistant], session: { status: 'completed' } });
    const events = entriesFor(session);
    assert.equal(events.find(event => event.type === 'tool/call').data.name, 'mcp__workpai_desktop__capture_window');
    return events.filter(event => event.type === 'tool/result').map(event => event.data.message);
  }
  const live = project(true);
  assert.equal(live.length, 1);
  assert.deepEqual(live[0].content, [
    { type: 'text', text: result.text }, { type: 'image', attachment }, { type: 'image', attachment: detail },
  ]);
  assert.deepEqual(project(false).map(row => row.content), live.map(row => row.content));
});

test('selected screenshots and presented image previews follow the reply once in live streaming and replay', () => {
  const imageAttachments = ['a', 'b'].map(id => ({
    attachmentId: id.repeat(64), mediaType: 'image/png', bytes: 42, width: 40, height: 20, name: id + '.png',
  }));
  const images = imageAttachments.map(attachment => ({ type: 'image', attachment }));
  const presentedFiles = [{ path: 'images/b.png', description: '原图' }];
  for (const live of [true, false]) {
    const session = createTestSession('selected-images-' + live);
    const frames = [];
    const history = createNativeWorkerHistory({ session, model, publishAssistantStream: frame => frames.push(frame) });
    if (live) history.sync({ entries: [user, { ...assistant, partial: true }], session: { status: 'running' } });
    const settled = { entries: [user, { ...assistant, imageAttachments }], session: { status: 'completed' },
      turnMetrics: [{ inputIds: [sourceId], assistantId: assistant.id, presentedFiles }] };
    history.sync(settled);
    history.sync(settled);
    const replies = entriesFor(session).filter(event => event.type === 'assistant/message');
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0].data.message.content, [{ type: 'text', text: assistant.text }, ...images]);
    const cards = entriesFor(session).filter(event => event.type === 'deliverables/presented');
    assert.deepEqual(cards.map(event => event.data.files), [presentedFiles]);
    if (live) assert.deepEqual(frames.filter(frame => frame.chunk?.block?.type === 'image').map(frame => frame.chunk.block), images);
  }
});

test('a presented file is not repeated in the same turn file-change card', () => {
  const cwd = process.platform === 'win32' ? 'C:\\workspace' : '/workspace';
  const changes = { summary: { files: [
    { path: `${cwd}/delivered.txt`, display: 'delivered.txt', added: 9, deleted: 0 },
    { path: `${cwd}/other.txt`, display: 'other.txt', added: 2, deleted: 1 },
  ], total: 2, added: 11, deleted: 1 }, diffs: [{ path: 'delivered.txt' }, { path: 'other.txt' }] };
  const filtered = omitPresentedFileChanges(changes, [{ path: 'delivered.txt', description: '最终文件' }], cwd);
  assert.deepEqual(filtered.summary, { files: [changes.summary.files[1]], total: 1, added: 2, deleted: 1 });
  assert.deepEqual(filtered.diffs, [changes.diffs[1]]);
  assert.equal(omitPresentedFileChanges({ summary: { files: [changes.summary.files[0]], total: 1, added: 9, deleted: 0 }, diffs: [changes.diffs[0]] },
    [{ path: 'delivered.txt' }], cwd), undefined);
});

test('native history keeps the delivery card and omits its duplicate edit card', () => {
  const session = createTestSession('native-delivery-no-duplicate');
  const history = createNativeWorkerHistory({ session, model });
  const changes = { summary: { files: [{ path: 'delivered.txt', display: 'delivered.txt', added: 9, deleted: 0 }],
    total: 1, added: 9, deleted: 0 }, diffs: [{ kind: 'added', path: 'delivered.txt' }] };
  history.sync({ entries: [user, assistant], session: { status: 'completed' }, turnMetrics: [{
    inputIds: [sourceId], assistantId: assistant.id, fileChanges: changes,
    presentedFiles: [{ path: 'delivered.txt', description: '最终文件' }],
  }] });
  const events = entriesFor(session);
  assert.equal(events.filter(event => event.type === 'plugin:workpai/file-changes').length, 0);
  assert.deepEqual(events.filter(event => event.type === 'deliverables/presented').map(event => event.data.files), [
    [{ path: 'delivered.txt', description: '最终文件' }],
  ]);
});

test('shows queued compaction immediately and settles its command card without an extra chat turn', () => {
  const session = createTestSession('native-compaction');
  const history = createNativeWorkerHistory({ session, model });
  const command = { id: 'user:compact', type: 'command', name: 'compact', at: user.at, status: 'queued' };
  history.sync({ entries: [command], session: { status: 'queued' } });
  history.sync({ entries: [{ ...command, status: 'running' }], session: { status: 'running' } });
  assert.deepEqual(entriesFor(session).map(event => event.type), ['command/run']);
  const finished = { ...command, status: 'completed', finishedAt: '2026-12-01T10:00:32.000Z' };
  history.sync({ entries: [finished], session: { status: 'completed' } });
  history.sync({ entries: [finished], session: { status: 'completed' } });
  assert.deepEqual(entriesFor(session).map(event => event.type), ['command/run', 'command/done']);
  assert.deepEqual(entriesFor(session)[1].data, {
    commandId: command.id, kind: 'success', text: '会话已压缩。 用时 32 秒。',
  });
});

test('materializes Claude progress in DSH Session events and settles the same native assistant stream', () => {
  const session = createTestSession('native-projection');
  const frames = [];
  const history = createNativeWorkerHistory({ session, model, publishAssistantStream: frame => frames.push(frame) });
  const sync = (entries, status = 'running', usage) => history.sync({
    session: { status }, task: { status, createdAt: user.at }, entries, usage,
  });
  sync([{ ...user, state: 'queued' }]);
  assert.deepEqual(entriesFor(session), []);
  sync([user, tool]);
  assert.deepEqual(entriesFor(session).map(event => event.type), ['turn/start', 'step/start', 'user/message', 'tool/call']);
  assert.equal(entriesFor(session)[2].data.source.rpcId, sourceId);
  assert.deepEqual(history.turnForTask('task-a'), { turn: 1, seq: 2, messageId: user.id });
  assert.deepEqual(entriesFor(session)[3].data.arguments, '{"file_path":"README.md"}');

  const settledTool = { ...tool, state: 'completed', text: 'Project notes' };
  sync([user, { ...tool, state: 'completed' }]);
  assert.equal(entriesFor(session).some(event => event.type === 'tool/result'), false);
  sync([user, settledTool, { ...assistant, text: 'It is', partial: true }]);
  sync([user, settledTool, { ...assistant, text: 'It is a desktop', partial: true }]);
  assert.deepEqual(frames.filter(frame => frame.chunk?.type === 'text-delta').map(frame => frame.chunk.text), ['It is', ' a desktop']);
  const usage = { inputTokens: 30, outputTokens: 6, cacheReadTokens: 10, cacheWriteTokens: 4, complete: true };
  sync([user, settledTool, assistant], 'completed', usage);
  sync([user, settledTool, assistant], 'completed', usage);
  const events = entriesFor(session);
  assert.deepEqual(events.map(event => event.type), [
    'turn/start', 'step/start', 'user/message', 'tool/call', 'tool/result',
    'assistant/message', 'step/end', 'turn/end', 'assistant/attempt',
  ]);
  assert.equal(events[4].data.message.content[0].text, 'Project notes');
  const finalized = events[5];
  assert.deepEqual(finalized.data.message, {
    id: assistant.id, role: 'assistant', source: { kind: 'model', ...model },
    content: [{ type: 'text', text: assistant.text }],
  });
  assert.deepEqual(history.turnForTask('task-a').reply, {
    step: finalized.data.step, seq: finalized.seq, messageId: assistant.id,
  });
  assert.equal(frames[0].type, 'start');
  assert.deepEqual(frames.map(frame => frame.revision), frames.map((_, index) => index + 1));
  assert.deepEqual(frames.at(-1).outcome, { kind: 'committed', eventType: 'assistant/message', seq: finalized.seq });
  assert.deepEqual([...expandAssistantStream(finalized.data.stream)], frames.filter(frame => frame.type === 'chunk')
    .map(({ time, chunk }) => ({ time, chunk })));
  const unassignedUsage = events.at(-1);
  assert.deepEqual(unassignedUsage.data.stream[0].chunk.usage, {
    inputTokens: 16, outputTokens: 6, cacheReadTokens: 10, cacheWriteTokens: 4, totalTokens: 36,
  });
  assert.equal(unassignedUsage.data.turn, 0);
  assert.equal(unassignedUsage.data.step, 0);
});

test('an unfinished stream cannot block the next reply while a retry is running', async t => {
  for (const retry of [true, false]) {
    const session = createTestSession('retry-' + retry);
    const frames = [];
    const history = createNativeWorkerHistory({ session, model, publishAssistantStream: frame => frames.push(frame) });
    const runtime = { entries: new Map() };
    const sync = (status = 'running') => history.sync({ entries: [user, ...runtime.entries.values()], session: { status } });
    const output = createWorkerOutput({ runtime, signal: t.signal, publish: sync });
    const observe = createSdkChatTranscript(new Set(), event => output.onMessage(event));
    const send = event => observe({ type: 'stream_event', event });
    await send({ type: 'message_start', message: { id: 'msg_old' } });
    output.onGatewayReasoning({ id: 'msg_old', text: 'Checking' });
    await send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Old' } });
    if (retry) await observe({ type: 'system', subtype: 'api_retry' });
    await send({ type: 'message_start', message: { id: 'msg_new' } });
    await send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'New' } });
    assert.deepEqual(frames.filter(frame => frame.chunk?.type === 'text-delta').map(frame => frame.chunk.text), ['Old', 'New']);
    await send({ type: 'message_stop' });
    sync('completed');
    const replies = entriesFor(session).filter(event => event.type === 'assistant/message');
    assert.deepEqual(replies.map(event => [event.data.message.id, Boolean(event.data.interrupted)]),
      [['assistant:msg_old', true], ['assistant:msg_new', false]]);
  }
});

test('renders reasoning before tools and settles reasoning and text in a shared reply', () => {
  const session = createTestSession('native-reasoning');
  const frames = [];
  const history = createNativeWorkerHistory({ session, model, publishAssistantStream: frame => frames.push(frame) });
  const reasoning = {
    id: 'assistant:msg-reasoning:claude-a', type: 'assistant', reasoning: 'Read', reasoningPartial: true,
    at: '2026-12-01T10:00:00.500Z',
  };
  const completedReasoning = { ...reasoning, reasoning: 'Read README.', reasoningPartial: false };
  const completedTool = { ...tool, state: 'completed', text: 'Project notes' };
  const response = { ...assistant, reasoning: 'Identify the project.', reasoningPartial: false };
  const finalUsage = { inputTokens: 19, outputTokens: 11, reasoningTokens: 4, complete: true };
  const toolUsage = { inputTokens: 8, outputTokens: 5, reasoningTokens: 3, complete: true };
  const task = { status: 'running', createdAt: user.at };
  const sync = (entries, status = task.status) => history.sync({
    entries, task: { ...task, status }, usage: status === 'completed' ? finalUsage : undefined,
    turnMetrics: status === 'completed' ? [{ inputIds: [sourceId], assistantId: response.id, usage: finalUsage }] : [],
    activeRequests: [{ assistantId: reasoning.id, usage: toolUsage }],
  });
  sync([user, reasoning]);
  assert.deepEqual(frames.map(frame => frame.chunk?.type ?? frame.type), ['start', 'block-start', 'reasoning-delta']);
  sync([user, completedReasoning, tool, {
    id: response.id, type: response.type, at: response.at, reasoning: 'Identify', reasoningPartial: true,
  }]);
  sync([user, completedReasoning, completedTool, { ...response, text: 'It is', partial: true }]);
  sync([user, completedReasoning, completedTool, response], 'completed');
  sync([user, completedReasoning, completedTool, response], 'completed');

  const events = entriesFor(session);
  const replies = events.filter(event => event.type === 'assistant/message');
  assert.deepEqual(replies.map(event => event.data.message.content), [
    [{ type: 'reasoning', text: completedReasoning.reasoning }],
    [{ type: 'reasoning', text: response.reasoning }, { type: 'text', text: response.text }],
  ]);
  assert.deepEqual(frames.filter(frame => frame.chunk?.type === 'reasoning-delta').map(frame => frame.chunk.text),
    ['Read', ' README.', 'Identify', ' the project.']);
  assert.deepEqual(frames.filter(frame => frame.chunk?.type === 'text-delta').map(frame => frame.chunk.text), ['It is', ' a desktop assistant.']);
  assert.deepEqual(history.turnForTask('task-a').reply, {
    step: replies[1].data.step, seq: replies[1].seq, messageId: response.id,
  });
  assert.deepEqual(replies.map(reply => [...expandAssistantStream(reply.data.stream)]
    .find(frame => frame.chunk.type === 'usage').chunk.usage.reasoningTokens), [3, 1]);
  assert.equal(deriveTurnTokenUsage(events).totalTokens, 30);
});

test('a live clarification waits for its SDK tool result without recording a false interruption', () => {
  const session = createTestSession('native-clarification');
  const history = createNativeWorkerHistory({ session, model });
  const call = { id: 'tool:question:claude-a', type: 'tool', tool: 'AskUserQuestion', state: 'interrupted', at: tool.at };
  const sync = (entries, status = 'running') => history.sync({
    entries: [user, ...entries], task: { status, attemptCreatedAt: user.at },
  });
  sync([call]);
  assert.equal(session.snapshotEvents().some(event => event.type === 'tool/result'), false);
  sync([{ ...call, state: 'completed', text: 'User answered.', finishedAt: assistant.at }], 'completed');
  const results = session.snapshotEvents().filter(event => event.type === 'tool/result');
  assert.equal(results.length, 1);
  assert.equal(results[0].data.message.isError, false);
});

test('project clarification keeps the native question and answer payloads on the same tool call', () => {
  const session = createTestSession('native-clarification-details');
  const history = createNativeWorkerHistory({ session, model, projectQueue: true });
  const questions = [
    { question: 'Which files?', header: 'Files', options: [{ label: 'README', description: 'Check the README.' }], multiSelect: true },
    { question: 'Any notes?', header: 'Notes', options: [] },
    { question: 'Anything else?', header: 'Other', options: [] },
  ];
  const call = { id: 'tool:question:claude-a', type: 'tool', tool: 'AskUserQuestion', state: 'interrupted', at: tool.at, questions };
  const answers = [{ selected: ['README'] }, { selected: [], custom: 'Check the examples too.' }, { selected: [] }];
  history.sync({ entries: [user, call], session: { status: 'running' } });
  const finished = { ...call, answers, state: 'completed', finishedAt: assistant.at, text: 'Claude received the answers.' };
  history.sync({ entries: [user, finished, assistant], session: { status: 'completed' } });
  const events = session.snapshotEvents();
  const invoked = events.find(event => event.type === 'tool/call');
  const result = events.find(event => event.type === 'tool/result');
  assert.equal(invoked.data.name, 'ask_user_question');
  assert.deepEqual(JSON.parse(invoked.data.arguments).questions[0],
    { question: 'Which files?', id: '0', header: 'Files', options: questions[0].options, multi_select: true });
  assert.equal(result.data.message.toolCallId, invoked.data.callId);
  assert.equal(result.data.meta.workPaiQuestionInProcess, true);
  assert.deepEqual(JSON.parse(result.data.message.content[0].text).answers, answers.map((answer, index) => ({ ...answer, id: String(index) })));
  assert.equal(events.filter(event => event.type === 'user/message').length, 1);
  assert.equal(events.filter(event => event.type === 'turn/end').length, 1);
});

test('replays history once, updates the cumulative token sample, and closes interrupted work on the same turn', () => {
  const session = createTestSession('native-projection');
  const frames = [];
  const history = createNativeWorkerHistory({ session, publishAssistantStream: frame => frames.push(frame) });
  const settledTool = { ...tool, state: 'completed' };
  const first = [user, settledTool, assistant];
  const previousUsage = { inputTokens: 7, outputTokens: 5 };
  history.sync({ entries: first, session: { status: 'completed' }, usage: previousUsage });
  assert.equal(frames.length, 0);
  const nextUser = { id: 'prompt:b', type: 'user', text: 'Continue.', at: '2026-12-01T11:00:00.000Z' };
  const partial = { id: 'assistant:msg-b:claude-a', type: 'assistant', text: 'Working', partial: true, at: '2026-12-01T11:00:01.000Z' };
  const runningTool = { ...tool, id: 'tool:call-b:claude-a', at: '2026-12-01T11:00:02.000Z' };
  const entries = [...first, nextUser, partial, runningTool];
  const task = { status: 'running', attemptCreatedAt: nextUser.at };
  history.sync({ entries, task, usage: previousUsage });
  history.sync({ entries, task: { ...task, status: 'cancelled' }, usage: { inputTokens: 18, outputTokens: 9 } });
  history.close();
  const events = entriesFor(session);
  assert.deepEqual(events.filter(event => event.type === 'turn/end').map(event => event.data.reason), [
    { kind: 'completed' }, { kind: 'aborted', reason: { kind: 'user' } },
  ]);
  assert.equal(events.find(event => event.type === 'assistant/message' && event.data.message.id === partial.id).data.interrupted, true);
  assert.equal(events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === runningTool.id).data.error.code, 'ABORTED');
  const usage = events.filter(event => event.type === 'assistant/attempt');
  assert.deepEqual(usage.map(event => event.data.stream[0].chunk.usage.totalTokens), [12, 15]);
  assert.deepEqual(usage.map(event => [event.data.turn, event.data.step]), [[0, 0], [0, 1]]);
  assert.equal(events.filter(event => event.type === 'user/message').length, 2);
});

test('retires an undelivered native composer submission and records a visible turn failure', () => {
  const session = createTestSession('native-projection');
  const history = createNativeWorkerHistory({ session });
  const task = { status: 'failed', attemptCreatedAt: user.at, error: 'Claude API Key unavailable.' };
  history.sync({ entries: [{ ...user, state: 'queued' }], task: { ...task, status: 'queued' } });
  assert.equal(entriesFor(session).length, 0);

  const snapshot = { entries: [{ ...user, state: 'not-delivered' }], task };
  history.sync(snapshot);
  history.sync(snapshot);
  const [inserted, removed, started, ended] = entriesFor(session);
  assert.deepEqual(entriesFor(session).map(event => event.type), [
    'agent/inbox/spliced', 'agent/inbox/spliced', 'turn/start', 'turn/end',
  ]);
  assert.equal(inserted.data.inserted[0].source.rpcId, sourceId);
  assert.deepEqual(removed.data, { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' });
  assert.equal(started.data.turn, ended.data.turn);
  assert.deepEqual(ended.data.reason, { kind: 'error', error: { code: 'UNKNOWN', message: task.error } });
});

test('holds an accepted follow-up until the preceding streamed response is settled', () => {
  const session = createTestSession('native-projection');
  const frames = [];
  const history = createNativeWorkerHistory({ session, publishAssistantStream: frame => frames.push(frame) });
  const sync = (entries, status = 'running') => history.sync({ entries, task: { status, createdAt: user.at } });
  const partial = { ...assistant, text: 'It is', partial: true };
  const followup = { id: 'user:followup', type: 'user', text: 'More details?', state: 'accepted', at: tool.at };
  const nextReply = { id: 'assistant:msg-b:claude-a', type: 'assistant', text: 'Details', at: '2026-12-01T10:00:03.000Z' };
  sync([user, partial]);
  sync([user, followup, partial]);
  assert.deepEqual(entriesFor(session).map(event => event.type), ['turn/start', 'step/start', 'user/message']);
  assert.deepEqual(frames.filter(frame => frame.chunk?.type === 'text-delta').map(frame => frame.chunk.text), ['It is']);

  sync([user, followup, assistant, { ...nextReply, partial: true }]);
  sync([user, followup, assistant, nextReply], 'completed');
  const messages = entriesFor(session).filter(event => event.type === 'user/message' || event.type === 'assistant/message');
  assert.deepEqual(messages.map(event => event.data.message?.id ?? event.data.id), [user.id, assistant.id, followup.id, nextReply.id]);
  assert.deepEqual(messages.filter(event => event.type === 'assistant/message').map(event => [event.data.message.content[0].text, event.data.interrupted]), [
    [assistant.text, undefined], [nextReply.text, undefined],
  ]);
});

test('exposes exact SDK turn usage through the native disclosure without inflating legacy totals', () => {
  const session = createTestSession('native-projection');
  const history = createNativeWorkerHistory({ session, model });
  const olderUsage = { inputTokens: 7, outputTokens: 5 };
  history.sync({ entries: [user, assistant], session: { status: 'completed' }, usage: olderUsage });

  const laterInput = { id: 'user:later-input', type: 'user', text: 'Follow up.', at: '2026-12-01T11:00:00.000Z' };
  const laterTool = { ...tool, id: 'tool:call-b:claude-a', at: '2026-12-01T11:00:01.000Z', state: 'completed' };
  const laterAnswer = { ...assistant, id: 'assistant:msg-b:claude-a', at: '2026-12-01T11:00:02.000Z' };
  const newerUsage = { inputTokens: 93, outputTokens: 12, cacheReadTokens: 17, cacheWriteTokens: 8, complete: true };
  const turnMetrics = [{ inputIds: ['later-input'], assistantId: laterAnswer.id, usage: newerUsage }];
  const snapshot = {
    entries: [user, assistant, laterInput, laterTool, laterAnswer], session: { status: 'completed' },
    usage: { inputTokens: 100, outputTokens: 17, cacheReadTokens: 17, cacheWriteTokens: 8 }, turnMetrics,
  };
  history.sync(snapshot);
  history.sync(snapshot);
  const events = entriesFor(session);
  const start = events.findIndex(event => event.type === 'turn/start' && event.data.turn === 2);
  assert.deepEqual(deriveTurnTokenUsage(events.slice(start)), {
    uncachedInputTokens: 68, outputTokens: 12, totalTokens: 105,
    cacheReadTokens: 17, cacheWriteTokens: 8, routes: [model],
  });
  const recorded = events.filter(event => event.type === 'assistant/message').at(-1);
  assert.equal(recorded.data.usage, undefined);
  assert.equal(recorded.data.stream.find(record => record.chunk?.type === 'usage').chunk.usage.outputTokens, 12);
  assert.deepEqual(events.filter(event => event.type === 'assistant/attempt').map(event => event.data.stream[0].chunk.usage.totalTokens), [12]);
});

test('steering separates tool steps and preserves submission times within one turn on replay', async () => {
  const original = { ...assistant, id: 'assistant:original', reasoning: 'Inspect Shanghai', text: '' };
  const firstTool = { ...tool, assistantId: original.id, state: 'completed', text: 'Shanghai' };
  const chatInputs = ['Ningbo', 'Tomorrow'].map((text, index) => ({
    id: text, state: 'accepted', text, steered: true, steeredAfter: sourceId,
    at: index === 0 ? tool.at : '2026-12-01T10:00:01.500Z', admittedAt: assistant.at,
  }));
  const updates = await readWorkerEntries([{ origin: 'direct', prompt: 'Ningbo', chatInputs }], {});
  assert.deepEqual(updates.map(row => row.at), [assistant.at, assistant.at]);
  const nextTool = { ...tool, id: 'tool:second', state: 'completed', text: 'Ningbo' };
  const next = { ...user, id: 'user:last', text: 'Summarize', steeredAfter: sourceId, at: assistant.at };
  const entries = [user, original, firstTool, ...updates, nextTool, next];
  const finishedAt = '2026-12-01T10:00:30.000Z';
  const completed = { entries: [...entries, assistant], session: { status: 'completed' },
    turnMetrics: [{ inputIds: [sourceId, 'Ningbo', 'Tomorrow', 'last'], assistantId: assistant.id,
      requests: [{ assistantId: 'msg-a', finishedAt }], settledAt: '2026-12-01T10:00:35.000Z' }] };
  for (const live of [true, false]) {
    const session = createTestSession('steering-' + live);
    const history = createNativeWorkerHistory({ session, model, projectQueue: true });
    if (live) {
      history.sync({ entries: [user, original, firstTool, ...updates.map(row => ({ ...row, steered: true, state: 'queued' }))],
        session: { status: 'running' }, turnMetrics: [] });
      history.sync({ entries, session: { status: 'running' }, turnMetrics: [] });
      assert.equal(entriesFor(session).filter(event => event.type === 'user/message').length, 4);
      assert.ok(!entriesFor(session).some(event => event.type === 'turn/end'));
    }
    history.sync(completed);
    const events = entriesFor(session).filter(event => event.type !== 'agent/inbox/spliced');
    assert.deepEqual(events.map(event => event.type === 'user/message' ? event.data.id : event.type), [
      'turn/start', 'step/start', user.id, 'tool/call', 'tool/result', 'assistant/message', 'step/end',
      'step/start', 'user:Ningbo', 'user:Tomorrow', 'tool/call', 'tool/result', 'step/end',
      'step/start', 'user:last', 'assistant/message', 'step/end', 'turn/end',
    ]);
    assert.deepEqual(events.filter(event => event.type === 'user/message').map(event => event.data.source.workPaiTime),
      [user, ...chatInputs, next].map(row => Date.parse(row.at)));
    assert.equal(events.at(-1).data.workPaiReplyTime, Date.parse(finishedAt));
    assert.deepEqual(events.at(-1).data.workPaiTiming, {
      startedAt: Date.parse(user.at), finishedAt: Date.parse('2026-12-01T10:00:35.000Z'),
    });
    assert.equal(history.turnForMessage(user.id).reply.messageId, assistant.id);
  }
});

test('uses SDK ownership for merged inputs and correlates request usage for visible intermediate text', () => {
  const session = createTestSession('native-projection');
  const history = createNativeWorkerHistory({ session, model });
  const followup = { id: 'user:folded', type: 'user', text: 'Also check the license.', state: 'accepted', at: tool.at };
  const preTool = { ...assistant, text: 'I will inspect it.' };
  const finalReply = { ...assistant, id: 'assistant:msg-final:claude-a', at: '2026-12-01T10:00:03.000Z' };
  const later = { id: 'user:separate', type: 'user', text: 'Start a separate turn.', state: 'accepted', at: '2026-12-01T10:00:02.500Z' };
  const laterReply = { ...assistant, id: 'assistant:msg-later:claude-a', at: '2026-12-01T10:00:04.000Z' };
  const complete = (inputTokens, outputTokens) => ({ inputTokens, outputTokens, complete: true });
  const snapshot = {
    entries: [user, followup, { ...tool, state: 'completed' }, preTool, later, finalReply, laterReply],
    session: { status: 'completed' }, usage: complete(44, 13),
    turnMetrics: [
      { inputIds: [sourceId, 'folded'], assistantId: finalReply.id, usage: complete(36, 10),
        requests: [{ assistantId: 'msg-a', usage: complete(15, 3) }] },
      { inputIds: ['separate'], assistantId: laterReply.id, usage: complete(8, 3) },
    ],
  };
  history.sync(snapshot);
  const events = entriesFor(session);
  const end = events.findIndex(event => event.type === 'turn/end' && event.data.turn === 1);
  assert.equal(deriveTurnTokenUsage(events.slice(0, end + 1)).totalTokens, 46);
  assert.equal(deriveTurnTokenUsage(events.slice(end + 1)).totalTokens, 11);
  assert.deepEqual(events.filter(event => event.type === 'assistant/message').map(event => {
    const sample = event.data.stream.find(record => record.chunk?.type === 'usage').chunk.usage;
    return [event.data.message.id, event.data.turn, sample.totalTokens];
  }), [[preTool.id, 1, 18], [finalReply.id, 1, 28], [laterReply.id, 2, 11]]);
  assert.deepEqual(events.filter(event => event.type === 'user/message').map(event => event.data.id), [user.id, followup.id, later.id]);
});

test('preserves verified intermediate request usage before the complete SDK turn arrives', () => {
  const session = createTestSession('native-projection');
  const history = createNativeWorkerHistory({ session, model });
  const preTool = { ...assistant, text: 'I will inspect it.' };
  const finalReply = { ...assistant, id: 'assistant:msg-final:claude-a', at: '2026-12-01T10:00:03.000Z' };
  const complete = (inputTokens, outputTokens) => ({ inputTokens, outputTokens, complete: true });
  const firstUsage = complete(11, 3);
  const turnUsage = complete(24, 8);
  history.sync({
    entries: [user, preTool, { ...tool, state: 'completed' }, { ...finalReply, partial: true }],
    task: { status: 'running', createdAt: user.at }, turnMetrics: [],
    activeRequests: [{ assistantId: preTool.id, usage: firstUsage }],
  });
  const first = entriesFor(session).find(event => event.type === 'assistant/message');
  assert.equal(first.data.stream.find(record => record.chunk?.type === 'usage').chunk.usage.totalTokens, 14);

  history.sync({
    entries: [user, preTool, { ...tool, state: 'completed' }, finalReply],
    task: { status: 'completed', createdAt: user.at }, usage: turnUsage,
    turnMetrics: [{ inputIds: [sourceId], assistantId: finalReply.id, usage: turnUsage }],
  });
  const events = entriesFor(session);
  assert.equal(deriveTurnTokenUsage(events).totalTokens, 32);
  assert.equal(events.filter(event => event.type === 'assistant/attempt').length, 0);
});

test('replays consecutive delegated assignments and their usage on the first cold projection', () => {
  const session = createTestSession('native-projection');
  const history = createNativeWorkerHistory({ session, model });
  const image = { attachmentId: 'a'.repeat(64), name: 'sample.png', mediaType: 'image/png', bytes: 123, width: 10, height: 10 };
  const file = { attachmentId: 'b'.repeat(64), name: 'notes.txt', bytes: 42 };
  const secondAssignment = { ...user, id: 'user:second', taskId: 'task-b', at: '2026-12-01T10:01:00.000Z',
    imageAttachments: [image], fileAttachments: [file] };
  const secondReply = { ...assistant, id: 'assistant:msg-b:claude-a', at: '2026-12-01T10:01:01.000Z' };
  const laterInput = { ...user, id: 'user:later', taskId: undefined, at: '2026-12-01T10:02:00.000Z' };
  const laterReply = { ...assistant, id: 'assistant:msg-c:claude-a', at: '2026-12-01T10:02:01.000Z' };
  const firstUsage = { inputTokens: 25, outputTokens: 9, complete: true };
  const secondUsage = { inputTokens: 14, outputTokens: 3, complete: true };
  history.sync({
    entries: [user, { ...tool, state: 'completed' }, assistant, secondAssignment, secondReply, laterInput, laterReply],
    task: { status: 'completed', createdAt: laterInput.at }, usage: { inputTokens: 39, outputTokens: 12 },
    turnMetrics: [
      { inputIds: [sourceId], assistantId: assistant.id, usage: firstUsage },
      { inputIds: ['second'], assistantId: secondReply.id, usage: secondUsage },
    ],
  });
  const events = entriesFor(session);
  const userContents = events.filter(event => event.type === 'user/message').map(event => event.data.content);
  const text = { type: 'text', text: user.text };
  assert.deepEqual(userContents, [[text], [text, { type: 'image', attachment: image }, { type: 'file', attachment: file }], [text]]);
  const firstEnd = events.findIndex(event => event.type === 'turn/end' && event.data.turn === 1);
  const secondEnd = events.findIndex(event => event.type === 'turn/end' && event.data.turn === 2);
  assert.equal(deriveTurnTokenUsage(events.slice(0, firstEnd + 1)).totalTokens, 34);
  assert.equal(deriveTurnTokenUsage(events.slice(firstEnd + 1, secondEnd + 1)).totalTokens, 17);
  assert.equal(history.turnForTask('task-a').turn, 1);
  assert.equal(history.turnForTask('task-b').turn, 2);
  for (const [id, reply] of [['task-a', assistant], ['task-b', secondReply]]) {
    const event = events.find(item => item.type === 'assistant/message' && item.data.message.id === reply.id);
    assert.deepEqual(history.turnForTask(id).reply, { step: event.data.step, seq: event.seq, messageId: reply.id });
  }
});

test('keeps three independently queued SDK turns ordered by their verified replies', () => {
  const session = createTestSession('native-projection');
  const history = createNativeWorkerHistory({ session, model });
  const second = { ...user, id: 'user:second', at: '2026-12-01T10:00:00.500Z' };
  const third = { ...user, id: 'user:third', at: '2026-12-01T10:00:01.000Z' };
  const secondReply = { ...assistant, id: 'assistant:msg-b:claude-a', at: '2026-12-01T10:00:03.000Z' };
  const thirdReply = { ...assistant, id: 'assistant:msg-c:claude-a', at: '2026-12-01T10:00:04.000Z' };
  const usage = { inputTokens: 10, outputTokens: 4, complete: true };
  history.sync({
    entries: [user, second, third, assistant, secondReply, thirdReply],
    task: { status: 'completed', createdAt: third.at },
    turnMetrics: [
      { inputIds: [sourceId], assistantId: assistant.id, usage },
      { inputIds: ['second'], assistantId: secondReply.id, usage },
      { inputIds: ['third'], assistantId: thirdReply.id, usage },
    ],
  });
  assert.deepEqual(entriesFor(session).flatMap(event => {
    if (event.type === 'user/message') return [event.data.id];
    if (event.type === 'assistant/message') return [event.data.message.id];
    return [];
  }), [user.id, assistant.id, second.id, secondReply.id, third.id, thirdReply.id]);
  // Each queued turn starts after its predecessor. These older records only have reply times.
  assert.deepEqual(entriesFor(session).filter(event => event.type === 'turn/end').map(event => event.data.workPaiTiming), [
    { startedAt: Date.parse(user.at), finishedAt: Date.parse(assistant.at) },
    { startedAt: Date.parse(assistant.at), finishedAt: Date.parse(secondReply.at) },
    { startedAt: Date.parse(secondReply.at), finishedAt: Date.parse(thirdReply.at) },
  ]);
});

test('projects one DSH process row per Claude agent and settles the original row with its result', () => {
  const session = createTestSession('native-subagents');
  const history = createNativeWorkerHistory({ session });
  const child = { id: 'subagent:run:a', type: 'subagent', agentId: 'a', sessionId: 'claude-a',
    toolUseId: 'delegate-a', inputIds: [sourceId], state: 'running', label: 'Inspect source', at: tool.at };
  const nested = { ...child, id: 'subagent:run:b', agentId: 'b', parentId: child.agentId,
    toolUseId: 'delegate-b', label: 'Read the manifest', phase: 'reasoning', phaseSince: tool.at, lastActivityAt: tool.at,
    activeTool: 'mcp__wehive_workspace__office_render' };
  const wrapper = { ...tool, id: 'tool:delegate-a:claude-a', tool: 'Agent', toolUseId: child.toolUseId, sessionId: child.sessionId };
  const childTool = { ...tool, agentId: child.agentId, sessionId: child.sessionId };
  const sync = (entries, status = 'running') => history.sync({ entries, session: { status } });
  sync([user, wrapper]);
  assert.equal(entriesFor(session).some(event => event.type === 'tool/call'), false);
  sync([user, wrapper, child, nested, childTool]);
  sync([user, wrapper, child, nested, childTool]);
  const updated = { ...child, state: 'completed', durationMs: 1500,
    lastTool: 'mcp__we_hive__current_time', summary: 'Manifest checked.' };
  sync([user, wrapper, updated, nested, childTool]);
  const state = () => entriesFor(session).reduce(workerSubagentProjection.apply, workerSubagentProjection.init());
  assert.deepEqual(Object.keys(state()), [child.id, nested.id]);
  assert.equal(state()[nested.id].parentLabel, child.label);
  assert.equal(state()[nested.id].phase, 'reasoning');
  assert.equal(state()[nested.id].lastActivityAt, tool.at);
  assert.equal(state()[child.id].lastTool, 'mcp__workpai__current_time');
  assert.equal(state()[nested.id].activeTool, 'mcp__workpai_workspace__office_render');
  assert.equal(entriesFor(session).filter(event => event.type === workerSubagentEvent).length, 3);

  sync([user, wrapper, updated, nested, childTool], 'cancelled');
  sync([user, wrapper, updated, nested, childTool], 'cancelled');
  const events = entriesFor(session);
  assert.deepEqual(events.filter(event => event.type === 'tool/call').map(event => [event.data.name, event.data.callId]), [
    ['subagent_workpai', child.id], ['subagent_workpai', nested.id],
  ]);
  const results = events.filter(event => event.type === 'tool/result');
  assert.deepEqual(results.map(event => [event.data.meta.state, event.data.message.isError]), [
    ['completed', false], ['interrupted', true],
  ]);
  assert.equal(results[0].data.meta.summary, updated.summary);
  assert.equal(results[0].data.meta.durationMs, 1500);
  assert.deepEqual(state(), {});
});

test('trajectory replay preserves partial clock samples and rejects malformed stored timings', () => {
  const session = createTestSession('native-clock');
  recordTrajectoryTiming(session, { seq: 0 }, 'missing start', tool.at);
  recordTrajectoryTiming(session, { seq: 1 }, user.at);
  recordTrajectoryTiming(session, { seq: 2 }, tool.at, user.at, tool.at);
  recordTrajectoryTiming(session, { seq: 3 }, user.at, tool.at, assistant.at);
  recordTrajectoryTiming(session, { seq: 4 }, user.at, tool.at, user.at);
  const events = JSON.parse(JSON.stringify(entriesFor(session)));
  assert.equal(events.length, 4);
  assert.ok(events.every(event => event.type === 'plugin:workpai-worker/trajectory-timing' && event.ignorable));
  const projection = workerTrajectoryTimingProjection;
  const state = events.reduce(projection.apply, projection.init());
  const startedAt = Date.parse(user.at);
  const finishedAt = Date.parse(tool.at);
  assert.deepEqual(state, {
    1: { startedAt }, 2: { startedAt: finishedAt }, 3: { startedAt, finishedAt },
    4: { startedAt, finishedAt, firstOutputAt: startedAt },
  });
  assert.equal(projection.apply(state, { type: 'plugin:other/ignored' }), state);
  assert.deepEqual(projection.stateSchema.parse(state), state);
  for (const data of [{ seq: -1, sample: { startedAt } }, { seq: 5, sample: { startedAt: user.at } }]) {
    assert.throws(() => projection.apply(state, { ...events[0], data }), { name: 'ZodError' });
  }
});

test('projects tool-only model replies and preserves independently running agents’ nested calls', () => {
  const session = createTestSession('native-trajectory');
  const history = createNativeWorkerHistory({ session, model });
  const requestId = 'assistant:msg-tools:claude-a';
  const wrapper = { ...tool, id: 'tool:delegate-a:claude-a', tool: 'Agent', toolUseId: 'delegate-a',
    sessionId: 'claude-a', assistantId: requestId };
  const child = { id: 'subagent:run:a', type: 'subagent', agentId: 'a', sessionId: 'claude-a', toolUseId: 'delegate-a',
    inputIds: [sourceId], state: 'completed', label: 'Inspect source', at: tool.at, summary: 'Source checked.' };
  const childRead = { ...tool, id: 'tool:read-child:claude-a', agentId: 'a', sessionId: 'claude-a',
    state: 'completed', text: 'README content', finishedAt: '2026-12-01T10:00:01.500Z' };
  const requests = [{ assistantId: 'msg-tools', startedAt: user.at, firstOutputAt: '2026-12-01T10:00:00.700Z', finishedAt: tool.at }];
  const snapshot = { entries: [user, wrapper, child, childRead, assistant], session: { status: 'completed' },
    turnMetrics: [{ inputIds: [sourceId], assistantId: assistant.id, requests }] };
  history.sync(snapshot);
  history.sync(snapshot);
  const events = entriesFor(session);
  const response = events.find(event => event.type === 'assistant/message' && event.data.message.id === requestId);
  assert.deepEqual(response?.data.message.content, [
    { type: 'tool-call', id: child.id, name: 'subagent_workpai', arguments: '{"description":"Inspect source"}' },
  ]);
  const timing = events.reduce((state, event) => workerTrajectoryTimingProjection.apply(state, event), {});
  assert.deepEqual(timing, { [response.seq]: {
    startedAt: Date.parse(user.at), firstOutputAt: Date.parse(requests[0].firstOutputAt), finishedAt: Date.parse(tool.at),
  } });
  const paired = events.filter(event => ['tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(event.type));
  assert.deepEqual(paired.map(event => [event.type, event.data.parentCallId, event.data.subCallId]), [
    ['tool/ptc-dispatch-start', child.id, childRead.id],
    ['tool/ptc-dispatch', child.id, childRead.id],
  ]);
  assert.deepEqual(paired[1].data.content, [{ type: 'text', text: 'README content' }]);
  assert.deepEqual(paired[1].data.meta.workPaiTiming, {
    startedAt: Date.parse(childRead.at), finishedAt: Date.parse(childRead.finishedAt),
  });
  assert.equal(events.find(event => event.type === 'tool/result' && event.data.message.source.callId === child.id)
    .data.message.content[0].text, 'Source checked.');
  assert.equal(history.turnForTask(user.taskId).reply.messageId, assistant.id);
});

test('attaches progress to SDK-owned turns when a follow-up enqueue time precedes the earlier work', () => {
  const session = createTestSession('native-progress-ownership');
  const history = createNativeWorkerHistory({ session });
  const nextInput = { ...user, id: 'user:next', taskId: undefined, text: 'New task.', at: user.at };
  const nextAnswer = { ...assistant, id: 'assistant:msg-next:claude-a', at: '2026-12-01T10:00:03.000Z' };
  const items = [{ id: '1', content: 'Read the source', status: 'completed' }, { id: '2', content: 'Read the source', status: 'pending' }];
  const firstPlan = { id: 'plan-a', type: 'checklist', inputIds: [sourceId], sessionId: 'claude-a', at: tool.at, items };
  const nextPlan = { ...firstPlan, id: 'plan-b', inputIds: ['next'], items: [] };
  const child = { id: 'subagent:a', type: 'subagent', agentId: 'a', sessionId: 'claude-a', inputIds: [sourceId],
    state: 'completed', at: assistant.at, label: 'Review first task' };
  history.sync({
    entries: [user, nextInput, nextPlan, firstPlan, assistant, child, nextAnswer], session: { status: 'completed' }, checklist: [],
    turnMetrics: [{ inputIds: [sourceId], assistantId: assistant.id }, { inputIds: ['next'], assistantId: nextAnswer.id }],
  });
  const events = entriesFor(session);
  const calls = events.filter(event => event.type === 'tool/call');
  assert.deepEqual(calls.map(event => [event.data.callId, event.data.turn]), [[firstPlan.id, 1], [child.id, 1], [nextPlan.id, 2]]);
  assert.deepEqual(JSON.parse(calls[0].data.arguments).todos, [
    { content: 'Read the source（1）', status: 'completed' }, { content: 'Read the source（2）', status: 'pending' },
  ]);
  const projected = events.reduce(workerTodoProjection.apply, workerTodoProjection.init());
  assert.deepEqual(projected ?? [], []);
});

test('updates the stock todo dock live and replays the final checklist once on a fresh session', () => {
  const session = createTestSession('native-task-list');
  const history = createNativeWorkerHistory({ session });
  const item = { id: '1', content: 'Read the source', status: 'in_progress' };
  const list = { id: 'plan-a', type: 'checklist', inputIds: [sourceId], sessionId: 'claude-a', at: tool.at, items: [item] };
  const current = target => entriesFor(target).reduce(workerTodoProjection.apply, workerTodoProjection.init());
  const snapshot = { entries: [user, list], checklist: list.items, session: { status: 'running' } };
  history.sync(snapshot);
  history.sync(snapshot);
  assert.deepEqual(current(session), [{ content: item.content, status: item.status }]);
  assert.equal(entriesFor(session).filter(event => event.type === 'todo/write').length, 1);
  history.sync({ ...snapshot, entries: [user, { ...list, items: [] }], checklist: [] });
  assert.deepEqual(current(session), []);
  const completed = { ...list, items: [{ ...item, status: 'completed' }], finishedAt: assistant.at };
  const final = { ...snapshot, entries: [user, completed, assistant], checklist: completed.items, session: { status: 'completed' } };
  history.sync(final);
  history.sync(final);
  const reopened = createTestSession('native-task-list-reopened');
  createNativeWorkerHistory({ session: reopened }).sync(final);
  for (const target of [session, reopened]) {
    const calls = entriesFor(target).filter(event => event.type === 'tool/call');
    assert.deepEqual(calls.map(event => [event.data.name, event.data.callId]), [['todo_write', list.id]]);
    assert.deepEqual(current(target), [{ content: item.content, status: 'completed' }]);
  }
});
