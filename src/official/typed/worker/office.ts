import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { copyFile, lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, extname, relative, sep } from 'node:path';
import type { AttachmentStore, ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment';
import { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_IMAGES_PER_MESSAGE, DEFAULT_MAX_MESSAGE_IMAGE_BYTES } from '@deepseek-ai/dsh-attachment-local';
import {
  OfficeSourceKey, type OfficeFileResult, type OfficeImageInputExtension, type OfficeImagesResult,
  type OfficeKit, type OfficeKitSource,
} from '@deepseek-ai/dsh-office-kit';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { WorkerAccess } from './access.js';
import { retryWindowsOffice } from './office-fallback.js';
import { workspacePath } from './workspace-path.js';

const filePath = z.string().min(1).max(4096);
const input = { input: filePath };
const formats = ['pdf', 'docx', 'odt', 'txt', 'xlsx', 'ods', 'csv', 'pptx', 'odp'] as const;
const position = z.string().min(1).max(160).optional();
const imageTypes = new Map<string, ImageMediaType>([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.gif', 'image/gif'],
]);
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
    description: 'Present existing workspace files as clickable deliverables in this worker reply. Supported images also appear as inline previews. Provide actual files, with paths relative to the workspace and an optional short description for each.',
    schema: z.strictObject({ files: z.array(z.strictObject({ path: filePath, description: position })).min(1).max(8) }),
  },
};

export type OfficeName = keyof typeof officeTools;
export type OfficeInputs = { [K in OfficeName]: z.infer<typeof officeTools[K]['schema']> };
export type PresentedFile = OfficeInputs['present']['files'][number];

type DeliveryFile = PresentedFile & {
  preview?: { mediaType: ImageMediaType; source: Awaited<ReturnType<typeof workspaceSource>> };
};
type PreviewStore = Pick<AttachmentStore, 'saveImage'> & { imageLimits?: Partial<ImageAttachmentLimits> };
export interface OfficeContext {
  kit?: Pick<OfficeKit, 'renderImages' | 'convertTo' | 'recalculate'>;
  previewImages?: boolean;
  addFiles(files: DeliveryFile[]): void;
}
interface OfficeOptions {
  officeKit?: OfficeContext['kit'];
  access: WorkerAccess;
  acceptsImages?: boolean;
  presentFiles?: boolean;
}

export function officeToolNames({ officeKit, access, acceptsImages, presentFiles }: OfficeOptions): OfficeName[] {
  const names: OfficeName[] = [];
  if (officeKit && acceptsImages) names.push('office_render');
  if (officeKit && ['workspace-write', 'full-access'].includes(access)) names.push('office_convert', 'office_recalculate');
  if (presentFiles) names.push('present');
  return names;
}

async function workspaceDeliverables(
  workspace: string, files: readonly PresentedFile[], signal: AbortSignal, previewImages?: boolean,
) {
  if (await realpath(workspace) !== workspace) throw new Error('工作区已移动，请重新打开。');
  return Promise.all(files.map(async ({ path, description }) => {
    signal.throwIfAborted();
    const target = await workspacePath(workspace, path, { directory: false });
    const local = target && relative(workspace, target).split(sep).join('/');
    if (!target || !local || /[\p{Cc}\p{Cf}]/u.test(local)) throw new Error(`交付文件不存在或超出工作区：${JSON.stringify(path)}`);
    const file: DeliveryFile = { path: local, ...(description && { description: description.replace(/[\p{Cc}\p{Cf}]/gu, ' ') }) };
    const mediaType = previewImages && imageTypes.get(extname(local).toLowerCase());
    if (mediaType) {
      try {
        file.preview = { mediaType, source: await workspaceSource(workspace, target) };
      } catch { signal.throwIfAborted(); } // A preview is optional. Keep the original file card.
    }
    return file;
  }));
}

// Keep authorized readers local to this turn. Only plain file descriptors and
// DSH attachment references may cross into the chat transcript.
export function createWorkerDelivery(store?: PreviewStore | false) {
  const attachments = store || undefined;
  const presented = new Map<string, DeliveryFile>();
  return {
    previewImages: Boolean(attachments?.saveImage),
    addFiles(files: readonly DeliveryFile[]) {
      for (const file of files) presented.set(process.platform === 'win32' ? file.path.toLowerCase() : file.path, file);
    },
    async settle(complete: boolean, selected: readonly ImageAttachmentRef[] = [], signal: AbortSignal) {
      const files = [...presented.values()];
      presented.clear();
      if (!complete) return;
      const presentedFiles: PresentedFile[] = [];
      const images = new Map<ImageAttachmentRef['attachmentId'], ImageAttachmentRef>();
      for (const ref of selected) if (!images.has(ref.attachmentId)) images.set(ref.attachmentId, ref);
      const { maxImageBytes = DEFAULT_MAX_IMAGE_BYTES, maxImagesPerMessage = DEFAULT_MAX_IMAGES_PER_MESSAGE,
        maxMessageImageBytes = DEFAULT_MAX_MESSAGE_IMAGE_BYTES } = attachments?.imageLimits ?? {};
      let remaining = maxMessageImageBytes;
      for (const ref of images.values()) remaining -= ref.bytes ?? 0;
      let slots = maxImagesPerMessage - images.size;
      for (const { preview, ...file } of files) {
        presentedFiles.push(file);
        if (!attachments || !preview || slots <= 0 || preview.source.bytes > Math.min(remaining, maxImageBytes)) continue;
        // Bound decoding work, including failed attempts. Explicit selections
        // keep their position and name even when the file contains the same image.
        slots--;
        remaining -= preview.source.bytes;
        try {
          const { bytes } = await preview.source.read(signal, maxImageBytes);
          signal.throwIfAborted();
          const ref = await attachments.saveImage({ data: bytes, mediaType: preview.mediaType, name: basename(file.path) });
          signal.throwIfAborted();
          if (images.has(ref.attachmentId)) continue;
          const extra = Math.max(0, (ref.bytes ?? bytes.length) - bytes.length);
          if (extra > remaining) continue;
          remaining -= extra;
          images.set(ref.attachmentId, ref);
        } catch { signal.throwIfAborted(); } // Changed, malformed or unsupported images remain downloadable.
      }
      return {
        ...(presentedFiles.length && { presentedFiles }),
        ...(images.size && { replyImages: [...images.values()] }),
      };
    },
  };
}

function ok(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

const versionOf = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');

async function workspaceSource(workspace: string, path: string) {
  const initial = await lstat(path, { bigint: true });
  const version = versionOf(initial);
  async function authorizedRead(readSignal: AbortSignal, maxBytes: number, metadataOnly = false) {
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
  return { key: OfficeSourceKey(path), version, bytes: Number(initial.size), read: authorizedRead } satisfies OfficeKitSource;
}

const imageInputs = z.enum(['doc', 'docx', 'odt', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp', 'pdf']);
const documentInputs = imageInputs.exclude(['pdf']);
const workbookInputs = imageInputs.extract(['xls', 'xlsx', 'ods']);

async function officeSource<T extends OfficeImageInputExtension>(
  workspace: string, input: string, signal: AbortSignal, supported: z.ZodType<T>,
) {
  if (await realpath(workspace) !== workspace) throw new Error('工作区已移动，请重新打开。');
  const path = await workspacePath(workspace, input, { directory: false });
  if (!path) throw new Error('请选择工作区内的普通 Office 或 PDF 文件。');
  const { data: extension } = supported.safeParse(extname(path).slice(1).toLowerCase());
  if (!extension) throw new Error('此 Office 工具不支持该输入格式。');
  const source = await workspaceSource(workspace, path);
  await source.read(signal, 1, true);
  return { source, extension };
}

type OfficeCall = { [K in OfficeName]: [name: K, args: OfficeInputs[K]] }[OfficeName];
interface RunContext extends Partial<OfficeContext> {
  workspace: string;
  signal: AbortSignal;
  beforeMutation?(path: string): Promise<void> | void;
}
type WithServices<Keys extends keyof RunContext> = RunContext & Required<Pick<RunContext, Keys>>;
type OfficeRunContext<K extends OfficeName> = K extends 'present' ? WithServices<'addFiles'>
  : K extends 'office_render' ? WithServices<'kit'> : WithServices<'beforeMutation' | 'addFiles' | 'kit'>;

export function runOfficeTool<K extends OfficeName>(
  name: K, args: OfficeInputs[NoInfer<K>], context: OfficeRunContext<NoInfer<K>>,
): Promise<CallToolResult>;
export async function runOfficeTool(...[name, args, context]: [...OfficeCall, RunContext]): Promise<CallToolResult> {
  const { workspace, kit, signal, beforeMutation, addFiles, previewImages } = context;
  if (name === 'present') {
    if (!addFiles) throw new Error('未启用文件交付。');
    const files = await workspaceDeliverables(workspace, args.files, signal, previewImages);
    signal.throwIfAborted();
    addFiles(files);
    return ok(`Presented: ${files.map(file => file.path).join(', ')}`);
  }
  if (!kit) throw new Error('Office 工具不可用。');
  if (name === 'office_render') {
    const { input, pages, sheet, range } = args;
    const request = { ...await officeSource(workspace, input, signal, imageInputs), pages, sheet, range,
      maxImages: 4, maxPixels: 4_194_304, maxDimension: 4096, maxBytes: 4 * 1024 * 1024 };
    const render = (result: Pick<OfficeImagesResult, 'images' | 'missingFonts'>) => {
      signal.throwIfAborted();
      const response = ok(`Rendered ${result.images.length} image(s) from ${input}.`);
      for (const { png, page, sheet: title, range: area } of result.images) {
        response.content.push({ type: 'text', text: page ? `Page ${page}` : [title, area].filter(Boolean).join(' ') },
          { type: 'image', data: Buffer.from(png).toString('base64'), mimeType: 'image/png' });
      }
      if (result.missingFonts?.length) response.content.push({ type: 'text', text: `Substituted fonts: ${result.missingFonts.join(', ')}` });
      return response;
    };
    let result;
    try {
      result = await kit.renderImages(request, signal);
    } catch (error) {
      return retryWindowsOffice('renderImages', request, signal, error, render);
    }
    return render(result);
  }

  if (!beforeMutation || !addFiles) throw new Error('未启用工作区文件写入和交付。');
  const { input, output: filename, format } = args;
  const job = name === 'office_convert'
    ? { operation: 'convertTo' as const, request: { ...await officeSource(workspace, input, signal, documentInputs),
      format: args.format, sheet: args.sheet } }
    : { operation: 'recalculate' as const, request: { ...await officeSource(workspace, input, signal, workbookInputs),
      format: args.format, sheet: undefined } };
  async function destination() {
    const target = await workspacePath(workspace, filename, { directory: false, create: true, writing: true });
    if (!target || /[\p{Cc}\p{Cf}]/u.test(target) || extname(target).toLowerCase() !== `.${format}`
      || await realpath(dirname(target)) !== dirname(target)) {
      throw new Error('输出须位于工作区的已存在目录，且扩展名须与所选格式一致。');
    }
    const existing = await lstat(target).catch((error: unknown) => {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
    });
    if (existing) throw new Error('输出文件已存在，请换一个文件名。');
    return target;
  }
  const target = await destination();
  const output = { owner: `worker-office-${randomUUID()}`, name: `output.${format}` };
  const save = async (result: Pick<OfficeFileResult, 'path' | 'missingFonts'>) => {
    await beforeMutation(target);
    if (await destination() !== target) throw new Error('输出路径已变更。');
    signal.throwIfAborted();
    await copyFile(result.path, target, constants.COPYFILE_EXCL);
    const files = await workspaceDeliverables(workspace, [{ path: target }], signal);
    addFiles(files);
    return ok(`Saved and presented ${files[0].path}.` + (result.missingFonts?.length ? ` Substituted fonts: ${result.missingFonts.join(', ')}` : ''));
  };

  let result;
  if (job.operation === 'convertTo') {
    const request = { ...job.request, output };
    try {
      result = await kit.convertTo(request, signal);
    } catch (error) {
      return retryWindowsOffice('convertTo', request, signal, error, save);
    }
  } else {
    const request = { ...job.request, output };
    try {
      result = await kit.recalculate(request, signal);
    } catch (error) {
      return retryWindowsOffice('recalculate', request, signal, error, save);
    }
  }
  return save(result);
}
