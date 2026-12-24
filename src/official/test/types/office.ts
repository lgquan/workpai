import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { OfficeKit } from '@deepseek-ai/dsh-office-kit';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  createWorkerDelivery, officeToolNames, officeTools, runOfficeTool,
  type OfficeContext, type OfficeInputs, type OfficeName, type PresentedFile,
} from '../../typed/worker/office.js';

declare const signal: AbortSignal;
declare const kit: OfficeKit;
declare const attachments: AttachmentStore;
declare const selected: readonly ImageAttachmentRef[];
declare const raw: unknown;
const delivery = createWorkerDelivery(attachments);
const office = { kit, ...delivery } satisfies OfficeContext;
const base = { signal, workspace: 'work' };
const writing = { ...base, ...office, async beforeMutation(path: string) { void path; } };
const names: OfficeName[] = officeToolNames({ access: 'read-only', presentFiles: true });
officeToolNames({ access: 'workspace-write', officeKit: kit, acceptsImages: true });
const render = officeTools.office_render.schema.safeParse(raw);
if (render.success) {
  const result: Promise<CallToolResult> = runOfficeTool('office_render', render.data, { ...base, kit });
  void result;
}
const convert: OfficeInputs['office_convert'] = { input: 'in.ods', output: 'out.csv', format: 'csv', sheet: 'Tab' };
void runOfficeTool('office_convert', convert, writing);
void runOfficeTool('office_recalculate', { input: 'in.xls', output: 'out.xlsx', format: 'xlsx' }, writing);
void runOfficeTool('present', { files: [{ path: 'photo.png' }] }, { ...base, ...delivery });
void createWorkerDelivery(false).settle(false, undefined, signal);
const settled = await delivery.settle(true, selected, signal);
const files: PresentedFile[] | undefined = settled?.presentedFiles;
const images: ImageAttachmentRef[] | undefined = settled?.replyImages;
void [names, files, images];

// @ts-expect-error Only Worker permission modes may expose Office tools.
officeToolNames({ access: 'write', officeKit: kit });
// @ts-expect-error A file card must identify a workspace path.
delivery.addFiles([{ description: 'Missing path' }]);
// @ts-expect-error Delivery must never expose the authorized reader in chat.
void settled?.presentedFiles?.[0].preview;
// @ts-expect-error A local path is not a DSH image reference.
void delivery.settle(true, ['photo.png'], signal);
// @ts-expect-error Conversion requires an explicit output path.
void runOfficeTool('office_convert', { input: 'in.docx', format: 'pdf' }, writing);
// @ts-expect-error Writing an output must go through the workspace mutation check.
void runOfficeTool('office_convert', convert, { ...base, ...office });
// @ts-expect-error Recalculation only accepts workbook outputs.
void runOfficeTool('office_recalculate', { input: 'in.ods', output: 'out.pdf', format: 'pdf' }, writing);
// @ts-expect-error A selection of file cards cannot be used as a render input.
void runOfficeTool('office_render', { files: [{ path: 'x' }] }, writing);
// @ts-expect-error Presenting files also requires a cancellation signal.
void runOfficeTool('present', { files: [{ path: 'x' }] }, { ...delivery, workspace: 'work' });
// @ts-expect-error A presentation must register its files for this reply.
void runOfficeTool('present', { files: [{ path: 'x' }] }, base);
// @ts-expect-error A render request must have an Office engine.
void runOfficeTool('office_render', { input: 'input.docx' }, base);
