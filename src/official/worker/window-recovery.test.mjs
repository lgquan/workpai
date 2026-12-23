import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { operateWindowTool } from '../../../plugins/playwright-check/tools.mjs';
import { startWorkerGateway } from './gateway.mjs';
import { createWorkerService, projectWorkerId } from './service.mjs';
import { startWindowModel } from './window-model-fixture.mjs';

for (const { fault, diagnostic, repeat, uncertain, clientTimeout } of [
  { fault: 'model HTTP 504', diagnostic: 'headers-timeout', repeat: true },
  { fault: 'client response headers timeout', diagnostic: 'headers-timeout', clientTimeout: true },
  { fault: 'model disconnect', diagnostic: 'connection-failed' },
  { fault: 'lost window receipt and model disconnect', diagnostic: 'connection-failed', repeat: true, uncertain: true },
  { fault: 'shutdown' },
]) {
  test(`project Worker does not replay a window write after ${fault} and restart`,
    { timeout: 45_000 }, async t => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-window-recovery-')));
      let service, model;
      t.after(async () => {
        try {
          await service?.close();
        } finally {
          await Promise.all([model?.close(), rm(root, { recursive: true, force: true, maxRetries: 3 })]);
        }
      });
      const cwd = join(root, 'work');
      await mkdir(cwd);
      const target = { title: 'Window fixture', path: 'example.exe', pid: 3, hwnd: '123', started: 'first' };
      const control = { name: 'Description', role: 'Edit', automationId: 'Note', value: 'empty' };
      const inspect = { title: target.title, action: 'inspect' };
      const write = { ...inspect, action: 'setValue', target: control.automationId, value: 'synthetic input' };
      const events = [], diagnostics = [], approvals = [];
      let requests = 0, afterWrite = 0, timeoutCode;
      model = await startWindowModel((body, response) => {
        requests++;
        if (!body.tools?.length) return 'OK';
        assert.ok(body.tools.some(tool => tool.function.name === operateWindowTool));
        const results = body.messages.filter(message => message.role === 'tool');
        if (!results.length) return { id: 'call_inspect', name: operateWindowTool, input: inspect };
        if (results.length === 1) return { id: 'call_write', name: operateWindowTool, input: write };
        assert.equal(results[1].tool_call_id, 'call_write');
        assert.match(JSON.stringify(results[1].content), uncertain ? /unknown/u : /dispatched/u);
        if (++afterWrite === 1) {
          if (diagnostic === 'headers-timeout' && !clientTimeout) response.writeHead(504).end();
          if (diagnostic === 'connection-failed') response.destroy();
          // For client timeout and shutdown, leave the post-write request unanswered.
          return;
        }
        if (repeat && results.length === 2) {
          // A fresh model request must not inherit the previous write's approval.
          return { id: 'call_again', name: operateWindowTool, input: write };
        }
        if (repeat) assert.match(JSON.stringify(results[2].content), uncertain ? /unknown|failed/u : /skipped/u);
        return uncertain ? 'Please check the window.' : 'Action acknowledged.';
      });
      if (clientTimeout) {
        // Shorten only the first post-write loopback request. Use the real
        // gateway transport and require its timeout error before SDK retry.
        const send = globalThis.fetch;
        t.mock.method(globalThis, 'fetch', async (url, init) => {
          if (url.href !== model.baseUrl + '/chat/completions' || !events.includes(write.value) || afterWrite) {
            return send(url, init);
          }
          const dispatcher = {
            dispatch(options, handler) {
              return init.dispatcher.dispatch({ ...options, headersTimeout: 500 }, handler);
            },
          };
          try {
            return await send(url, { ...init, dispatcher });
          } catch (error) {
            timeoutCode = error.cause?.code;
            throw error;
          }
        });
      }
      const route = { provider: 'fixture', model: 'window-test', protocol: 'openai-completions',
        baseUrl: model.baseUrl, apiKey: 'fixture-key' };
      const scope = { conversationId: 'main', workerId: projectWorkerId, cwd };
      const project = { id: 'work', path: cwd, sessionIds: [scope.conversationId] };
      const options = {
        dataRoot: join(root, 'data'), windowTasks: true,
        workspaceRegistry: { list: () => [project], get: () => project, archivedSessionIds: [] },
        models: { list: async () => [route], select: async () => route, resolve: async () => route },
        resolveProjectModel: () => route,
        startGateway(options) {
          return startWorkerGateway({ ...options, onModelActivity(event) {
            if (event.diagnostic) diagnostics.push(event.diagnostic);
            options.onModelActivity(event);
          } });
        },
        captureTestWindow: assert.fail, attachments: { saveImage: assert.fail },
        windowDriver: async () => ({
          resolveWindow: () => target,
          createWindowSession: () => ({
            async run(step, signal, approve) {
              if (step.action === 'inspect') {
                events.push('inspect');
                return { controls: [control] };
              }
              if (!await approve(control, signal)) return { status: 'skipped' };
              events.push(step.value);
              if (uncertain) throw new Error('Dropped receipt: ' + step.value);
              return { dispatched: true, controls: [{ ...control, value: step.value }] };
            },
            close() { events.push('close'); },
          }),
        }),
      };
      service = await createWorkerService(options);
      const input = { ...scope, id: randomUUID(), text: 'Fill the Note field once.', fromProjectComposer: true,
        resolveModel: () => route, signal: t.signal };
      await service.createWorkerSession(input);
      while (service.projectWorkerRunning(scope.conversationId)) {
        if (fault === 'shutdown' && afterWrite) break;
        const snapshot = await service.snapshot(scope.conversationId, cwd);
        const approval = snapshot.workerApprovals?.[projectWorkerId]?.[0];
        if (approval) {
          assert.equal(approval.tool, 'WindowOperation');
          assert.equal(approval.path, target.title);
          if (approval.windowAction === 'setValue') assert.equal(approval.preview.value, write.value);
          approvals.push(approval);
          await service.decideFileApproval({ ...scope, id: approval.id, decision: approvals.length <= 2 ? 'allow' : 'deny' });
        }
        await delay(15, undefined, { signal: t.signal });
      }

      await service.close();
      const beforeRestart = requests;
      service = await createWorkerService(options);
      service.recoverFollowUps();
      await service.createWorkerSession(input);
      const { task, entries } = await service.readWorkerSession(scope);
      assert.equal(task.status, fault === 'shutdown' ? 'interrupted' : 'completed', task.error);
      assert.equal(task.recovery, undefined);
      assert.equal(service.projectWorkerRunning(scope.conversationId), false);
      assert.equal(requests, beforeRestart);
      assert.equal(entries.filter(row => row.type === 'user' && row.text === input.text).length, 1);
      const tools = entries.filter(row => row.tool === operateWindowTool);
      assert.deepEqual(tools.map(row => row.state),
        ['completed', uncertain ? 'failed' : 'completed', ...(repeat ? ['failed'] : [])]);
      assert.doesNotMatch(JSON.stringify(entries), /synthetic input/u);
      assert.deepEqual(events, ['inspect', write.value, 'close']);
      assert.deepEqual(approvals.map(item => item.windowAction),
        repeat && !uncertain ? ['inspect', 'setValue', 'setValue'] : ['inspect', 'setValue']);
      assert.equal(new Set(approvals.map(item => item.id)).size, approvals.length);
      await assert.rejects(service.decideFileApproval({ ...scope, id: approvals[1].id, decision: 'allow' }), { status: 409 });
      if (fault === 'shutdown') assert.equal(afterWrite, 1);
      else {
        assert.ok(afterWrite >= 2);
        assert.ok(diagnostics.includes(diagnostic));
        if (clientTimeout) assert.equal(timeoutCode, 'UND_ERR_HEADERS_TIMEOUT');
      }
    });
}
