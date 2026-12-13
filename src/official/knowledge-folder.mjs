import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { WorkerError } from './worker/errors.mjs';

export const knowledgeFilesRoot = dataRoot => join(dataRoot, 'knowledge', 'libraries');

function filename(label) {
  const name = Array.from(label.trim().replace(/[<>:"/\\|?*\p{Cc}]/gu, '_'))
    .slice(0, 80).join('').replace(/[ .]+$/u, '');
  if (!name) return '未命名';
  return /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/iu.test(name) ? '_' + name : name;
}

export function knowledgeFileStat(root, path, directory) {
  const location = relative(root, path);
  const parts = location ? location.split(sep) : [];
  if (isAbsolute(location) || parts[0] === '..' || (!parts.length && !directory)) {
    throw new WorkerError('知识库文件路径无效。');
  }
  let target = root;
  for (const part of ['', ...parts.slice(0, -1)]) {
    target = join(target, part);
    if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
      throw new WorkerError('找不到知识库文件夹，或该位置不是普通目录。', 404);
    }
  }
  const entry = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (entry && !(directory ? entry.isDirectory() : entry.isFile())) {
    throw new WorkerError('知识库条目的磁盘类型不符。', 409);
  }
  return entry;
}

export function allocateKnowledgeName(directory, label, extension, previous, planned = []) {
  const names = new Set([...planned, ...readdirIfPresent(directory)]
    .filter(name => name !== previous).map(name => name.toUpperCase()));
  const stem = filename(label);
  let candidate = stem + extension;
  for (let index = 2; names.has(candidate.toUpperCase()); index++) candidate = `${stem} (${index})${extension}`;
  return candidate;
}

function readdirIfPresent(directory) {
  try { return readdirSync(directory); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export const knowledgeFileVersion = stat => `${stat.mtimeNs}:${stat.size}`;

export function queueKnowledgeFileOperation(db, operation) {
  db.prepare('INSERT INTO knowledge_file_operations (operation) VALUES (?)').run(JSON.stringify(operation));
}

export function applyKnowledgeFileOperations(db, root) {
  for (const row of db.prepare('SELECT id, operation FROM knowledge_file_operations ORDER BY id').all()) {
    const { action, path, from, directory, documentId } = JSON.parse(row.operation);
    const entry = knowledgeFileStat(root, path, directory);
    if (action === 'mkdir' && !entry) mkdirSync(path);
    if (action === 'move') {
      const source = knowledgeFileStat(root, from, directory);
      if (source) {
        if (entry && path.toUpperCase() !== from.toUpperCase()) throw new WorkerError('知识库目标路径已存在。', 409);
        renameSync(from, path);
      } else if (!entry) throw new WorkerError('找不到要移动的知识库条目。', 404);
    }
    if (action === 'write') {
      const staging = join(dirname(path), '.workpai-write-' + documentId);
      const body = db.prepare('SELECT text FROM knowledge_documents WHERE id = ?').get(documentId).text;
      rmSync(staging, { force: true });
      writeFileSync(staging, body, { flag: 'wx', flush: true });
      renameSync(staging, path);
      db.prepare("UPDATE knowledge_documents SET indexed_file = ?, text = '' WHERE id = ?")
        .run(knowledgeFileVersion(knowledgeFileStat(root, path, false)), documentId);
    }
    if (action === 'remove' && entry) rmSync(path, { recursive: directory, force: true });
    db.prepare('DELETE FROM knowledge_file_operations WHERE id = ?').run(row.id);
  }
}

export function prepareKnowledgeFolder(knowledge, searchParams) {
  const library = searchParams.get('library');
  const kind = searchParams.get('kind');
  const id = searchParams.get('id');
  const validId = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
  if (!validId(library) || !['root', 'folder', 'document'].includes(kind) || (kind === 'root' ? id !== null : !validId(id))) {
    return Response.json({ error: '知识库文件夹请求无效。' }, { status: 400 });
  }
  try {
    return Response.json(knowledge.locate(library, kind, id));
  } catch (error) {
    if (error instanceof WorkerError) return Response.json({ error: error.message }, { status: error.status });
    return Response.json({ error: '无法定位知识库文件夹。' }, { status: 500 });
  }
}
