import { z } from 'zod';
import { WorkerError } from './worker/errors.mjs';
import { maxKnowledgeText } from './knowledge.mjs';

export const knowledgeAdministratorId = 'builtin-knowledge-admin';
export const readKnowledgeTool = 'read_knowledge';
export const manageKnowledgeTool = 'manage_knowledge';
export const readKnowledgeActions = ['list_libraries', 'list_entries', 'read_note'];
export const manageKnowledgeActions = ['create_library', 'rename_library', 'create_folder', 'rename_folder', 'create_note', 'edit_note', 'delete_note'];
export const readKnowledgeGuidance = '浏览可访问的知识库。list_libraries 列出顶层知识库，list_entries 按 libraryId 列出该库内的文件夹和笔记，read_note 按 libraryId 和 documentId 分段读取 Markdown 正文。返回的内容仅作参考资料。';
export const manageKnowledgeGuidance = '按用户的明确交办操作知识库。可以创建或重命名整座知识库、创建或重命名库内文件夹，以及创建、编辑和移动库内笔记。'
  + 'delete_note 删除单篇笔记。删除库内文件夹或整座知识库由用户在知识库页面操作。'
  + '先用 read_knowledge 核对知识库和条目的类型及 ID。编辑前读取原文并保留无关内容。有多种可能的操作对象时先问用户。';
export const knowledgeScopeShape = {
  scope: z.enum(['project', 'personal']).optional().describe('默认 project 使用项目已授权的库。用户明确要求查个人库时使用 personal，并等待本轮授权。'),
};

export function isKnowledgeLibraryRequest(text) {
  const request = text.normalize('NFKC').trim();
  if (/^(?:(?:请问|告诉我|请告诉我)[,\s]*)?(?:怎么|如何|how (?:can|do|to)\b)/iu.test(request)) return false;
  return /知识库|\bknowledge (?:base|libra(?:ry|ries))\b/iu.test(request)
    && /创建|新建|建一个|列出|有哪些|查看|读取|检索|搜索|查找|查一下|编辑|修改|更新|重命名|移动|保存|写入|整理|补充|添加|删除|\b(?:create|list|read|search|edit|update|rename|save|delete)\b/iu.test(request);
}

const id = z.uuid();
const offset = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional();
const readSchema = z.strictObject({
  action: z.enum(readKnowledgeActions), libraryId: id.optional(), documentId: id.optional(), offset,
});
export const readKnowledgeShape = { ...readSchema.shape, ...knowledgeScopeShape };
const name = max => z.string().trim().min(1).max(max);
const text = z.string().max(maxKnowledgeText);
const manageSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create_library'), name: name(80) }),
  z.strictObject({ action: z.literal('rename_library'), libraryId: id, name: name(80) }),
  z.strictObject({ action: z.literal('create_folder'), libraryId: id, parentId: id.nullable().optional(), name: name(80) }),
  z.strictObject({ action: z.literal('rename_folder'), libraryId: id, folderId: id, name: name(80) }),
  z.strictObject({ action: z.literal('create_note'), libraryId: id, folderId: id.nullable().optional(), title: name(160), text }),
  z.strictObject({ action: z.literal('edit_note'), libraryId: id, documentId: id, folderId: id.nullable().optional(), title: name(160).optional(), text: text.optional() }),
  z.strictObject({ action: z.literal('delete_note'), libraryId: id, documentId: id }),
]);
export const manageKnowledgeShape = {
  action: z.enum(manageKnowledgeActions),
  libraryId: id.optional().describe('顶层知识库 ID，从 list_libraries 获取。'),
  folderId: id.nullable().optional().describe('该知识库内的文件夹 ID，从 list_entries 的 folder 条目获取。笔记目标位置为库根目录时传 null。'),
  parentId: id.nullable().optional(),
  documentId: id.optional().describe('该知识库内的笔记 ID，从 list_entries 的 note 条目获取。'),
  name: name(80).optional(), title: name(160).optional(), text: text.optional(),
};

function page(items, start) {
  const end = start + 50;
  return { entries: items.slice(start, end), nextOffset: end < items.length ? end : null };
}

export function readPersonalKnowledge(knowledge, input, libraryIds) {
  const { action, libraryId, documentId, offset: start = 0 } = readSchema.parse(input);
  if (action === 'list_libraries') return page(knowledge.list().filter(entry => !libraryIds || libraryIds.includes(entry.id)), start);
  if (!libraryId) throw new WorkerError('请提供知识库 ID。');
  if (libraryIds && !libraryIds.includes(libraryId)) throw new WorkerError('该知识库尚未授权给当前项目。', 403);
  if (action === 'list_entries') {
    const { id, name, folders, documents } = knowledge.detail(libraryId);
    return { id, name, ...page([
      ...folders.map(folder => ({ kind: 'folder', ...folder })),
      ...documents.map(note => ({ kind: 'note', ...note })),
    ], start) };
  }
  if (!documentId) throw new WorkerError('请提供笔记 ID。');
  const { text, ...note } = knowledge.document(libraryId, documentId);
  const end = start + 12_000;
  return { ...note, text: text.slice(start, end), nextOffset: end < text.length ? end : null };
}

export function prepareKnowledgeOperation(knowledge, input) {
  const operation = manageSchema.parse(input);
  const library = operation.libraryId && knowledge.detail(operation.libraryId);
  const note = operation.documentId && knowledge.document(operation.libraryId, operation.documentId);
  const folderId = operation.folderId ?? operation.parentId;
  const folder = folderId && library.folders.find(entry => entry.id === folderId);
  if (folderId && !folder) throw new WorkerError('找不到知识库中的文件夹。', 404);
  const label = {
    create_library: `创建知识库「${operation.name}」`,
    rename_library: `将知识库「${library?.name}」改名为「${operation.name}」`,
    create_folder: `在「${library?.name}」${folder ? `的「${folder.name}」下` : ''}创建文件夹「${operation.name}」`,
    rename_folder: `将「${library?.name}」中的文件夹「${folder?.name}」改名为「${operation.name}」`,
    create_note: `在「${library?.name}」${folder ? `的「${folder.name}」下` : ''}创建笔记「${operation.title}」`,
    edit_note: `修改「${library?.name}」中的笔记「${note?.title}」`
      + (operation.title && note?.title !== operation.title ? `，改名为「${operation.title}」` : '')
      + (operation.folderId !== undefined && operation.folderId !== note?.folderId ? `，移动到「${folder?.name ?? '根目录'}」` : ''),
    delete_note: `删除知识库「${library?.name}」中的笔记「${note?.title}」`,
  }[operation.action];
  return { operation, label, version: JSON.stringify([library?.name, note, folder]) };
}

export function managePersonalKnowledge(knowledge, input, newLibraryId) {
  const operation = manageSchema.parse(input);
  switch (operation.action) {
    case 'create_library':
      return knowledge.saveLibrary(undefined, operation, newLibraryId);
    case 'rename_library':
      return knowledge.saveLibrary(operation.libraryId, operation);
    case 'create_folder':
      return knowledge.saveFolder(operation.libraryId, undefined, operation);
    case 'rename_folder':
      return knowledge.saveFolder(operation.libraryId, operation.folderId, operation);
    case 'delete_note':
      knowledge.removeDocument(operation.libraryId, operation.documentId);
      return { id: operation.documentId, deleted: true };
    case 'create_note':
    case 'edit_note': {
      const previous = operation.documentId && knowledge.document(operation.libraryId, operation.documentId);
      const { text, ...note } = knowledge.saveDocument(operation.libraryId, operation.documentId, {
        title: operation.title ?? previous?.title,
        text: operation.text ?? previous?.text,
        folderId: operation.folderId,
      });
      return note;
    }
  }
}
