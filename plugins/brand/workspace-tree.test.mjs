import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { withPinnedWorkspaceTree, withProjectDialog } from './workspace-tree.mjs';

test('the installed DSH workspace factory still accepts all of the desktop grouping changes', async () => {
  const url = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-workspace/client'));
  const original = await readFile(url, 'utf8');
  const otherFactory = 'window.__ModuleLoader__.load({id:`another-plugin`,factory:()=>({})});';
  const patched = withPinnedWorkspaceTree(`${otherFactory}\n${original}`);

  assert.ok(patched.startsWith(otherFactory));
  assert.match(patched, /window\.workPaiWorkspaceTreeReady = true/);
  assert.match(patched, /WorkPaiGlassTabs\.GlassTabs/u);
  assert.match(patched, /activeColumn === 'favorites'/u);
  assert.match(patched, /activeColumn === 'archive' \? 'only' : 'default'/u);
  assert.match(patched, /value: 'archive', label: preferences.archiveLabel/u);
  assert.doesNotMatch(patched, /notifyArchivedNotOpenable\(\);return/u);
  assert.match(patched, /react.createElement\(WorkspaceColumnTabs, /u);
  assert.match(patched, /await createWorkspace\(project\)/);
  assert.match(patched, /并删除项目助手的对话记录/u);
  assert.match(patched, /react.createElement\(window.workPaiWorkspaceNote, \{ workspaceId \}\)/);
  assert.match(patched, /hoverPath,children:cwd.*?workPaiWorkspaceNote.*?hoverTime/su);
  assert.match(patched, /return react.createElement\(WorkspaceDialogs, \{\s+request: \{ action: 'edit-note'/u);
  assert.doesNotMatch(patched, /label:t\(`groupBy.flat`\)|id===`flat`\)onGroupPick/u);
  assert.match(patched, /savedGroupBy === 'workspace-tree' \? 'workspace-tree' : 'workspace'/u);
  assert.match(patched, /if \(savedGroupBy !== groupBy\) actions.setGroupBy\(groupBy\)/u);
  assert.match(patched, /of groupByWorkspace\([^)]*\)\)\{if\(g.workspaceId===void 0\)continue/u);
  assert.doesNotMatch(patched, /\/\/# sourceMappingURL=/);
  assert.match(patched, /deriveFlat\(list, orderedFlatSessionIds\.filter\(id => ids\.has\(id\)\)/u);
  assert.match(patched, /sessionRowDrag\(node, group\.key\)/u);
  assert.match(patched, /drag: sessionRowDrag\(node, FLAT_SESSION_ORDER_KEY\)/u);
  assert.match(patched, /sessionDragOrder\(orderedFlatSessionIds, standalone, activeDrag, over\)/u);
  assert.doesNotThrow(() => new Script(patched));
  assert.equal(withPinnedWorkspaceTree(otherFactory), otherFactory);
  assert.throws(() => withPinnedWorkspaceTree(original.replace('const groupRows=', 'const changedRows=')), /DSH workspace tree anchor changed/);
});

test('the native picker still registers all three surfaces with the project dialog', async () => {
  const url = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-directory-picker-native/client'));
  const original = await readFile(url, 'utf8');
  const patched = withProjectDialog(original);
  assert.match(patched, /await onPicked\(\{ path, title: title.trim\(\), note: note.trim\(\) \}\)/);
  assert.equal(patched.split('},NativeDirectoryFlow)').length - 1, 3);
  assert.doesNotThrow(() => new Script(patched));
  assert.throws(() => withProjectDialog(original.replace('function NativeDirectoryFlow(', 'function OldFlow(')), /anchors changed/);
});
