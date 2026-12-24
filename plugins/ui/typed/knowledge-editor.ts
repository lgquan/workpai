import type { Line, Range } from '@codemirror/state';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';

type Span = { from: number; to: number };
export interface EditorOptions {
  text: string;
  cached: { state?: EditorState };
  source: boolean;
  readOnly: boolean;
  onChange(text: string): void;
  onSave(): void;
}
import { history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownKeymap } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { GFM } from '@lezer/markdown';

const bindings = new Compartment();
const previewMode = new Compartment();
const permissions = new Compartment();
const maxMarkdownLength = 400000;
const inlineStyles = new Map([
  ['StrongEmphasis', 'strong'],
  ['Emphasis', 'emphasis'],
  ['Strikethrough', 'strike'],
  ['InlineCode', 'inline-code'],
]);

const markdownHighlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '700' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.processingInstruction, color: 'var(--dsw-alias-label-secondary)' },
  { tag: [tags.link, tags.url], color: 'var(--dsw-alias-state-business-primary)' },
  { tag: tags.monospace, fontFamily: 'var(--dsw-alias-font-mono, monospace)' },
]);

class ListMarker extends WidgetType {
  constructor(readonly kind: string) {
    super();
  }
  toDOM(view: EditorView) {
    const marker = view.dom.ownerDocument.createElement('span');
    marker.className = 'workpai-md-marker workpai-md-marker-' + this.kind;
    marker.setAttribute('aria-hidden', 'true');
    return marker;
  }
}

const listMarkers = Object.fromEntries(['bullet', 'unchecked', 'checked'].map(kind => [
  kind, Decoration.replace({ widget: new ListMarker(kind) }),
]));
const hidden = Decoration.replace({});

function previewDecorations(view: EditorView) {
  const { state } = view;
  const ranges: Range<Decoration>[] = [];
  const styledLines = new Map<number, Set<string>>();
  const visited = new Set();

  function selected(from: number, to: number) {
    return state.selection.ranges.some(range =>
      range.empty ? range.head >= from && range.head < to : range.from < to && range.to > from);
  }
  function styleLine(line: Line, style: string) {
    if (!styledLines.has(line.from)) styledLines.set(line.from, new Set());
    styledLines.get(line.from)!.add('workpai-md-' + style);
  }
  function styleBlock(node: Span, style: string, visible: Span) {
    const first = state.doc.lineAt(Math.max(node.from, visible.from)).number;
    const last = state.doc.lineAt(Math.min(node.to, visible.to)).number;
    for (let i = first; i <= last; i++) styleLine(state.doc.line(i), style);
  }
  function replaceMarker(node: Span, line: Line, replacement = hidden) {
    const trailingSpace = state.sliceDoc(node.to, Math.min(line.to, node.to + 1));
    const end = node.to + (trailingSpace === ' ' || trailingSpace === '\t' ? 1 : 0);
    ranges.push(replacement.range(node.from, end));
  }

  for (const visible of view.visibleRanges) syntaxTree(state).iterate({
    from: visible.from,
    to: visible.to,
    enter(ref) {
      const { name, from, to, node } = ref;
      const heading = /^(?:ATX|Setext)Heading([1-6])$/u.exec(name);
      if (name === 'Blockquote') styleBlock(ref, 'quote', visible);
      if (name === 'FencedCode' || name === 'CodeBlock') styleBlock(ref, 'code', visible);
      const key = name + ':' + from + ':' + to;
      if (visited.has(key)) return;
      visited.add(key);
      if (heading) styleLine(state.doc.lineAt(from), 'heading-' + heading[1]);
      const inline = inlineStyles.get(name);
      if (inline) {
        ranges.push(Decoration.mark({ class: 'workpai-md-' + inline }).range(from, to));
      }
      if (name === 'EmphasisMark' || name === 'StrikethroughMark' ||
          (name === 'CodeMark' && node.parent?.name === 'InlineCode')) {
        const owner = node.parent;
        if (owner && !selected(owner.from, owner.to)) ranges.push(hidden.range(from, to));
        return;
      }
      if (!['HeaderMark', 'QuoteMark', 'ListMark', 'TaskMarker', 'CodeMark', 'CodeInfo'].includes(name)) return;
      const line = state.doc.lineAt(from);
      if (selected(line.from, line.to + 1)) return;
      if (name === 'TaskMarker') {
        replaceMarker(ref, line, listMarkers[state.sliceDoc(from, to).toLowerCase() === '[x]' ? 'checked' : 'unchecked']);
      } else if (name === 'ListMark') {
        if (node.nextSibling?.name === 'Task') replaceMarker(ref, line);
        else if (node.parent?.parent?.name === 'BulletList') replaceMarker(ref, line, listMarkers.bullet);
      } else {
        replaceMarker(ref, line);
      }
    },
  });
  for (const [from, classes] of styledLines) {
    ranges.push(Decoration.line({ class: [...classes].join(' ') }).range(from));
  }
  return Decoration.set(ranges, true);
}

const livePreview = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.decorations = previewDecorations(view);
  }
  update(update: ViewUpdate) {
    if (update.view.composing) {
      this.decorations = this.decorations.map(update.changes);
    } else if (update.docChanged || update.selectionSet || update.viewportChanged ||
        update.transactions.length || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.decorations = previewDecorations(update.view);
    }
  }
}, {
  decorations: plugin => plugin.decorations,
  eventObservers: {
    compositionend(_event, view) {
      // Refresh after CodeMirror consumes the IME's final DOM update.
      view.dom.ownerDocument.defaultView?.requestAnimationFrame(() => {
        if (view.dom.isConnected) view.dispatch({});
      });
    },
  },
});

function editorPermissions(readOnly: boolean) {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

export function mountKnowledgeEditor(parent: HTMLElement, { text, cached, source, readOnly, onChange, onSave }: EditorOptions) {
  const eventBindings = [
    EditorView.updateListener.of(update => {
      if (update.docChanged) onChange(update.state.sliceDoc());
    }),
    EditorView.domEventObservers({ blur: onSave }),
    Prec.highest(keymap.of([{ key: 'Mod-s', run: () => { onSave(); return true; } }])),
  ];
  const mode = source ? [] : livePreview;
  const state = cached.state?.sliceDoc() === text
    ? cached.state.update({ effects: [
      bindings.reconfigure(eventBindings), previewMode.reconfigure(mode), permissions.reconfigure(editorPermissions(readOnly)),
    ] }).state
    : EditorState.create({
      doc: text,
      extensions: [
        text.includes('\r\n') && !/(?<!\r)\n/u.test(text) ? EditorState.lineSeparator.of('\r\n') : [],
        markdown({ extensions: GFM }),
        syntaxHighlighting(markdownHighlight),
        history(),
        keymap.of([...historyKeymap, ...markdownKeymap]),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': document.documentElement.lang.startsWith('zh') ? 'Markdown 正文' : 'Markdown content', spellcheck: 'false' }),
        EditorState.changeFilter.of(transaction => transaction.newDoc.length <= maxMarkdownLength),
        bindings.of(eventBindings),
        previewMode.of(mode),
        permissions.of(editorPermissions(readOnly)),
      ],
    });
  const view = new EditorView({ state, parent });
  let sourceMode = source;
  return {
    focus: () => view.focus(),
    configure(source: boolean, readOnly: boolean) {
      const effects = [];
      if (source !== sourceMode) {
        effects.push(previewMode.reconfigure(source ? [] : livePreview));
        sourceMode = source;
      }
      if (readOnly !== view.state.readOnly) effects.push(permissions.reconfigure(editorPermissions(readOnly)));
      if (effects.length) view.dispatch({ effects });
    },
    destroy() {
      cached.state = view.state;
      view.destroy();
    },
  };
}
