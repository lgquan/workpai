import type { UiText } from './contracts.js';

export function createMarkdownLabels(uiText: UiText) {
  return {
    code: {
      get copyLabel() { return uiText('复制', 'Copy'); },
      get copiedLabel() { return uiText('已复制', 'Copied'); },
      toolbarLabels: {
        get codeLabel() { return uiText('代码', 'Code'); },
        get wrapLabel() { return uiText('换行', 'Wrap lines'); },
        get unwrapLabel() { return uiText('取消换行', 'Unwrap lines'); },
      },
    },
    get footnotes() { return uiText('脚注', 'Footnotes'); },
  };
}

export function reviewMarkdown(text: string, labels: ReturnType<typeof createMarkdownLabels>) {
  return { text, labels, omitHtml: true };
}
