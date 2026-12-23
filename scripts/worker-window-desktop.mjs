// End to end on a dedicated, unlocked Windows test desktop. Only the model and
// approval decisions are scripted. No existing project, profile or window is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { _electron } from 'playwright-core';
import { desktopUnlocked, listWindows } from '../src/official/windows-target.mjs';
import { startWindowModel } from '../src/official/worker/window-model-fixture.mjs';
import { operateWindowTool, windowCheckTool, windowScreenshotTool, presentScreenshotsTool } from '../plugins/playwright-check/tools.mjs';

assert.ok(process.platform === 'win32' && process.arch === 'x64' && desktopUnlocked(), 'Use an unlocked Windows x64 test desktop.');
const root = fileURLToPath(new URL('../', import.meta.url));
const version = (await readFile(join(dirname(electron), 'version'), 'utf8')).trim();
const cached = join(process.env.LOCALAPPDATA, 'workpai/dev-electron', process.arch + '-' + version, basename(electron));
const temp = await realpath(await mkdtemp(join(tmpdir(), 'workpai-window-desktop-')));
const workspace = join(temp, 'project');
const title = 'WorkPaiProbe-' + randomUUID();
const provider = 'probe';
const worker = 'workpai-project-worker';
const env = { ...process.env, WORKPAI_DEVELOPMENT: '1', WORKPAI_NODE_PATH: process.execPath,
  WORKPAI_DATA_DIR: temp, HOME: temp, USERPROFILE: temp, TEMP: temp, TMP: temp };
delete env.ELECTRON_RUN_AS_NODE;
delete env.WORKPAI_WORKER_WINDOW_TASKS;
let app, page, form, model, workspaceId, run, problem;

async function start(enabled) {
  app = await _electron.launch({
    executablePath: existsSync(cached) ? cached : electron, cwd: root, args: ['.'],
    env: { ...env, ...(enabled && { WORKPAI_WORKER_WINDOW_TASKS: '1' }) }, timeout: 45_000,
  });
  page = await app.firstWindow({ timeout: 45_000 });
  page.setDefaultTimeout(10_000);
  page.on('console', event => {
    if (event.type() === 'error' && event.text().includes('conversation.input.dock')) problem ??= new Error(event.text());
  });
  await page.waitForURL('dsh-app://app/**');
}

async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
  const { status, text } = await page.evaluate(async ({ path, method, body }) => {
    const response = await fetch('/api/' + path, { method, headers: {
      'content-type': 'application/json', 'x-workpai-worker': '1', 'x-workpai-chat-branch': '1',
    }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  }, { path, body, method });
  assert.ok(status >= 200 && status < 300, path + ' ' + status + ' ' + text.slice(0, 300));
  return JSON.parse(text);
}

async function rpc(method, args = {}) {
  const { result } = await request(method, { type: 'client-request', method, rpcId: randomUUID(), payload: { args } });
  assert.ok(result?.ok, method + ': ' + JSON.stringify(result?.error));
  return result.value;
}

async function configure() {
  const { namespaces } = await rpc('settings/describe');
  const { ns, revision } = namespaces.find(item => item.ns === 'llm-pi-ai');
  const ref = 'WORKPAI_WINDOW_FIXTURE';
  await rpc('credentials/set', { ref, value: 'local-fixture' });
  await rpc('settings/mutate', { ns, expectedRevision: revision, ops: [{ op: 'set', path: ['providers', provider], value: {
    api: 'openai-completions', apiKeyEnv: ref, baseURL: model.baseUrl,
    models: [{ id: 'plain', input: ['text'] }, { id: 'vision', input: ['text', 'image'] }],
  } }] });
  const { workspace: project } = await rpc('workspace/create', { request: { path: workspace, title: 'Probe', note: 'Temporary test' } });
  workspaceId = project.workspaceId;
}

async function open(conversationId) {
  const { sessionId } = await request('worker/conversations/' + conversationId + '/workers/' + worker + '/native', {});
  return sessionId;
}

async function createSession(model) {
  const { sessionId: id } = await rpc('session/create', { request: { workspaceId } });
  const sessionId = await open(id);
  await rpc('session/selectModel', { request: { sessionId, provider, model } });
  return { id, sessionId, model };
}

async function history(sessionId) {
  const { records } = await rpc('session/events', { request: { address: { kind: 'session', sessionId } } });
  return records.map(row => row.event).filter(Boolean);
}

async function send(sessionId, text) {
  await rpc('session/prompt', { request: { sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text }] } });
}

// The counter on disk is independent of model messages, approval records and
// the WorkPai projection. A replay would append another line.
async function launchTarget() {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = [Windows.Forms.Form]::new()
$form.Text = $env:PROBE_TITLE
$form.ClientSize = [Drawing.Size]::new(420,180)
$form.StartPosition = 'CenterScreen'
$button = [Windows.Forms.Button]::new()
$button.Text = 'CommitProbe'
$button.SetBounds(18,18,200,40)
$output = [Windows.Forms.Label]::new()
$output.SetBounds(18,90,200,30)
$output.Text = 'Count_0'
$button.Add_Click({
  [IO.File]::AppendAllText($env:PROBE_LOG, "hit" + [Environment]::NewLine)
  $output.Text = 'Count_' + [IO.File]::ReadAllLines($env:PROBE_LOG).Length
})
$form.Controls.AddRange(@($button,$output))
[Windows.Forms.Application]::Run($form)
`;
  form = spawn(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { cwd: workspace, env: { ...env, PROBE_TITLE: title, PROBE_LOG: join(temp, 'actions') }, stdio: 'ignore' });
  const signal = AbortSignal.timeout(15_000);
  while (!listWindows(title).some(item => item.pid === form.pid)) await delay(100, null, { signal });
}

async function respond(body) {
  const names = (body.tools ?? []).map(tool => tool.function.name);
  if (run?.compacting) {
    assert.ok(!names.includes(operateWindowTool) && !names.includes(windowCheckTool));
    run.summarized = true;
    return 'Summary of previous window check. One click was completed, no more actions required.';
  }
  if (!names.length) return 'Local window test';
  const tool = run.legacy ? windowCheckTool : operateWindowTool;
  assert.equal(body.model, run.model);
  assert.ok(names.includes(tool));
  assert.ok(!names.includes(run.legacy ? operateWindowTool : windowCheckTool));
  if (run.followup) {
    const readback = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'call_1_2');
    assert.match(JSON.stringify(readback?.content ?? ''), /Count_1/u);
    assert.doesNotMatch(JSON.stringify(body.messages), /Count_2|data:image\//u);
    return run.reply;
  }
  const results = body.messages.filter(message => message.role === 'tool' && message.tool_call_id.startsWith(run.prefix));
  const last = JSON.stringify(results.at(-1)?.content ?? '');
  const call = (name, input) => ({ id: run.prefix + results.length, name, input });
  switch (results.length) {
    case 0:
      return call(tool, { title, action: 'inspect' });
    case 1:
      assert.match(last, /CommitProbe/u);
      if (run.stop === 'handoff') return call(tool, { title, action: 'handoff' });
      return call(tool, { title, action: 'invoke', target: 'CommitProbe' });
    case 2:
      if (run.stop) {
        assert.ok(last.includes(run.stop), last.slice(0, 200));
        return run.reply;
      }
      assert.match(last, /completed/u);
      // Let the test app paint its new state before asking for the frame.
      await delay(450);
      return call(tool, { title, action: 'inspect' });
    case 3:
      assert.ok(last.includes('Count_' + run.count));
      return call(windowScreenshotTool, { title });
    case 4: {
      const shot = /shot_[a-f0-9]{16}/u.exec(last)?.[0];
      assert.ok(shot, last.slice(0, 200));
      assert.equal(JSON.stringify(body.messages).includes('data:image/'), body.model === 'vision');
      return call(presentScreenshotsTool, { images: [{ id: shot }] });
    }
    case 5:
      assert.match(last, /completed/u);
      return run.reply;
    default:
      assert.fail('Unexpected tool sequence');
  }
}

async function showSession(id) {
  const project = page.locator('[data-row-key="workspace:' + workspaceId + '"]');
  if (await project.getAttribute('aria-expanded') === 'false') await project.click();
  const link = page.locator('[data-row-key="session:' + id + '"]');
  if (await link.getAttribute('aria-selected') !== 'true') await link.click();
}

async function answerCard(card, expected) {
  assert.equal(card.path, title);
  const action = card.windowAction ?? card.tool;
  assert.equal(action, expected.shift());
  const element = page.locator('[data-worker-approval-id="' + card.id + '"]');
  await element.waitFor();
  const shown = await element.innerText();
  assert.ok(shown.includes(title));
  if (card.scope) assert.ok(shown.includes(card.scope));
  if (action === 'invoke') {
    assert.equal(card.preview.target, 'CommitProbe');
    assert.ok(shown.includes('CommitProbe'));
  }
  const name = action === 'WindowHandoff' ? /^(我来处理|I[’']ll take over)$/iu
    : action === 'invoke' && run.stop === 'skipped' ? /^(拒绝|Reject)$/iu : /^(允许一次|Allow once)$/iu;
  assert.deepEqual(listWindows(title).map(win => win.pid), [form.pid]);
  await element.getByRole('button', { name }).click();
  await element.waitFor({ state: 'detached' });
}

async function verifyActions(count) {
  const lines = (await readFile(join(temp, 'actions'), 'utf8')).trim().split(/\r?\n/u);
  assert.deepEqual(lines, Array(count).fill('hit'));
}

function imageOf(events, reply, expected = true) {
  const answer = events.find(event => event.type === 'assistant/message'
    && event.data.message.content.some(block => block.text === reply));
  assert.ok(answer && !answer.data.interrupted, 'Missing reply ' + reply);
  const images = answer.data.message.content.filter(block => block.type === 'image');
  assert.equal(images.length, expected ? 1 : 0);
  if (!expected) return;
  const { attachment } = images[0];
  assert.ok(attachment.width > 120 && attachment.height > 100 && attachment.bytes > 100);
  assert.equal(attachment.mediaType, 'image/png');
  return attachment.attachmentId;
}

async function task({ id, sessionId, model }, count, { legacy = false, stop } = {}) {
  const reply = stop ? 'Stopped: ' + stop : 'Verified result ' + count;
  run = { prefix: 'call_' + (stop ?? count) + '_', reply, model, legacy, count, stop };
  const expected = legacy ? ['TestWindow'] : stop === 'handoff' ? ['inspect', 'WindowHandoff']
    : stop ? ['inspect', 'invoke'] : ['inspect', 'invoke', 'WindowScreenshot'];
  const signal = AbortSignal.timeout(60_000);
  const previous = (await history(sessionId)).filter(event => event.type === 'turn/end').length;
  await send(sessionId, stop === 'handoff' ? 'Inspect ' + title + ' and hand it back to me.'
    : 'Click CommitProbe once in ' + title + ', check the counter and show the screenshot.');
  let opened = false;
  for (;;) {
    await delay(180, null, { signal });
    if (problem) throw problem;
    const state = await request('worker?conversationId=' + id);
    const card = state.workerApprovals?.[worker]?.[0];
    if (card) {
      if (!opened) await showSession(id);
      opened = true;
      await answerCard(card, expected);
    }
    const events = await history(sessionId);
    const turns = events.filter(event => event.type === 'turn/end');
    if (turns.length <= previous) continue;
    assert.equal(turns.at(-1).data.reason.kind, 'completed');
    // The model can finish explaining a refusal even though the operation failed.
    const result = events.findLast(event => event.type === 'tool/result');
    assert.equal(result.data.turn, turns.at(-1).data.turn);
    assert.equal(result.data.message.isError, Boolean(stop));
    assert.deepEqual(expected, []);
    await verifyActions(count);
    const attachmentId = imageOf(events, reply, !stop);
    if (!stop) await verifyDisplay(id, reply, attachmentId);
    console.log('PASS', legacy ? 'legacy' : model, reply);
    return attachmentId;
  }
}

// Check the bytes decoded by the actual chat, not just the saved event.
async function verifyDisplay(id, reply, attachmentId) {
  await showSession(id);
  await page.getByText(reply, { exact: true }).first().waitFor();
  await page.waitForFunction(async ({ expected, text }) => {
    for (const img of document.querySelectorAll('[data-chat-flow-kind="assistant-step"] img')) {
      const step = img.closest('[data-chat-flow-kind="assistant-step"]');
      if (!step.innerText.includes(text) || img.closest('[hidden], [data-turn-process-hidden]')) continue;
      if (!img.checkVisibility({ visibilityProperty: true }) || !img.width || !img.height) continue;
      if (!img.alt.endsWith('.png') || !img.src.startsWith('blob:') || img.naturalWidth <= 120) continue;
      const bytes = await (await fetch(img.src)).arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      if ('sha256:' + hash.toHex() === expected) return true;
    }
    return false;
  }, { expected: attachmentId, text: reply }, { timeout: 10_000 });
}

async function followup({ id, sessionId, model }) {
  const before = await history(sessionId);
  const calls = events => events.filter(event => event.type === 'tool/call').map(event => event.data.callId);
  const turns = events => events.filter(event => event.type === 'turn/end');
  run = { model, followup: true, reply: 'Previous reading was Count_1.' };
  await send(sessionId, 'What was the counter in the previous result? Use history only.');
  const signal = AbortSignal.timeout(35_000);
  for (;;) {
    await delay(250, null, { signal });
    if (problem) throw problem;
    const state = await request('worker?conversationId=' + id);
    assert.ok(!state.workerApprovals?.[worker]?.length);
    const events = await history(sessionId);
    assert.deepEqual(calls(events), calls(before));
    if (turns(events).length <= turns(before).length) continue;
    assert.equal(turns(events).at(-1).data.reason.kind, 'completed');
    imageOf(events, run.reply, false);
    await verifyActions(2);
    console.log('PASS follow-up from history without a new window call');
    return;
  }
}

async function lifecycle({ id, sessionId }, picture) {
  const branch = await request('workspace/chat-branch?sessionId=' + id, { mode: 'chat', acknowledged: true });
  const reply = 'Verified result 1';
  assert.equal(imageOf(await history(await open(branch.sessionId)), reply), picture);
  await rpc('workspace/archiveSession', { request: { sessionId: id } });
  assert.deepEqual((await request('session-archive/search?q=Verified')).ids, [id]);
  await rpc('workspace/unarchiveSession', { request: { sessionId: id } });
  assert.equal(imageOf(await history(await open(id)), reply), picture);
  run = { compacting: true };
  await send(sessionId, '/compact');
  const signal = AbortSignal.timeout(35_000);
  for (;;) {
    await delay(250, null, { signal });
    if (problem) throw problem;
    const events = await history(sessionId);
    const command = events.find(event => event.type === 'command/done');
    if (!command) continue;
    assert.equal(command.data.kind, 'success', command.data.text);
    assert.ok(run.summarized);
    assert.equal(imageOf(events, reply), picture);
    console.log('PASS branch, archive, restore, compact');
    return;
  }
}

async function verifyDiagnostics() {
  const directory = join(temp, 'official-desktop', 'logs');
  const rows = [];
  for (const name of await readdir(directory)) {
    if (!name.endsWith('.jsonl')) continue;
    const lines = (await readFile(join(directory, name), 'utf8')).trim().split(/\r?\n/u);
    rows.push(...lines.filter(Boolean).map(line => JSON.parse(line)).filter(row => row.event === 'app.worker.window'));
  }
  assert.equal(rows.filter(row => row.stage === 'invoke' && row.outcome === 'completed').length, 2);
  assert.ok(rows.some(row => row.stage === 'invoke' && row.outcome === 'denied'));
  assert.ok(rows.some(row => row.outcome === 'handoff'));
  for (const row of rows) {
    assert.ok(row.workspaceId === workspaceId && row.sessionId && row.operationId && row.durationMs >= 0);
    assert.match(row.artifactId, /^[a-f0-9]{64}$/u);
    assert.doesNotMatch(JSON.stringify(row), /WorkPaiProbe-|CommitProbe|Count_|powershell\.exe/iu);
  }
  console.log('PASS window diagnostics');
}

try {
  await mkdir(workspace);
  model = await startWindowModel(body => respond(body).catch(error => {
    problem ??= error;
    return 'Fixture failed';
  }));
  await start(true);
  await configure();
  const plain = await createSession('plain');
  await launchTarget();
  const picture = await task(plain, 1);
  const vision = await createSession('vision');
  const second = await task(vision, 2);
  assert.notEqual(picture, second);
  await task(vision, 2, { stop: 'skipped' });
  await task(vision, 2, { stop: 'handoff' });
  await followup(plain);
  await lifecycle(plain, picture);
  await app.close();
  app = undefined;
  await verifyDiagnostics();
  await start(false);
  plain.sessionId = await open(plain.id);
  assert.equal(imageOf(await history(plain.sessionId), 'Verified result 1'), picture);
  assert.equal(imageOf(await history(await open(vision.id)), 'Verified result 2'), second);
  await verifyDisplay(plain.id, 'Verified result 1', picture);
  await verifyActions(2);
  await request('worker/conversations/' + plain.id + '/' + worker, { access: 'full-access' }, 'PATCH');
  await task(plain, 3, { legacy: true });
  if (problem) throw problem;
  console.log('PASS restart and rollback, exactly three clicks');
} finally {
  try {
    if (form?.exitCode === null) {
      const exited = once(form, 'exit');
      form.kill();
      await exited;
    }
    await app?.close();
  } finally {
    await Promise.all([model?.close(), rm(temp, { recursive: true, force: true, maxRetries: 6 })]);
  }
}
