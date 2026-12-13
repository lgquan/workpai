import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const maxInputBytes = 50 * 1024 * 1024;
const requireFromKit = createRequire(import.meta.resolve('@deepseek-ai/libreoffice-kit'));
let active = 0;

export async function retryWindowsOffice(operation, request, signal, error, consume) {
  if (process.platform !== 'win32' || request.extension === 'pdf' || error?.code !== 'failed'
    || error.cause?.code !== 'failed') throw error;
  signal.throwIfAborted();
  if (active >= 2) throw new Error('Office 转换繁忙，请稍后重试。');
  active++;
  let converter;
  let directory;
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
    let result;
    if (operation === 'renderImages') {
      const { maxImages, maxPixels, maxDimension, maxBytes, pages, sheet, range } = request;
      const { images, missingFonts } = await converter.renderImages({
        inputPath, outputDir: join(directory, 'images'), pages, sheet, range,
        maxPages: maxImages, maxPixels, maxDimension,
      }, signal);
      if (images.reduce((total, image) => total + image.byteLength, 0) > maxBytes) {
        throw new Error('Office 预览图片超过大小限制，请缩小页数或单元格范围。');
      }
      result = { missingFonts, images: await Promise.all(images.map(async image =>
        ({ ...image, png: await readFile(image.path, { signal }) }))) };
    } else {
      const outputPath = join(directory, `output.${request.format}`);
      const rendered = operation === 'convertTo'
        ? await converter.convert({ inputPath, outputPath, sheet: request.sheet }, signal)
        : await converter.recalculate({ inputPath, outputPath }, signal);
      result = { ...rendered, path: outputPath };
    }
    return await consume(result);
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
