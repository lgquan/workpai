import type { BrandPrimitives } from './contracts.js';

// The native directory picker factory supplies these two bindings when it evaluates the dialog.
declare const react: typeof import('react');
declare function require(name: '@deepseek-ai/dsh-client-ui-primitives/client'): BrandPrimitives;
interface Dialog {
  open: boolean;
  busy: boolean;
  pick(): Promise<string | null>;
  onPicked(input: { path: string; title: string; note: string }): Promise<void>;
  onCancel(): void;
  text(zh: string, en: string): string;
}

export function NativeDirectoryFlow({ open, busy, pick, onPicked, onCancel, text }: Dialog) {
  const { createElement: h, useId, useRef, useState } = react;
  const { Button, IconFolderCloseRegular, IconPlusOutlineRegular, Modal } = require('@deepseek-ai/dsh-client-ui-primitives/client');
  const id = useId();
  const operation = useRef(false);
  const submit = useRef<HTMLFormElement>(null);
  const [title, setTitle] = useState('');
  const [path, setPath] = useState('');
  const [note, setNote] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState('');
  const blocked = choosing || busy;
  const folderName = path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

  function clear() {
    setTitle('');
    setPath('');
    setNote('');
    setError('');
  }

  function close() {
    if (operation.current || blocked) return;
    clear();
    onCancel();
  }

  async function chooseFolder() {
    if (operation.current || blocked) return;
    operation.current = true;
    setChoosing(true);
    setError('');
    try {
      const next = await pick();
      if (next) setPath(next);
    } catch {
      setError(text('无法打开文件夹选择器，请重试。', 'Could not open the folder picker. Try again.'));
    } finally {
      setChoosing(false);
      operation.current = false;
    }
  }

  async function createProject(event: import('react').FormEvent) {
    event.preventDefault();
    if (!path || !note.trim() || blocked || operation.current) return;
    operation.current = true;
    setError('');
    try {
      await onPicked({ path, title: title.trim(), note: note.trim() });
      clear();
    } catch (reason) {
      const rpc = reason && typeof reason === 'object' && 'rpcError' in reason ? reason.rpcError : null;
      const message = rpc && typeof rpc === 'object' && 'message' in rpc ? rpc.message : null;
      setError(typeof message === 'string' && message || text('无法创建项目，请重试。', 'Could not create the project. Try again.'));
    } finally {
      operation.current = false;
    }
  }

  const dialogTitle = text('创建项目', 'Create project');
  const nameLabel = text('项目名称（选填）', 'Project name (optional)');
  const noteLabel = text('备注（必填）', 'Notes (required)');
  return h(Modal, {
    open, title: dialogTitle, closeLabel: text('关闭', 'Close'), onClose: close,
    className: 'workpai-project-dialog',
    contentClassName: 'workpai-project-content',
    footer: h(react.Fragment, null,
      h(Button, { variant: 'outline', onClick: close, disabled: blocked }, text('取消', 'Cancel')),
      h(Button, {
        variant: 'primary', onClick: () => submit.current?.requestSubmit(),
        disabled: blocked || !path || !note.trim(),
      }, busy ? text('正在创建…', 'Creating…') : dialogTitle)),
  }, h('form', { ref: submit, onSubmit: createProject, className: 'workpai-project-fields' },
    h('label', { className: 'workpai-project-name' },
      h(IconFolderCloseRegular, { size: 20, 'aria-hidden': true }),
      h('input', {
        'aria-label': nameLabel, 'data-modal-autofocus': '', value: title, maxLength: 200,
        placeholder: folderName || nameLabel, disabled: blocked,
        onChange: event => { setTitle((event.target as HTMLInputElement).value); setError(''); },
      })),
    h('div', { role: 'group', 'aria-labelledby': `${id}-folder`, className: 'workpai-project-field' },
      h('span', { id: `${id}-folder` }, text('源文件夹', 'Source folder')),
      h('div', { className: 'workpai-project-folder' },
        h('span', { title: path }, path || text('在此电脑上添加文件夹', 'Add a folder from this computer')),
        h(Button, {
          variant: 'outline', size: 'sm', onClick: chooseFolder, disabled: blocked,
          icon: h(IconPlusOutlineRegular, { size: 15, 'aria-hidden': true }),
        }, path ? text('更换文件夹', 'Change folder') : text('添加文件夹', 'Add folder')))),
    h('label', { className: 'workpai-project-field' }, noteLabel,
      h('textarea', {
        value: note, rows: 2, required: true, maxLength: 4000, disabled: blocked,
        placeholder: text('简单描述项目用途，方便后续查找和分类',
          'Briefly describe the project so WorkPai can find and categorize it later'),
        onChange: event => { setNote((event.target as HTMLTextAreaElement).value); setError(''); },
      })),
    error && h('p', { role: 'alert', className: 'workpai-project-error' }, error)));
}
