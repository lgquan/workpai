import { historySaveInput, runHistorySave, type HistorySource } from '../../typed/worker/history-save.js';

declare const raw: unknown;
declare const signal: AbortSignal;
const source: HistorySource = {
  async read(signal) {
    signal.throwIfAborted();
    return [{ id: 'one', at: '2026-12-24', text: 'first' }, { id: 'two', at: '2026-12-23' }];
  },
  checkAccess() {},
};
const context = { ...source, signal, workspace: 'work', async beforeMutation(path: string) { void path; } };
const input = historySaveInput.safeParse(raw);
if (input.success) {
  const result = await runHistorySave(input.data, context);
  if (result.saved) {
    const delivered: boolean = result.presented;
    const file: string = result.path;
    void [delivered, file];
    // @ts-expect-error A successful save has no list page.
    void result.nextOffset;
  } else {
    const next: number | null = result.nextOffset;
    const ref: string = result.results[0].ref;
    void [next, ref];
    // @ts-expect-error A list never exposes the complete source.
    void result.results[0].text;
    // @ts-expect-error An ambiguous selection has no output path.
    void result.path;
  }
}
void runHistorySave({ action: 'save', path: 'example.ts', block: 1 }, context);

// @ts-expect-error Raw MCP data must be validated first.
void runHistorySave(raw, context);
// @ts-expect-error Replacing an existing file is not a supported action.
void runHistorySave({ action: 'overwrite', path: 'file.md' }, context);
// @ts-expect-error Code block numbers must be numeric.
void runHistorySave({ action: 'save', block: '1', path: 'file.md' }, context);
// @ts-expect-error A history reader alone cannot authorize writes.
void runHistorySave({ action: 'list' }, { ...context, checkAccess: undefined });
