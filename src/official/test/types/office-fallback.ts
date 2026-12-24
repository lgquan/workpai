import type { OfficeKitSource } from '@deepseek-ai/dsh-office-kit';
import { retryWindowsOffice } from '../../typed/worker/office-fallback.js';

declare const source: OfficeKitSource;
declare const signal: AbortSignal;
declare const error: unknown;
const preview = { source, extension: 'docx', pages: [1], maxImages: 4, maxPixels: 1024, maxDimension: 32, maxBytes: 4096 } as const;
const workbook = { source, extension: 'xls', format: 'xlsx', output: { owner: 'session', name: 'output.xlsx' } } as const;
const document = { source, extension: 'docx', format: 'pdf', output: { owner: 'session', name: 'output.pdf' } } as const;

const png: Promise<Uint8Array> = retryWindowsOffice('renderImages', preview, signal, error, result => {
  // @ts-expect-error A portable preview does not include provider-specific renderer metadata.
  void result.renderer;
  return result.images[0].png;
});
const path: Promise<string> = retryWindowsOffice('convertTo', document, signal, error, async result => {
  // @ts-expect-error The portable converter does not report the stored file size.
  void result.bytes;
  return result.path;
});
const fonts: Promise<string[]> = retryWindowsOffice('recalculate', workbook, signal, error, result => result.missingFonts);
void [png, path, fonts];

// @ts-expect-error Recalculation only supports workbooks.
retryWindowsOffice('recalculate', document, signal, error, () => {});
// @ts-expect-error Image rendering needs explicit limits.
retryWindowsOffice('renderImages', workbook, signal, error, () => {});
// @ts-expect-error A raw file path cannot replace an authorized source reader.
retryWindowsOffice('convertTo', { ...document, source: 'original.docx' }, signal, error, () => {});
// @ts-expect-error Conversion supplies a file, not a preview.
retryWindowsOffice('convertTo', document, signal, error, result => result.images);
