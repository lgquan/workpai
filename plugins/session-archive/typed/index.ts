import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../archive.css', import.meta.url), 'utf8');

type Style = { kind: 'style'; text: string };

export function apply(ctx: { on(name: 'webserver/index-inject', inject: (injections: Style[]) => void): () => void }) {
  return ctx.on('webserver/index-inject', injections => {
    injections.push({ kind: 'style', text: css });
  });
}
