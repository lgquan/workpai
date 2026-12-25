import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createTestSession } from '../test/session-fixture.mjs';
import { createNativeWorkerHistory } from './native-history.mjs';
import { createWorkerService, projectWorkerId } from './service.mjs';

const toolName = 'mcp__workpai_planning__submit_plan';
const skillTool = 'mcp__workpai_skill_author__manage_skills';
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

for (const protocol of ['openai-completions', 'anthropic-messages']) {
  test(`real Claude SDK proposes and executes the approved plan over ${protocol}`, { timeout: 45_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-plan-test-')));
    const cwd = join(root, 'work');
    const file = join(cwd, 'approved.txt');
    await mkdir(cwd);
    const checkSkills = protocol === 'anthropic-messages';
    const skillId = 'discovery-interview';
    const disabledSkillId = 'discovery-interview-disabled';
    const skillRoot = join(root, 'data', 'workers', 'claude', 'skills');
    const skillFile = join(skillRoot, skillId, 'SKILL.md');
    const shellFile = join(cwd, 'skill-shell.txt');
    const inlineCommand = `echo ran > "${shellFile.replaceAll('\\', '/')}"`;
    const skillMarkdown = `---\nname: ${skillId}\ndescription: Guide requirements clarification and sharpen a design plan\n---\n\nClarify website launch goals.\n\n!\`${inlineCommand}\`\n`;
    const websiteQuery = '产品官网, 建站, 落地页, 静态网站, 前端, product website, landing page, frontend, marketing site, product showcase';
    const websiteSteps = [
      '澄清产品信息', '确认页面范围', '评估交付形式', '梳理品牌定位', '对齐验收目标', '确认资料来源',
      'understand the target audience', 'identify existing product assets', 'verify the expected delivery format',
      'define the initial content boundaries', 'confirm the main conversion goal', 'outline the stakeholder discovery interview',
      'requirements clarification', 'design plan',
    ];
    const skillCalls = checkSkills ? [
      { tool: 'mcp__workpai_help__lookup_workpai_help', input: { query: '知识库授权' }, check(result) {
        const answer = JSON.parse(result.content[0].text);
        assert.equal(answer.status, 'matched');
        assert.ok(answer.version && answer.sections.some(section => section.title.includes('知识库')));
      } },
      { tool: skillTool, input: { action: 'list', scope: 'market', query: '代码审查' }, check(result) {
        assert.ok(JSON.parse(result.content[0].text).skills.some(item => item.id === 'code-review'));
      } },
      { tool: skillTool, input: { action: 'search', query: '官网 前端 website frontend' }, check(result) {
        assert.equal(result.is_error, true);
        assert.match(JSON.stringify(result.content), /下一步动作（nextStep）/u);
      } },
      { tool: skillTool, input: { action: 'list', query: '官网 前端 website frontend' }, check(result) {
        assert.equal(result.is_error, true);
        assert.match(JSON.stringify(result.content), /用 search/u);
      } },
      { tool: skillTool, input: {
        action: 'search', query: websiteQuery, nextStep: [...websiteSteps.slice(0, 9), websiteSteps[0]].join(', '),
      }, check(result) {
        assert.equal(result.is_error, true);
        assert.match(JSON.stringify(result.content), /10～20 个不同的相关词组/u);
      } },
      { tool: skillTool, input: {
        action: 'search', query: websiteQuery,
        nextStep: Array.from({ length: 21 }, (_, index) => `term ${index + 1}`).join(', '),
      }, check(result) {
        assert.equal(result.is_error, true);
        assert.match(JSON.stringify(result.content), /10～20 个不同的相关词组/u);
      } },
      { tool: skillTool, input: {
        action: 'search', query: websiteQuery,
        nextStep: websiteSteps.join('，'),
      }, check(result) {
        assert.deepEqual(JSON.parse(result.content[0].text).skills.map(skill => skill.id), [skillId]);
      } },
      { tool: skillTool, input: { action: 'list' }, check(result) {
        assert.deepEqual(JSON.parse(result.content[0].text).skills.map(skill => skill.id), [skillId]);
      } },
      { tool: skillTool, input: { action: 'read', id: skillId }, check(result) {
        assert.equal(JSON.parse(result.content[0].text).markdown, skillMarkdown);
      } },
      { tool: skillTool, input: { action: 'remove', id: skillId }, check(result) {
        assert.equal(result.is_error, true);
      } },
      { tool: skillTool, input: { action: 'use', id: disabledSkillId }, check(result) {
        assert.equal(result.is_error, true);
      } },
      { tool: skillTool, input: { action: 'use', id: skillId }, check(result) {
        const loaded = JSON.parse(result.content[0].text);
        assert.equal(loaded.markdown, skillMarkdown);
        this.reference = join(loaded.directory, 'checklist.md');
      } },
      { tool: 'Skill', input: { skill: `worker-skills:${skillId}` }, check(result, messages) {
        assert.equal(Boolean(result.is_error), false);
        const invocationResult = messages.findLastIndex(message => Array.isArray(message.content) && message.content.includes(result));
        assert.ok(invocationResult >= 0);
        assert.match(JSON.stringify(messages.slice(invocationResult)), /Clarify website launch goals/u);
      } },
      { tool: 'Read', input() { return { file_path: this.reference }; }, check(result) {
        assert.equal(Boolean(result.is_error), false);
        assert.match(JSON.stringify(result.content), /Confirm launch audience/u);
      } },
    ] : [];
    const skillRun = { index: 0, reference: undefined, results: [] };
    const route = { provider: 'plan-fixture', model: 'claude-sonnet-4-6', routeId: 'plan-fixture',
      protocol, baseUrl: 'https://plan.test/v1', apiKey: 'fixture', maxTokens: 4096 };
    const requests = [];
    const plan = '# Update the fixture\n\nCreate approved.txt, then verify it.';
    let proposal = plan;
    let authorized = false;
    let deniedWriteId;
    let gatewayError;
    async function respond(url, init) {
      assert.match(String(url), /^https:\/\/plan\.test\//u);
      const request = JSON.parse(init.body);
      requests.push(request);
      const tools = request.tools ?? [];
      const toolNames = tools.map(tool => tool.name ?? tool.function?.name);
      const last = request.messages.at(-1);
      const toolResult = last?.role === 'tool' ? last : Array.isArray(last?.content)
        ? last.content.find(part => part.type === 'tool_result') : undefined;
      const resultId = toolResult?.tool_call_id ?? toolResult?.tool_use_id;
      const rejectedWrite = Boolean(deniedWriteId && deniedWriteId === resultId);
      const tryDeniedWrite = !authorized && !deniedWriteId;
      if (checkSkills && tryDeniedWrite) {
        const guidance = JSON.stringify(request.system);
        for (const id of ['skill-creator', 'skill-installer', 'office', 'diagnose-windows-sandbox-acl',
          'computer-use', 'workpai-help', 'task-settings', 'independent-review']) {
          assert.equal(guidance.split(`<skill_content name=\\"${id}\\">`).length - 1, 1, id);
        }
        assert.ok(!toolNames.includes('mcp__workpai_native_skills__diagnose_windows_sandbox_acl'));
        const actions = tools.find(tool => tool.name === skillTool).input_schema.properties.action.enum;
        assert.deepEqual(actions, ['list', 'search', 'read', 'use']);
        assert.match(guidance, /在回答、提问或执行前用 search 搜索一次/u);
        assert.match(guidance, /query 写用户想做的事、交付物或领域，nextStep 写接下来实际要做的事/u);
        assert.match(guidance, /两个字段各写 10～20 个不同的相关词组/u);
        assert.match(guidance, /在调用 AskUserQuestion 前.*从本轮搜索候选中挑选并用 use 加载合适的澄清技能/u);
        assert.match(guidance, /已有搜索结果时直接复用/u);
        assert.match(guidance, /无合适技能或加载失败时，自行用 AskUserQuestion 澄清/u);
      }
      if (skillRun.pending) {
        const result = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .find(part => part.type === 'tool_result' && part.tool_use_id === skillRun.pending.id);
        assert.ok(result, skillRun.pending.call.tool);
        skillRun.pending.call.check.call(skillRun, result, request.messages);
        skillRun.results.push(result);
        skillRun.pending = undefined;
      }
      const skillCall = !authorized && !tryDeniedWrite ? skillCalls[skillRun.index] : undefined;
      const alreadyUsedTool = Boolean(toolResult && !rejectedWrite && !skillCall && resultId !== skillRun.lastId);
      const tool = skillCall?.tool ?? (authorized || tryDeniedWrite ? 'Write' : toolName);
      if (!alreadyUsedTool && request.model === route.model) {
        assert.ok(toolNames.includes(authorized ? 'Write' : toolName), toolNames.join(', '));
        if (!authorized) {
          for (const denied of ['Write', 'Edit', 'Bash', 'PowerShell', 'Agent', 'ExitPlanMode', 'mcp__workpai_workspace__save_from_history']) assert.ok(!toolNames.includes(denied), denied);
        }
      }
      const id = `toolu_fixture_${requests.length}`;
      if (tryDeniedWrite) deniedWriteId = id;
      if (skillCall) {
        assert.ok(toolNames.includes(tool), toolNames.join(', '));
        skillRun.pending = { id, call: skillCall };
        skillRun.lastId = id;
        skillRun.index++;
      }
      const input = skillCall ? (typeof skillCall.input === 'function' ? skillCall.input.call(skillRun) : skillCall.input)
        : tool === 'Write' ? { file_path: file, content: 'Approved.' } : { markdown: proposal };
      if (protocol === 'openai-completions') {
        const delta = alreadyUsedTool ? { content: 'Done.' }
          : { tool_calls: [{ index: 0, id, type: 'function', function: { name: tool, arguments: JSON.stringify(input) } }] };
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: alreadyUsedTool ? 'stop' : 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } });
      }
      const type = alreadyUsedTool ? 'text' : 'tool_use';
      const frames = [
        { type: 'message_start', message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: request.model,
          content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: alreadyUsedTool ? { type, text: '' } : { type, id, name: tool, input: {} } },
        { type: 'content_block_delta', index: 0, delta: alreadyUsedTool ? { type: 'text_delta', text: 'Done.' }
          : { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: alreadyUsedTool ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 10 } },
        { type: 'message_stop' },
      ];
      return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } });
    }
    t.mock.method(globalThis, 'fetch', async (url, init) => respond(url, init).catch(error => {
      gatewayError = error;
      throw error;
    }));
    const options = {
      dataRoot: join(root, 'data'), workspaceRegistry: { list: () => [{ id: 'work', path: cwd }] },
      models: { list: async () => [route], select: async () => route, resolve: async () => route },
    };
    let service = await createWorkerService(options);
    t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
    const scope = { conversationId: 'session-plan', workerId: projectWorkerId, cwd };
    const change = (action, reviewId, feedback) => service.changeProjectPlan({ ...scope, action, reviewId, feedback });
    const snapshot = () => service.snapshot(scope.conversationId, cwd);
    const send = text => service.createWorkerSession({ ...scope, text, id: randomUUID(), resolveModel: () => route });
    async function wait() {
      let session;
      do {
        await delay(20, undefined, { signal: t.signal });
        if (gatewayError) throw gatewayError;
        [session] = await service.listWorkerSessions(scope);
      } while (!session || !terminal.has(session.status));
      assert.equal(session.status, 'completed', session.error);
    }

    if (checkSkills) {
      await Promise.all([mkdir(join(skillRoot, skillId)), mkdir(join(skillRoot, disabledSkillId))]);
      await Promise.all([
        writeFile(skillFile, skillMarkdown),
        writeFile(join(skillRoot, skillId, 'checklist.md'), 'Confirm launch audience.'),
        writeFile(join(skillRoot, disabledSkillId, 'SKILL.md'), skillMarkdown.replace(skillId, disabledSkillId)),
      ]);
      await service.manageSkills({ action: 'disable', id: disabledSkillId }, { request: '停用这个技能', workspace: cwd,
        signal: t.signal });
    }
    await service.saveSessionWorker(scope.conversationId, projectWorkerId, cwd,
      { access: checkSkills ? 'full-access' : 'workspace-write' }, true);
    await send('/plan');
    assert.ok((await snapshot()).projectPlan);
    assert.equal((await service.snapshot('session-other', cwd)).projectPlan, undefined);
    await send('Plan the fixture change.');
    await wait();
    const first = (await snapshot()).projectPlan.review;
    assert.equal(first?.markdown, plan);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    if (checkSkills) {
      assert.equal(skillRun.results.length, skillCalls.length);
      assert.equal(await readFile(skillFile, 'utf8'), skillMarkdown);
      await assert.rejects(readFile(shellFile), { code: 'ENOENT' });
    }

    await service.close();
    service = await createWorkerService(options);
    assert.equal((await snapshot()).projectPlan.review.id, first.id);
    const restored = await service.readWorkerSession(scope);
    assert.equal(restored.planReview.id, first.id);
    const projection = createTestSession('plan-history');
    createNativeWorkerHistory({ session: projection, model: route }).sync(restored);
    const call = projection.snapshotEvents().find(event => event.type === 'tool/call' && event.data.callId === restored.planReview.callId);
    assert.equal(call?.data.name, 'exit_plan_mode');
    assert.deepEqual(JSON.parse(call.data.arguments), { plan });
    proposal = plan + '\n\nRun the requested extra check.';
    if (protocol === 'anthropic-messages') {
      const beforeRevision = requests.length;
      await change('revise', first.id);
      assert.ok((await snapshot()).projectPlan);
      assert.equal((await service.readWorkerSession(scope)).planReview, undefined);
      assert.equal(requests.length, beforeRevision);
      await assert.rejects(change('approve', first.id), { status: 409 });
      await send('Add another verification step.');
    } else {
      await change('feedback', first.id, 'Add another verification step.');
    }
    await wait();
    const revised = (await snapshot()).projectPlan.review;
    assert.equal(revised?.markdown, proposal);
    await assert.rejects(change('approve', first.id), { status: 409 });
    const before = await service.listWorkerSessions(scope);
    authorized = true;
    await change('approve', revised.id);
    await assert.rejects(change('approve', revised.id), { status: 409 });
    await wait();
    assert.equal((await snapshot()).projectPlan, undefined);
    assert.equal(await readFile(file, 'utf8'), 'Approved.');
    const after = await service.listWorkerSessions(scope);
    assert.ok(before[0]?.sessionId);
    assert.equal(after[0]?.sessionId, before[0].sessionId);
    await send('/plan');
    await send('/plan off');
    assert.equal((await snapshot()).projectPlan, undefined);
  });
}
