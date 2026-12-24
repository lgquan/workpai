import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../brand.css', import.meta.url), 'utf8');
const profileCss = readFileSync(new URL('../personal-profile.css', import.meta.url), 'utf8');

export function apply(ctx: { on(event: 'webserver/index-inject', handler: (rows: { kind: 'style'; text: string }[]) => void): () => void }) {
  return ctx.on('webserver/index-inject', injections => {
    for (const text of [css, profileCss]) injections.push({ kind: 'style', text });
  });
}
