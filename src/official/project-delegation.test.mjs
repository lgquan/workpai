import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectDelegation, projectAttachments, requestUuid } from './project-delegation.mjs';

test('Marina forwards only original file and image references and keeps request IDs stable', () => {
  const file = { attachmentId: 'file' };
  const image = { attachmentId: 'picture' };
  assert.deepEqual(projectAttachments([{ type: 'text', text: '说明' }, { type: 'file', attachment: file },
    { type: 'image', attachment: image }]), { fileAttachments: [file], imageAttachments: [image] });
  assert.equal(requestUuid('first', 'message'), requestUuid('first', 'message'));
  assert.notEqual(requestUuid('first', 'message'), requestUuid('second', 'message'));
});

test('project escalation requires a direct instruction and named target in this message', async () => {
  const workspace = { id: 'a', title: '官网', path: 'D:\\Work\\Site' };
  const delegation = createProjectDelegation({ workspaceRegistry: { get: () => workspace } },
    { workers: { projectWorkerWorkspace: () => workspace } });
  const input = { access: 'full-access', workspaceId: workspace.id };
  for (const text of ['官网不要给完全访问权限', '官网能设为完全访问吗？', '帮我继续做官网', '权限设为完全访问']) {
    await assert.rejects(delegation.delegate(input, { text, task: '继续开发官网', check() {} }), /请明确|请在授权/u);
  }
});
