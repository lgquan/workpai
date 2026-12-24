import { contains, usablePath, workspacePath } from '../../typed/worker/workspace-path.js';

declare const userInput: unknown;
declare const root: string;
if (usablePath(userInput)) {
  const inside: boolean = contains(root, userInput);
  void inside;
}
const target: Promise<string | undefined> = workspacePath(root, userInput, { directory: false, create: true, writing: true });
void target;

// @ts-expect-error Containment alone does not validate an unknown file name.
contains(root, userInput);
// @ts-expect-error Only a trusted string can identify the workspace root.
void workspacePath(userInput, 'readme.md', {});
// @ts-expect-error Write restrictions cannot be disabled by spelling a boolean as text.
void workspacePath(root, userInput, { writing: 'false' });
// @ts-expect-error Callers must handle rejected paths.
const guaranteed: Promise<string> = workspacePath(root, userInput, { directory: true });
