import { ICON_SYMBOLS } from '@deepseek-ai/dsh-client-ui-primitives/src/client/index.ts';

const svgNamespace = 'http://www.w3.org/2000/svg';
const instanceAttributes = new Set(['width', 'height', 'xmlns', 'class', 'aria-hidden']);

export function mountIconSprite() {
  const sprite = document.createElementNS(svgNamespace, 'svg');
  sprite.setAttribute('aria-hidden', 'true');
  sprite.setAttribute('class', 'icon-sprite');
  const parser = new DOMParser();

  // Only the static artwork exported by the installed UI package is parsed here.
  for (const [id, markup] of Object.entries(ICON_SYMBOLS)) {
    const artwork = parser.parseFromString(markup, 'image/svg+xml').documentElement;
    const symbol = document.createElementNS(svgNamespace, 'symbol');
    symbol.id = id;
    for (const { name, value } of artwork.attributes) {
      if (!instanceAttributes.has(name)) symbol.setAttribute(name, value);
    }
    for (const element of artwork.children) symbol.append(document.importNode(element, true));
    sprite.append(symbol);
  }

  document.body.prepend(sprite);
}
