import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('./archive.css', import.meta.url), 'utf8');

export function apply(ctx) {
  return ctx.on('webserver/index-inject', injections => {
    injections.push({ kind: 'style', text: css });
  });
}
