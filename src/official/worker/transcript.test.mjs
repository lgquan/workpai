import assert from 'node:assert/strict';
import { appendFile, link, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { clockToolName } from './clock.mjs';
import { readClaudeTranscript, recordedToolPreview } from './transcript.mjs';

import { createTestSession } from '../test/session-fixture.mjs';
import { createNativeWorkerHistory } from './native-history.mjs';
import { readWorkerEntries } from './worker-history.mjs';

const sessionId = 'c5694345-9749-48d3-9007-35425db6e185';
const otherSessionId = 'b38e8e75-2ec2-403b-b930-736d675619a7';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-worker-transcript-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const configDir = join(root, 'config');
  const workspace = join(root, 'work-tree');
  await mkdir(workspace);
  const cwd = await realpath(workspace);
  const project = join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  const file = join(project, `${sessionId}.jsonl`);
  await mkdir(project, { recursive: true });
  const at = index => new Date(Date.UTC(2026, 11, 1, 13, 30, index)).toISOString();
  const entry = (index, type, content, extra = {}) => ({
    type, timestamp: at(index), uuid: `row-${index}`, cwd, sessionId,
    message: { role: type, content, ...extra.message }, ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'message')),
  });
  const read = options => readClaudeTranscript({ configDir, workspace, sessionId, ...options });
  const write = (...rows) => writeFile(file, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
  return { root, configDir, cwd, file, at, entry, read, write };
}

test('auto compaction survives a cached append and reopening without leaking summary reasoning into chat', async t => {
  const { entry, at, configDir, cwd, write, file } = await fixture(t);
  const task = { id: 'row-1', origin: 'direct', sessionId, prompt: 'question', createdAt: at(1),
    chatInputs: [{ id: 'row-1', text: 'question', state: 'queued', at: at(1) }],
    gatewayReasoning: [{ sessionId, rows: [
      { id: 'assistant:before', at: at(2), reasoning: 'normal' },
      { id: 'assistant:summary', at: at(4), reasoning: 'internal' },
      { id: 'assistant:known', at: at(4), reasoning: 'real request' },
    ] }], turnMetrics: [{ inputIds: ['row-1'], requests: [{ assistantId: 'known', finishedAt: at(4) }] }] };
  const cache = new Map();
  const runtime = { sessionId, entries: new Map(), compactingSince: at(3) };
  const history = (options = {}) => readWorkerEntries([task], { configDir, workspace: cwd, readTranscript: readClaudeTranscript, ...options });
  const boundary = { subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', durationMs: 2000 } };
  await write(entry(1, 'user', 'question'), entry(2, 'system', '', { ...boundary, isSidechain: true }),
    entry(2, 'system', '', { ...boundary, cwd: dirname(file) }),
    entry(2, 'system', '', { ...boundary, sessionId: otherSessionId }),
    entry(2, 'system', '', { ...boundary, parentToolUseId: 'child' }), '');
  const project = () => history({ runtime, transcriptCache: cache });
  const compacts = rows => rows.filter(row => row.type === 'compaction').map(row => [row.at, row.finishedAt]);
  assert.deepEqual(compacts(await project()), [[at(3), undefined]]);
  const saved = entry(5, 'system', '', boundary);
  await appendFile(file, [saved, saved, entry(6, 'user', 'internal summary', { isCompactSummary: true }),
    entry(7, 'assistant', 'answer')].map(row => JSON.stringify(row) + '\n').join(''));
  assert.deepEqual(compacts(await project()), [[at(3), at(5)]]);
  runtime.compactingSince = undefined;
  runtime.autoCompactions = [{ id: saved.uuid, at: at(3), finishedAt: at(5) }];
  const reopened = await history();
  assert.deepEqual(await project(), reopened);
  assert.deepEqual(compacts(reopened), [[at(3), at(5)]]);
  assert.deepEqual(reopened.filter(row => row.reasoning).map(row => row.reasoning), ['normal', 'real request']);
  for (const view of ['memory', 'source', 'branch']) {
    assert.deepEqual((await history({ view, runtime })).map(row => row.text), ['question', 'answer']);
  }
});

test('original reply reading keeps whitespace and omits private and unrelated blocks', async t => {
  const { entry, read, write } = await fixture(t);
  const text = '  title\r\n' + 'x'.repeat(31_000) + '  \r\n';
  await write(entry(1, 'assistant', [{ type: 'thinking', thinking: 'private' }, { type: 'text', text },
    { type: 'tool_use', name: 'Read', input: { file_path: 'x.txt' } }]),
    entry(2, 'assistant', 'other', { sessionId: otherSessionId }),
    entry(3, 'assistant', 'child', { isSidechain: true }),
    entry(4, 'assistant', 'summary', { isCompactSummary: true }));
  const original = await read({ forSource: true });
  assert.equal(original.length, 1);
  assert.equal(original[0].text, text);
  assert.equal(original[0].reasoning, undefined);
  const preview = (await read())[0].text;
  assert.ok(preview.length <= 30_000);
  assert.ok(preview.startsWith('title\n'));
});

test('controlled window history keeps tool outcomes without raw UIA state or SDK error text', async t => {
  const { entry, read, write } = await fixture(t);
  const name = 'mcp__workpai_playwright__operate_window';
  const input = { title: 'Fixture', action: 'setValue', target: 'query', value: 'private input' };
  const content = [{ type: 'text', text: JSON.stringify({ preview: 'spoofed preview', reason: 'unsafe error',
    controls: [{ name: 'query', value: input.value }] }) }];
  assert.equal(recordedToolPreview(name, content), undefined);
  await write(
    entry(0, 'assistant', [{ type: 'tool_use', id: 'toolu_set', name, input }]),
    entry(1, 'user', [{ type: 'tool_result', tool_use_id: 'toolu_set', content }]),
    entry(2, 'assistant', [{ type: 'tool_use', id: 'toolu_bad', name, input }]),
    entry(3, 'user', [{ type: 'tool_result', tool_use_id: 'toolu_bad', content: 'unsafe error', is_error: true }]));
  const rows = await read();
  assert.deepEqual(rows.map(row => [row.tool, row.state]), [[name, 'completed'], [name, 'failed']]);
  assert.doesNotMatch(JSON.stringify(rows), /private input|spoofed preview|unsafe error/u);
  assert.ok(rows.every(row => !Object.hasOwn(row, 'text')));
});

test('reads chat and memory records across the former 32 MiB display limit', async t => {
  const { file, entry, read, write } = await fixture(t);
  const early = entry(1, 'user', '最早的工作区决定');
  const latest = entry(2, 'assistant', '最终结果', { message: { id: 'final' } });
  await write(early);
  await using handle = await open(file, 'r+');
  const { size } = await handle.stat();
  await handle.write('\n', size);
  await handle.write('\n' + JSON.stringify(latest) + '\n', 33 * 1024 * 1024);
  const chatRows = await read();
  assert.deepEqual(chatRows.map(row => row.id), ['user:row-1', 'assistant:final']);
  const rows = await read({ messagesOnly: true, forMemory: true });
  assert.deepEqual(rows.map(row => row.id), ['user:row-1', 'assistant:final']);
  await assert.rejects(read({ messagesOnly: true }), { status: 409 });
});

test('recovery confirms a large image input by UUID in a long transcript without projecting other rows', async t => {
  const { file, entry, read } = await fixture(t);
  const input = entry(1, 'user', [
    { type: 'text', text: '请看这张图。' },
    { type: 'image', source: { data: 'a'.repeat(3 * 1024 * 1024) } },
  ]);
  const error = entry(2, 'assistant', input.uuid, { isApiErrorMessage: true });
  await using handle = await open(file, 'w+');
  await handle.write('\n' + JSON.stringify(input) + '\n' + JSON.stringify(error), 33 * 1024 * 1024);
  assert.deepEqual(await read({ recoveryInputId: input.uuid }), [{ type: 'user', id: 'user:' + input.uuid }]);
});

test('recovery rejects uncertain receipts and ignores quoted, nested and foreign user IDs', async t => {
  const { entry, read, write } = await fixture(t);
  const options = { recoveryInputId: 'row-1' };
  await write(entry(1, 'user', 'foreign', { sessionId: otherSessionId }),
    entry(1, 'user', 'nested', { isSidechain: true }),
    entry(3, 'assistant', 'row-1'), entry(4, 'user', 'row-1'));
  assert.deepEqual(await read(options), []);
  await write('{"uuid":"row-1","type":"user"');
  await assert.rejects(read(options), { status: 409 });
});

test('normal conversation replay keeps transcript rows beyond the previous display window', async t => {
  const { entry, read, write } = await fixture(t);
  const rows = Array.from({ length: 240 }, (_, index) => entry(index, 'user', `历史消息 ${index}`));
  await write(...rows);

  const history = await read();

  assert.equal(history.length, rows.length);
  assert.equal(history[0].text, '历史消息 0');
  assert.equal(history.at(-1).text, '历史消息 239');
});

test('chat and memory replay retain the slash request without the injected skill body', async t => {
  const { entry, read, write } = await fixture(t);
  const prompt = '/office 查看附件';
  await write(entry(0, 'user', [
    { type: 'text', text: prompt },
    { type: 'text', text: '<skill_content name="office">\nOffice task routing\n</skill_content>' },
  ]), entry(1, 'assistant', '已查看。'));
  assert.deepEqual((await read()).map(row => row.text), [prompt, '已查看。']);
  assert.deepEqual((await read({ forMemory: true, messagesOnly: true })).map(row => row.text), [prompt, '已查看。']);
});

test('cancels memory history after opening the transcript and can read it again', async t => {
  const { file, entry, read, write } = await fixture(t);
  await write(entry(1, 'user', '项目原话'));
  const controller = new AbortController();
  const reason = new DOMException('关闭记忆整理', 'AbortError');
  const prototype = await (async () => {
    await using handle = await open(file, 'r');
    return Object.getPrototypeOf(handle);
  })();
  const createReadStream = prototype.createReadStream;
  const mock = t.mock.method(prototype, 'createReadStream', function (options) {
    const stream = createReadStream.call(this, options);
    queueMicrotask(() => controller.abort(reason));
    return stream;
  });
  await assert.rejects(read({ forMemory: true, signal: controller.signal }), error => error === reason);
  assert.equal(mock.mock.callCount(), 1);
  mock.mock.restore();
  assert.equal((await read({ forMemory: true }))[0].text, '项目原话');
});

test('reuses completed transcript rows across appends and resets after a rewrite', async t => {
  const { file, entry, at, read } = await fixture(t);
  const options = { cache: new Map() };
  const initial = entry(0, 'user', 'First');
  const assistant = entry(1, 'assistant', 'A', { message: { id: 'reply' }, apiBlockIndex: 0 });
  const more = entry(2, 'assistant', '第二段', { message: { id: 'reply' }, apiBlockIndex: 1 });
  const compact = entry(3, 'system', '', { subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', postTokens: 23 } });
  const bytes = Buffer.from(JSON.stringify(more));
  const split = bytes.indexOf(Buffer.from('第')) + 1;
  await writeFile(file, Buffer.concat([Buffer.from([initial, assistant].map(row => JSON.stringify(row)).join('\n') + '\n'),
    bytes.subarray(0, split)]));
  const first = await read(options);
  assert.deepEqual(first.map(row => row.text), ['First', 'A']);
  await appendFile(file, Buffer.concat([bytes.subarray(split), Buffer.from(`\n${JSON.stringify(compact)}\n`)]));
  const second = await read(options);
  assert.equal(second[0], first[0]);
  assert.deepEqual(second.map(row => row.text), ['First', 'A\n\n第二段']);
  const samples = [];
  await read({ ...options, onManualCompact: sample => samples.push(sample) });
  assert.deepEqual(samples, [{ at: at(3), usedTokens: 23 }]);
  await writeFile(file, JSON.stringify(entry(4, 'user', 'Replacement')) + '\n');
  assert.deepEqual((await read(options)).map(row => row.text), ['Replacement']);
});

test('live tools wait for activity and SDK results even when the transcript shows the calls first', async t => {
  const { file, configDir, cwd, at, entry, write } = await fixture(t);
  const session = createTestSession('live-tool-results');
  const history = createNativeWorkerHistory({ session, projectQueue: true });
  const options = { readTranscript: readClaudeTranscript, configDir, workspace: cwd, transcriptCache: new Map() };
  const task = { sessionId, prompt: 'Check the page', attemptCreatedAt: at(0), status: 'running' };
  const sync = async activity => {
    const entries = await readWorkerEntries([{ ...task, activity }], options);
    history.sync({ entries, task });
  };
  const results = () => session.snapshotEvents().filter(event => event.type === 'tool/result').map(event => event.data);
  await write(entry(0, 'user', task.prompt), entry(1, 'assistant', [
    { type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'echo ok' } },
    { type: 'tool_use', id: 'write', name: 'Write', input: { file_path: 'note.txt' } },
  ]), '');
  await sync([]);
  assert.equal(session.snapshotEvents().filter(event => event.type === 'tool/call').length, 2);
  assert.equal(results().length, 0);
  const shell = { id: 'shell', tool: 'Bash', state: 'running', startedAt: at(2), updatedAt: at(2) };
  await sync([shell]);
  assert.equal(results().length, 0);
  await appendFile(file, JSON.stringify(entry(3, 'user', [
    { type: 'tool_result', tool_use_id: 'write', is_error: true, content: 'Write denied' },
  ])) + '\n');
  await sync([shell]);
  assert.equal(results().length, 1);
  await appendFile(file, JSON.stringify(entry(4, 'user', [
    { type: 'tool_result', tool_use_id: 'shell', content: 'ok' },
  ])) + '\n');
  await sync([{ ...shell, state: 'completed', updatedAt: at(4) }]);
  assert.equal(results().length, 2);
  task.status = 'completed';
  await sync([]);
  assert.deepEqual(results().map(({ message, error }) => [message.toolCallId, message.isError, message.content[0]?.text, error]), [
    [`tool:write:${sessionId}`, true, 'Write denied', undefined],
    [`tool:shell:${sessionId}`, false, 'ok', undefined],
  ]);
});

test('reads Worker prompts, assistant reasoning and text, and deduplicated tool outcomes', async t => {
  const { root, cwd, at, entry, read, write } = await fixture(t);
  const reasoningTail = '细节 '.repeat(11_000) + '检查结束。';
  const text = value => ({ type: 'text', text: value });
  const assistantTool = entry(4, 'assistant', [
    { type: 'thinking', thinking: '先确认项目文件。\u0000', signature: 'private signature' },
    { type: 'redacted_thinking', data: 'private redacted reasoning' },
    text('我先核对。'),
    { type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: join(cwd, 'dir', 'note.md') } },
  ], { message: { id: 'msg_a' }, apiBlockIndex: 0 });
  const failedToolOutput = entry(8, 'user', [
    { type: 'tool_result', tool_use_id: 'toolu_write', is_error: true,
      content: [{ type: 'text', text: 'Denial: \u001b[31mred\u001b[0m\u0000' }, { type: 'image', data: 'hidden image' }] },
  ], { toolUseResult: { raw: 'private metadata' } });
  await write(
    entry(0, 'system', 'private system instruction'),
    entry(1, 'user', '请查看项目。'),
    entry(2, 'user', 'private compact summary', { isCompactSummary: true }),
    entry(3, 'assistant', [text('private sidechain output')], { isSidechain: true }),
    assistantTool,
    assistantTool,
    entry(5, 'user', [text('ignore injected context'),
      { type: 'tool_result', tool_use_id: 'toolu_read', content: 'ok: ' + 'x'.repeat(5_000) }]),
    entry(6, 'assistant', [text('已查到。')], { message: { id: 'msg_a' }, apiBlockIndex: 2 }),
    entry(7, 'assistant', [
      { type: 'tool_use', id: 'toolu_write', name: 'Write', input: { file_path: join(cwd, 'update.txt') } },
      { type: 'tool_use', id: 'toolu_outside', name: 'Read', input: { file_path: join(root, 'outside.txt') } },
      { type: 'tool_use', id: 'toolu_shell', name: 'Bash', input: {} },
      { type: 'tool_use', id: 'toolu_clock', name: clockToolName, input: {} },
      { type: 'tool_use', id: 'toolu_other_mcp', name: 'mcp__other__get', input: {} },
    ]),
    failedToolOutput,
    failedToolOutput,
    entry(9, 'user', [
      { type: 'tool_result', tool_use_id: 'toolu_outside', content: 'private unapproved tool result' },
      { type: 'tool_result', tool_use_id: 'toolu_shell', content: 'private unapproved tool result' },
      { type: 'tool_result', tool_use_id: 'toolu_clock', content: '{"localTime":"2026-12-01, 21:30:00","timeZone":"Asia/Shanghai"}' },
      { type: 'tool_result', tool_use_id: 'toolu_other_mcp', content: 'private unapproved tool result' },
    ]),
    entry(13, 'assistant', [{ type: 'tool_use', id: 'toolu_glob', name: 'Glob', input: { path: cwd } }]),
    entry(10, 'user', 'private other-workspace text', { cwd: root }),
    entry(11, 'assistant', [text('private other-session text')], { sessionId: otherSessionId }),
    entry(12, 'assistant', [text('结果已记录。')]),
    entry(14, 'user', '<command-name>/compact</command-name>\n<command-message>compact</command-message>', { rowSource: 'local' }),
    entry(15, 'user', '<local-command-stdout>Compacted </local-command-stdout>', { rowSource: 'local' }),
    entry(16, 'system', '', { subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', postTokens: 2_294 } }),
    entry(17, 'system', '', { subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', postTokens: 1 } }),
    entry(18, 'assistant', [{ type: 'thinking', thinking: '检查复现步骤。' }], { message: { id: 'msg_b' }, apiBlockIndex: 0 }),
    entry(19, 'assistant', [{ type: 'thinking', thinking: '检查复现步骤。' }], { message: { id: 'msg_b' }, apiBlockIndex: 0 }),
    entry(20, 'assistant', [{ type: 'redacted_thinking', data: 'private' }]),
    entry(21, 'assistant', [{ type: 'thinking', thinking: reasoningTail }], { message: { id: 'msg_b' }, apiBlockIndex: 1 }),
    '{"type":"assistant","message":{"role":"assistant"',
  );

  const compactions = [];
  const rows = await read({ onManualCompact: sample => compactions.push(sample) });
  assert.deepEqual(compactions, [{ at: at(16), usedTokens: 2_294 }]);
  assert.deepEqual(rows, [
    { id: 'user:row-1', type: 'user', text: '请查看项目。', at: at(1) },
    { id: 'assistant:msg_a', type: 'assistant', reasoning: '先确认项目文件。', text: '我先核对。\n\n已查到。', at: at(4) },
    { id: 'tool:toolu_read', type: 'tool', tool: 'Read', at: at(4), state: 'completed', target: 'dir/note.md',
      assistantId: `assistant:msg_a:${sessionId}`, finishedAt: at(5), text: 'ok: ' + 'x'.repeat(3_995) + '…' },
    { id: 'tool:toolu_write', type: 'tool', tool: 'Write', at: at(7), state: 'failed', target: 'update.txt',
      assistantId: `assistant:row-7:${sessionId}`, finishedAt: at(8), text: 'Denial: red' },
    { id: 'tool:toolu_clock', type: 'tool', tool: clockToolName, at: at(7), state: 'completed',
      assistantId: `assistant:row-7:${sessionId}`, finishedAt: at(9),
      text: '{"localTime":"2026-12-01, 21:30:00","timeZone":"Asia/Shanghai"}' },
    { id: 'tool:toolu_glob', type: 'tool', tool: 'Glob', at: at(13), state: 'interrupted', assistantId: `assistant:row-13:${sessionId}` },
    { id: 'assistant:row-12', type: 'assistant', text: '结果已记录。', at: at(12) },
    { id: 'assistant:msg_b', type: 'assistant', reasoning: `检查复现步骤。\n\n${reasoningTail}`, at: at(18) },
  ]);
});

test('SDK interrupts do not create chat or memory turns, but identical user messages survive', async t => {
  const { entry, write, read } = await fixture(t);
  const marker = [{ type: 'text', text: '[Request interrupted by user]' }];
  const toolMarker = [{ type: 'text', text: '[Request interrupted by user for tool use]' }];
  await write(
    entry(1, 'user', 'Read the file'),
    entry(2, 'user', marker, { rowSource: 'harness' }),
    entry(3, 'user', toolMarker, { rowSource: 'harness' }),
    entry(4, 'user', marker, { promptSource: 'sdk', origin: { kind: 'human' } }),
    entry(5, 'user', toolMarker),
    entry(6, 'user', [...marker, { type: 'text', text: 'more' }], { rowSource: 'harness' }),
  );
  for (const options of [{}, { messagesOnly: true }, { forMemory: true }]) {
    assert.deepEqual((await read(options)).map(row => row.id), ['user:row-1', 'user:row-4', 'user:row-5', 'user:row-6']);
  }
});

test('replaying a withdrawn voice turn hides the SDK marker and retains actual model messages', async t => {
  const { entry, write, read } = await fixture(t);
  const placeholder = [{ type: 'text', text: 'No response requested.' }];
  await write(
    entry(1, 'user', '上海今天什么天气？'),
    entry(2, 'assistant', placeholder, { madeBy: 'other', message: { model: '<synthetic>', stop_reason: 'stop_sequence' } }),
    entry(3, 'user', '上海今天什么天气？ 还有宁波呢。 还有苏州呢。'),
    entry(4, 'assistant', placeholder, { message: { model: 'fixture-model' } }),
    entry(5, 'assistant', [{ type: 'text', text: '正在查询三个城市。' }], { message: { model: 'fixture-model' } }),
  );
  assert.deepEqual((await read()).map(row => row.id), ['user:row-1', 'user:row-3', 'assistant:row-4', 'assistant:row-5']);
});

test('shell tool details preserve the original command and output in live and reopened conversations', async t => {
  const { configDir, cwd, entry, at, write } = await fixture(t);
  const commands = [
    ['Bash', 'ego-browser skill 2>&1 | head -c 20000'],
    ['PowerShell', '  Write-Output "token=fixture"\r\nWrite-Output "' + '长'.repeat(500) + '"  '],
    ['mcp__workpai_workspace__pwsh', 'Get-ChildItem -LiteralPath ".\\项目"'],
    ['mcp__workpai_workspace__bash', 'printf "%s\\n" "hello world"'],
    ['mcp__we_hive_workspace__pwsh', 'Write-Output "archived"'],
  ];
  const prompt = 'Check the commands';
  await write(entry(0, 'user', prompt), entry(1, 'assistant', commands.map(([name, command], index) => ({
    type: 'tool_use', id: 'shell-' + index, name, input: { command, description: 'omit this field' },
  }))), entry(2, 'user', commands.map((_, index) => ({
    type: 'tool_result', tool_use_id: 'shell-' + index, content: 'output-' + index,
  }))), '');
  for (const status of ['running', 'completed']) {
    const task = { sessionId, prompt, attemptCreatedAt: at(0), status };
    const entries = await readWorkerEntries([task], { readTranscript: readClaudeTranscript, configDir, workspace: cwd });
    const session = createTestSession('shell-' + status);
    createNativeWorkerHistory({ session, projectQueue: true }).sync({ entries, task });
    const events = session.snapshotEvents();
    const calls = events.filter(event => event.type === 'tool/call');
    assert.deepEqual(calls.map(event => JSON.parse(event.data.arguments)), commands.map(([, command]) => ({ command })));
    assert.deepEqual(events.filter(event => event.type === 'tool/result').map(event => event.data.message.content[0].text),
      commands.map((_, index) => 'output-' + index));
  }
});

test('replays a skill search with its arguments and text result in native trajectory events', async t => {
  const { entry, read, write } = await fixture(t);
  const skillTool = 'mcp__workpai_skill_author__manage_skills';
  const args = { action: 'list', query: 'layout', offset: 0, limit: 20 };
  const search = {
    action: 'search',
    query: '页面布局, 窄屏, 移动端, 响应式, 前端, page layout, narrow viewport, mobile UI, responsive design, frontend',
    nextStep: [
      '检查窄屏对齐', '检查响应式断点', '确认表单可读性', '验证导航是否折叠', '检查内容溢出',
      'verify narrow viewport layouts', 'inspect responsive breakpoints', 'check vertical alignment across viewport sizes',
      'review the readability of form labels on mobile devices', 'confirm the navigation collapses without clipping links',
    ].join(', '),
  };
  const result = '{"skills":[{"id":"check-layout"}],"total":1}';
  const browserTool = 'mcp__workpai_sidebar_browser__close_tabs';
  await write(
    entry(0, 'user', '查一下技能库。'),
    entry(1, 'assistant', [
      { type: 'tool_use', name: 'mcp__we_hive_skill_author__manage_wehive_skills', id: 'toolu_skill', input: { ...args, markdown: 'omitted' } },
      { type: 'tool_use', name: skillTool, id: 'toolu_search', input: search },
    ]),
    entry(2, 'user', [
      { type: 'tool_result', tool_use_id: 'toolu_skill', content: [{ type: 'text', text: result }, { type: 'image', data: 'omitted' }] },
      { type: 'tool_result', tool_use_id: 'toolu_search', content: [{ type: 'text', text: result }] },
    ]),
    entry(3, 'assistant', [{ type: 'tool_use', name: browserTool, id: 'toolu_close', input: { target: { kind: 'current' } } }]),
    entry(4, 'user', [{ type: 'tool_result', tool_use_id: 'toolu_close', content: [] }]),
    entry(5, 'assistant', '找到了。'),
  );

  const entries = (await read()).map(row => row.type === 'user' ? row : { ...row, id: `${row.id}:${sessionId}` });
  const session = createTestSession('project-worker-tool-replay');
  createNativeWorkerHistory({ session }).sync({ entries, session: { status: 'completed' } });
  const events = session.snapshotEvents();
  const calls = events.filter(event => event.type === 'tool/call');
  assert.deepEqual(calls.map(event => event.data.name), [skillTool, skillTool, browserTool]);
  assert.deepEqual(JSON.parse(calls[0].data.arguments), args);
  assert.deepEqual(JSON.parse(calls[1].data.arguments), search);
  assert.deepEqual(events.filter(event => event.type === 'tool/result').map(event => event.data.message.content),
    [[{ type: 'text', text: result }], [{ type: 'text', text: result }], []]);
});

test('rejects invalid IDs, path aliases and hard links outside the project transcript', async t => {
  const { file, root, configDir, entry, read, write } = await fixture(t);
  await write(entry(0, 'user', 'valid'));
  assert.deepEqual(await read({ sessionId: `../${sessionId}` }), []);
  assert.deepEqual(await read({ sessionId: `${sessionId}:hidden` }), []);
  assert.deepEqual(await read({ workspace: './work-tree' }), []);
  const otherWorkspace = join(root, 'work tree');
  await mkdir(otherWorkspace);
  // Both directories map to the same Claude project key. The row cwd still
  // needs to match the requested workspace.
  assert.deepEqual(await read({ workspace: otherWorkspace }), []);
  await rm(file);
  const external = join(root, 'outside.jsonl');
  await writeFile(external, JSON.stringify(entry(1, 'user', 'forged')));
  await link(external, file);
  assert.deepEqual(await read(), []);
  assert.deepEqual(await read({ configDir: dirname(configDir) }), []);
  const signal = AbortSignal.abort();
  await assert.rejects(read({ signal }), { name: 'AbortError' });
});
