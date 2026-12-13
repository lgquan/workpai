import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { handleWorkerRequest } from './worker/api.mjs';
import { createWorkerService } from './worker/service.mjs';
import { createKnowledgeBase } from './knowledge.mjs';
import { knowledgeFilesRoot, prepareKnowledgeFolder } from './knowledge-folder.mjs';
import { knowledgeAdministratorId, managePersonalKnowledge, readPersonalKnowledge } from './knowledge-tools.mjs';

test('knowledge imports are indexed, scoped to mounted libraries, and removed with their documents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-knowledge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const knowledge = await createKnowledgeBase(root);
  const main = knowledge.saveLibrary(undefined, { name: '发布记录' });
  const other = knowledge.saveLibrary(undefined, { name: '个人笔记' });
  const note = knowledge.saveDocument(main.id, undefined, { title: '常规发布', text: '发布回滚前，先保存审计日志。' });
  const uploadFile = (name, body) => handleWorkerRequest({ knowledge }, new Request(
    `https://test.local/api/worker/knowledge/${other.id}/import?name=${encodeURIComponent(name)}`, {
      method: 'POST', headers: { 'x-workpai-worker': '1' }, body,
    }));
  for (const extension of ['txt', 'csv', 'PDF', 'docx', 'xlsx', 'png']) {
    const response = await uploadFile('release.' + extension, '# Markdown');
    assert.equal(response.status, 400, extension);
    assert.match((await response.json()).error, /仅支持导入 Markdown/u);
  }
  assert.equal((await uploadFile('invalid.md', Uint8Array.of(255))).status, 400);
  assert.equal((await uploadFile('oversize.md', 'a'.repeat(400_001))).status, 400);
  assert.deepEqual(knowledge.detail(other.id).documents, []);
  const markdown = '    console.log("example");\r\n\r\n发布回滚可参考内部试验清单。  \r\n';
  const upload = await uploadFile('release.MARKDOWN', markdown);
  assert.equal(upload.status, 201);
  const imported = await upload.json();
  assert.equal(imported.source, 'release.MARKDOWN');
  assert.equal(await readFile(knowledge.locate(other.id, 'document', imported.id).file, 'utf8'), markdown);
  const empty = await uploadFile('blank.md', '');
  assert.equal(empty.status, 201);
  assert.equal((await empty.json()).text, '');
  const { search } = await createKnowledgeBase(root);
  const request = { query: '发布回滚' };
  assert.deepEqual(search(request, { libraryIds: [] }).matches, []);
  assert.deepEqual(search(request, { libraryIds: [main.id] }).matches.map(item => item.documentId), [note.id]);
  assert.deepEqual(new Set(search(request).matches.map(item => item.documentId)), new Set([note.id, imported.id]));
  knowledge.saveDocument(main.id, note.id, { title: '值班须知', text: '请检查备份。' });
  assert.deepEqual(search(request, { libraryIds: [main.id] }).matches, []);
  assert.equal(search({ query: '备份' }).matches[0].documentId, note.id);
  knowledge.removeLibrary(other.id);
  assert.deepEqual(search(request).matches, []);
  knowledge.removeDocument(main.id, note.id);
  assert.deepEqual(search({ query: '备份' }).matches, []);
});

test('knowledge tools separate administrator writes and manual library deletion', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-knowledge-admin-'));
  const knowledge = await createKnowledgeBase(root);
  const service = await createWorkerService({ dataRoot: root, knowledge, models: { list: async () => [] } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const administrator = service.listWorkers().find(worker => worker.id === knowledgeAdministratorId);
  assert.equal(administrator.name, '知识库管理员');
  assert.equal(administrator.builtin, true);
  await assert.rejects(service.saveWorker(administrator.id, {}), { status: 403 });
  await assert.rejects(service.saveSessionWorker('session-1', administrator.id, root, {}), { status: 403 });
  await assert.rejects(service.removeWorker(administrator.id), { status: 403 });

  const manage = input => managePersonalKnowledge(knowledge, input);
  const { id: libraryId } = manage({ action: 'create_library', name: '测试资料' });
  const { id: folderId } = manage({ action: 'create_folder', libraryId, name: '项目' });
  const { id: documentId } = manage({ action: 'create_note', libraryId, folderId, title: '记录', text: '进展标记' });
  manage({ action: 'edit_note', libraryId, documentId, title: '进展记录' });
  const note = readPersonalKnowledge(knowledge, { action: 'read_note', libraryId, documentId });
  assert.equal(note.text, '进展标记');
  assert.equal(note.folderId, folderId);
  assert.equal(note.title, '进展记录');
  assert.throws(() => manage({ action: 'delete_library', libraryId }));
  assert.equal(knowledge.list().length, 1);
});

test('upgraded libraries preserve Markdown and grant retrieval by project', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-knowledge-tree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'knowledge'));
  const main = { id: '00000000-0000-4000-8000-000000000001', name: '发布记录' };
  const other = { id: '00000000-0000-4000-8000-000000000002', name: '其他资料' };
  const note = { id: '00000000-0000-4000-8000-000000000003' };
  const db = new DatabaseSync(join(root, 'knowledge', 'library.sqlite'));
  db.exec(`
    CREATE TABLE knowledge_libraries (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE knowledge_documents (
      id TEXT PRIMARY KEY, library_id TEXT NOT NULL REFERENCES knowledge_libraries(id) ON DELETE CASCADE,
      title TEXT NOT NULL, source TEXT, text TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  for (const library of [main, other]) {
    db.prepare('INSERT INTO knowledge_libraries VALUES (?, ?, ?)').run(library.id, library.name, new Date().toISOString());
  }
  db.prepare('INSERT INTO knowledge_documents VALUES (?, ?, ?, ?, ?, ?)')
    .run(note.id, main.id, '原笔记', '旧资料.pdf', '原来的发布记录', new Date().toISOString());
  db.close();

  const knowledge = await createKnowledgeBase(root);
  assert.equal(knowledge.detail(main.id).description, undefined);
  knowledge.saveLibrary(main.id, { name: main.name, description: '  可搜索的发布资料  ' });
  knowledge.saveLibrary(main.id, { name: main.name });
  assert.equal(knowledge.list().find(library => library.id === main.id).description, '可搜索的发布资料');
  assert.equal(knowledge.detail(main.id).documents[0].folderId, null);
  assert.equal(knowledge.document(main.id, note.id).source, '旧资料.pdf');
  const migrated = join(knowledgeFilesRoot(root), main.name, '原笔记.md');
  assert.equal(await readFile(migrated, 'utf8'), '原来的发布记录');
  const restarted = await createKnowledgeBase(root);
  assert.equal(restarted.detail(main.id).description, '可搜索的发布资料');
  assert.throws(() => restarted.saveLibrary(main.id, { name: main.name, description: '#'.repeat(301) }), { status: 400 });
  restarted.saveLibrary(main.id, { name: main.name, description: '' });
  assert.equal(knowledge.detail(main.id).description, undefined);
  assert.equal(restarted.locate(main.id, 'document', note.id).file, migrated);
  assert.equal(knowledge.search({ query: '发布记录' }).matches[0].documentId, note.id);
  const parent = knowledge.saveFolder(main.id, undefined, { name: '发布' });
  const child = knowledge.saveFolder(main.id, undefined, { name: '复核', parentId: parent.id });
  assert.throws(() => knowledge.saveFolder(other.id, undefined, { name: '越界', parentId: parent.id }), { status: 404 });
  const markdown = '    console.log("烟雾测试");\n\n';
  knowledge.saveDocument(main.id, note.id, { title: '复核笔记', text: markdown, folderId: child.id });
  assert.equal(knowledge.document(main.id, note.id).text, markdown);

  const project = { id: 'project-one', path: root, title: 'Project one' };
  const workspaceRegistry = { list: () => [project], get: id => id === project.id ? project : undefined };
  const service = await createWorkerService({ dataRoot: root, knowledge, workspaceRegistry, models: { list: async () => [] } });
  try {
    const request = (id, method, body) => handleWorkerRequest(service,
      new Request(`https://test.local/api/worker/knowledge/${id}/access`, {
        method, headers: { 'x-workpai-worker': '1', 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      }));
    assert.equal((await request(main.id, 'PUT', { projectIds: ['missing-project'] })).status, 404);
    for (const id of [main.id, other.id]) assert.equal((await request(id, 'PUT', { projectIds: [project.id] })).status, 200);
    assert.deepEqual((await (await request(main.id, 'GET')).json()).projects,
      [{ id: project.id, name: project.title, selected: true }]);
    await request(main.id, 'PUT', { projectIds: [] });
    assert.equal((await (await request(main.id, 'GET')).json()).projects[0].selected, false);
    assert.equal((await (await request(other.id, 'GET')).json()).projects[0].selected, true);
    assert.deepEqual(knowledge.detail(main.id).folders.map(({ id }) => id).sort(), [parent.id, child.id].sort());
    knowledge.removeFolder(main.id, parent.id);
    assert.deepEqual(await readdir(join(knowledgeFilesRoot(root), main.name)), []);
    assert.deepEqual(knowledge.detail(main.id).folders, []);
    assert.deepEqual(knowledge.detail(main.id).documents, []);
    assert.deepEqual(knowledge.search({ query: '烟雾测试' }).matches, []);
  } finally {
    await service.close();
  }
});

test('startup resumes a committed note write after a filesystem interruption', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-knowledge-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const knowledge = await createKnowledgeBase(root);
  const library = knowledge.saveLibrary(undefined, { name: '项目笔记' });
  const note = knowledge.saveDocument(library.id, undefined, { title: '旧名称', text: '原正文' });
  const { directory, file: previous } = knowledge.locate(library.id, 'document', note.id);
  const file = join(directory, '新名称.md');
  const db = new DatabaseSync(join(root, 'knowledge', 'library.sqlite'));
  try {
    db.exec('BEGIN');
    db.prepare('UPDATE knowledge_documents SET title = ?, disk_name = ?, text = ? WHERE id = ?')
      .run('新名称', '新名称.md', '中断前已保存的正文', note.id);
    const pending = db.prepare('INSERT INTO knowledge_file_operations (operation) VALUES (?)');
    pending.run(JSON.stringify({ action: 'move', from: previous, path: file, directory: false }));
    pending.run(JSON.stringify({ action: 'write', path: file, directory: false, documentId: note.id }));
    db.exec('COMMIT');
    // The process could have finished the physical move just before it stopped.
    await rename(previous, file);
    const resumed = await createKnowledgeBase(root);
    assert.equal(resumed.document(library.id, note.id).text, '中断前已保存的正文');
    assert.equal(resumed.locate(library.id, 'document', note.id).file, file);
    assert.equal(db.prepare('SELECT COUNT(*) AS pending FROM knowledge_file_operations').get().pending, 0);
    assert.equal(db.prepare('SELECT text FROM knowledge_documents WHERE id = ?').get(note.id).text, '');
    assert.deepEqual(await readdir(directory), ['新名称.md']);
  } finally {
    db.close();
  }
});

test('knowledge folders contain the live notes and keep rename, search, deletion and file selection in sync', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-knowledge-folder-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const knowledge = await createKnowledgeBase(root);
  const library = knowledge.saveLibrary(undefined, { name: '设计资料' });
  const other = knowledge.saveLibrary(undefined, { name: '另一知识库' });
  const folder = knowledge.saveFolder(library.id, undefined, { name: '../CON' });
  const child = knowledge.saveFolder(library.id, undefined, { name: 'AUX', parentId: folder.id });
  knowledge.saveDocument(library.id, undefined, { title: 'Readme', text: '第一份', folderId: child.id });
  const note = knowledge.saveDocument(library.id, undefined, { title: 'readme', text: '# 原文\r\n\r\n正文\r\n', folderId: child.id });
  knowledge.saveDocument(library.id, undefined, { title: '根笔记', text: '根目录正文' });
  knowledge.saveDocument(other.id, undefined, { title: '其他笔记', text: '其他正文' });

  const opened = knowledge.locate(library.id, 'document', note.id);
  assert.equal(dirname(opened.file), opened.directory);
  assert.deepEqual((await readdir(opened.directory)).sort(), ['Readme.md', 'readme (2).md']);
  assert.equal(await readFile(opened.file, 'utf8'), note.text);
  const actualRoot = knowledge.locate(library.id, 'root', null);
  assert.equal(actualRoot.directory, join(knowledgeFilesRoot(root), '设计资料'));
  assert.deepEqual((await readdir(actualRoot.directory)).sort(), ['.._CON', '根笔记.md']);
  assert.equal(await readFile(join(actualRoot.directory, '.._CON', '_AUX', 'readme (2).md'), 'utf8'), note.text);
  const actualFolder = knowledge.locate(library.id, 'folder', folder.id);
  assert.deepEqual(await readdir(actualFolder.directory), ['_AUX']);
  await writeFile(opened.file, '外部编辑保留的内容 ZEALOTMARKER');
  assert.equal(knowledge.document(library.id, note.id).text, '外部编辑保留的内容 ZEALOTMARKER');
  assert.equal(knowledge.search({ query: 'ZEALOTMARKER' }).matches[0].documentId, note.id);
  knowledge.saveLibrary(library.id, { name: '新资料库' });
  knowledge.saveFolder(library.id, folder.id, { name: '重命名目录' });
  knowledge.saveDocument(library.id, note.id, { title: 'Moved', folderId: null, text: knowledge.document(library.id, note.id).text });
  assert.equal(knowledge.locate(library.id, 'document', note.id).file, join(knowledgeFilesRoot(root), '新资料库', 'Moved.md'));
  await assert.rejects(readFile(opened.file), { code: 'ENOENT' });
  assert.equal((await prepareKnowledgeFolder(knowledge, new URLSearchParams({
    library: other.id, kind: 'document', id: note.id,
  }))).status, 404);
  assert.equal((await prepareKnowledgeFolder(knowledge, new URLSearchParams({
    library: library.id, kind: 'folder', id: '../outside',
  }))).status, 400);
  knowledge.removeLibrary(library.id);
  assert.deepEqual(await readdir(knowledgeFilesRoot(root)), ['另一知识库']);
});
