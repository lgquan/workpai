import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, open, realpath } from 'node:fs/promises';
import { dirname, extname, relative, sep } from 'node:path';
import { z } from 'zod';
import { workspacePath } from './workspace-path.mjs';
import { retryWindowsOffice } from './office-fallback.mjs';

const filePath = z.string().min(1).max(4096);
const input = { input: filePath };
const formats = ['pdf', 'docx', 'odt', 'txt', 'xlsx', 'ods', 'csv', 'pptx', 'odp'];
const position = z.string().min(1).max(160).optional();
export const officeTools = {
  office_render: {
    description: 'Inspect selected pages or slides of a workspace document as images. For a spreadsheet specify a sheet and optional A1 range. Omit pages and sheet for a small document.',
    schema: z.strictObject({ ...input, pages: z.array(z.number().int().min(1)).min(1).max(4).optional(), sheet: position, range: position }),
  },
  office_convert: {
    description: 'Convert a workspace Office document to a new workspace file and deliver it in the chat. Provide a new output path ending in the chosen format. For CSV from a workbook with several sheets, specify the sheet name.',
    schema: z.strictObject({ ...input, output: filePath, format: z.enum(formats), sheet: position }),
  },
  office_recalculate: {
    description: 'Recalculate workbook formulas and save a new XLSX or ODS file in the workspace. The new file is delivered in the chat. The input workbook is preserved.',
    schema: z.strictObject({ ...input, output: filePath, format: z.enum(['xlsx', 'ods']) }),
  },
  present: {
    description: 'Present existing workspace files as clickable deliverables in this worker reply. Provide actual files, with paths relative to the workspace and an optional short description for each.',
    schema: z.strictObject({ files: z.array(z.strictObject({ path: filePath, description: position })).min(1).max(8) }),
  },
};

export function officeToolNames({ officeKit, access, acceptsImages, presentFiles }) {
  return [
    ...(officeKit && acceptsImages ? ['office_render'] : []),
    ...(officeKit && ['workspace-write', 'full-access'].includes(access) ? ['office_convert', 'office_recalculate'] : []),
    ...(presentFiles ? ['present'] : []),
  ];
}

async function workspaceDeliverables(workspace, files, signal) {
  if (await realpath(workspace) !== workspace) throw new Error('工作区已移动，请重新打开。');
  return Promise.all(files.map(async ({ path, description }) => {
    signal.throwIfAborted();
    const target = await workspacePath(workspace, path, { directory: false });
    const local = target && relative(workspace, target).split(sep).join('/');
    if (!local || /[\p{Cc}\p{Cf}]/u.test(local)) throw new Error(`交付文件不存在或超出工作区：${JSON.stringify(path)}`);
    return { path: local,
      ...(description && { description: description.replace(/[\p{Cc}\p{Cf}]/gu, ' ') }) };
  }));
}

function ok(text) {
  return { content: [{ type: 'text', text }] };
}

const versionOf = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');

export async function runOfficeTool(name, args, { workspace, kit, signal, beforeMutation, addFiles }) {
  if (name === 'present') {
    const files = await workspaceDeliverables(workspace, args.files, signal);
    signal.throwIfAborted();
    addFiles(files);
    return ok(`Presented: ${files.map(file => file.path).join(', ')}`);
  }
  if (await realpath(workspace) !== workspace) throw new Error('工作区已移动，请重新打开。');
  const path = await workspacePath(workspace, args.input, { directory: false });
  if (!path) throw new Error('请选择工作区内的普通 Office 或 PDF 文件。');
  const extension = extname(path).slice(1).toLowerCase();
  const allowedExtensions = {
    office_render: /^(?:docx?|odt|xlsx?|ods|pptx?|odp|pdf)$/,
    office_convert: /^(?:docx?|odt|xlsx?|ods|pptx?|odp)$/,
    office_recalculate: /^(?:xlsx?|ods)$/,
  };
  if (!allowedExtensions[name].test(extension)) throw new Error('此 Office 工具不支持该输入格式。');
  const initial = await lstat(path, { bigint: true });
  const version = versionOf(initial);
  async function authorizedRead(readSignal, maxBytes, metadataOnly = false) {
    readSignal.throwIfAborted();
    if (await workspacePath(workspace, path, { directory: false }) !== path) throw new Error('Office 源文件授权已失效。');
    await using file = await open(path, 'r');
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n || versionOf(info) !== version || await realpath(path) !== path) {
      throw new Error('Office 源文件发生变化，请重新读取。');
    }
    if (!metadataOnly && info.size > BigInt(maxBytes)) throw new Error('Office 源文件超过转换大小限制。');
    const bytes = Buffer.alloc(metadataOnly ? 1 : Number(info.size));
    let length = 0;
    while (length < bytes.length) {
      readSignal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    readSignal.throwIfAborted();
    if ((!metadataOnly && length !== bytes.length) || versionOf(await file.stat({ bigint: true })) !== version) {
      throw new Error('Office 源文件发生变化，请重新读取。');
    }
    return { bytes: bytes.subarray(0, length), version };
  }
  await authorizedRead(signal, 1, true);
  const source = { key: path, version, bytes: Number(initial.size), read: authorizedRead };
  const { sheet, range, pages, format } = args;
  async function run(operation, options, consume) {
    const request = { source, extension, ...options };
    let result;
    try {
      result = await kit[operation](request, signal);
    } catch (error) {
      return retryWindowsOffice(operation, request, signal, error, consume);
    }
    return consume(result);
  }
  if (name === 'office_render') return run('renderImages', { pages, sheet, range,
    maxImages: 4, maxPixels: 4_194_304, maxDimension: 4096, maxBytes: 4 * 1024 * 1024 }, result => {
    signal.throwIfAborted();
    const response = ok(`Rendered ${result.images.length} image(s) from ${args.input}.`);
    for (const { png, page, sheet: title, range: area } of result.images) {
      response.content.push({ type: 'text', text: page ? `Page ${page}` : [title, area].filter(Boolean).join(' ') },
        { type: 'image', data: Buffer.from(png).toString('base64'), mimeType: 'image/png' });
    }
    if (result.missingFonts?.length) response.content.push({ type: 'text', text: `Substituted fonts: ${result.missingFonts.join(', ')}` });
    return response;
  });

  async function destination() {
    const target = await workspacePath(workspace, args.output, { directory: false, create: true, writing: true });
    if (!target || /[\p{Cc}\p{Cf}]/u.test(target) || extname(target).toLowerCase() !== `.${format}`
      || await realpath(dirname(target)) !== dirname(target)) {
      throw new Error('输出须位于工作区的已存在目录，且扩展名须与所选格式一致。');
    }
    if (await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; })) throw new Error('输出文件已存在，请换一个文件名。');
    return target;
  }
  const target = await destination();
  const output = { owner: `worker-office-${randomUUID()}`, name: `output.${format}` };
  return run(name === 'office_convert' ? 'convertTo' : 'recalculate', { format, sheet, output }, async result => {
    await beforeMutation(target);
    if (await destination() !== target) throw new Error('输出路径已变更。');
    signal.throwIfAborted();
    await copyFile(result.path, target, constants.COPYFILE_EXCL);
    const files = await workspaceDeliverables(workspace, [{ path: target }], signal);
    addFiles(files);
    return ok(`Saved and presented ${files[0].path}.` + (result.missingFonts?.length ? ` Substituted fonts: ${result.missingFonts.join(', ')}` : ''));
  });
}
