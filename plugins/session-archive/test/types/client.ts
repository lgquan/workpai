import type { ArchiveContext, ListProps, DialogProps } from '../../typed/client-contract.js';

declare const ctx: ArchiveContext;
declare const list: ListProps;
declare const dialog: DialogProps;

ctx.uiWorkspace.closeArchivePreview('archived');
list.renderRows({ groups: [], expanded: () => false, toggle: (key, value, persist) => persist(key, value) });
dialog.confirmation?.targets[0].title satisfies string | undefined;
window.workPaiArchive?.List({ ...list, sort: 'created' });
// @ts-expect-error The workspace preview API requires a session ID.
ctx.uiWorkspace.closeArchivePreview(1);
// @ts-expect-error Only the registered sort modes are accepted.
window.workPaiArchive?.List({ ...list, sort: 'unknown' });
// @ts-expect-error Expansion state needs a persistence callback.
list.renderRows({ groups: [], expanded: () => true });
// @ts-expect-error Deletion confirmation cannot be created from unlabelled IDs.
const invalid: DialogProps['confirmation'] = { targets: ['id'] };
