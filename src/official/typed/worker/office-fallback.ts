import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  OfficeConversionRequest, OfficeFileResult, OfficeImagesRequest, OfficeImagesResult, OfficeRecalculationRequest,
} from '@deepseek-ai/dsh-office-kit';
import type { Converter } from '@deepseek-ai/libreoffice-kit';

const maxInputBytes = 50 * 1024 * 1024;
const requireFromKit = createRequire(import.meta.resolve('@deepseek-ai/libreoffice-kit'));
let active = 0;

// The portable engine supplies only part of the provider's result metadata.
type Preview = Pick<OfficeImagesResult, 'images' | 'missingFonts'>;
type Output = Pick<OfficeFileResult, 'path' | 'missingFonts'>;
type RetryArgs<Operation, Request, Result, R> = [
  operation: Operation, request: Request, signal: AbortSignal, error: unknown, consume: (result: Result) => R | Promise<R>,
];
type Render<R> = RetryArgs<'renderImages', OfficeImagesRequest, Preview, R>;
type Convert<R> = RetryArgs<'convertTo', OfficeConversionRequest, Output, R>;
type Recalculate<R> = RetryArgs<'recalculate', OfficeRecalculationRequest, Output, R>;

function failed(error: unknown): error is { code: 'failed'; cause?: unknown } {
  return error !== null && (typeof error === 'object' || typeof error === 'function')
    && 'code' in error && error.code === 'failed';
}

export function retryWindowsOffice<R>(...args: Render<R>): Promise<R>;
export function retryWindowsOffice<R>(...args: Convert<R>): Promise<R>;
export function retryWindowsOffice<R>(...args: Recalculate<R>): Promise<R>;
export async function retryWindowsOffice<R>(
  ...[operation, request, signal, error, consume]: Render<R> | Convert<R> | Recalculate<R>
): Promise<R> {
  if (process.platform !== 'win32' || request.extension === 'pdf' || !failed(error) || !failed(error.cause)) throw error;
  signal.throwIfAborted();
  if (active >= 2) throw new Error('Office 转换繁忙，请稍后重试。');
  active++;
  let converter: Converter | undefined;
  let directory: string | undefined;
  try {
    const { bytes } = await request.source.read(signal, maxInputBytes);
    const { createConverter } = await import('@deepseek-ai/libreoffice-kit');
    converter = await createConverter({
      resolveEnginePackage(name) {
        if (name === '@deepseek-ai/libreoffice-kit-wasm') return requireFromKit.resolve(`${name}/package.json`);
        // LibreOffice Kit selects its bundled portable engine when the resolver reports no native engine.
        throw Object.assign(new Error('Using the portable Office engine for this retry.'), { code: 'MODULE_NOT_FOUND' });
      },
      maxInputBytes, maxOutputBytes: 100 * 1024 * 1024, maxArchiveEntries: 10_000,
      maxUncompressedBytes: 250 * 1024 * 1024, timeoutMs: 60_000,
    });
    signal.throwIfAborted();
    directory = await mkdtemp(join(tmpdir(), 'workpai-office-'));
    const inputPath = join(directory, `source.${request.extension}`);
    await writeFile(inputPath, bytes, { flag: 'wx', mode: 0o600, signal });
    if (operation === 'renderImages') {
      const { maxImages, maxPixels, maxDimension, maxBytes, pages, sheet, range } = request;
      const { images, missingFonts } = await converter.renderImages({
        inputPath, outputDir: join(directory, 'images'), pages, sheet, range,
        maxPages: maxImages, maxPixels, maxDimension,
      }, signal);
      if (images.reduce((total, image) => total + image.byteLength, 0) > maxBytes) {
        throw new Error('Office 预览图片超过大小限制，请缩小页数或单元格范围。');
      }
      return await consume({ missingFonts, images: await Promise.all(images.map(async image =>
        ({ ...image, png: await readFile(image.path, { signal }) }))) });
    }
    const outputPath = join(directory, `output.${request.format}`);
    const rendered = operation === 'convertTo'
      ? await converter.convert({ inputPath, outputPath, sheet: request.sheet }, signal)
      : await converter.recalculate({ inputPath, outputPath }, signal);
    // Keep the temporary output available until even an asynchronous consumer finishes.
    return await consume({ ...rendered, path: outputPath });
  } finally {
    try {
      await converter?.dispose();
    } finally {
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } finally {
        active--;
      }
    }
  }
}
