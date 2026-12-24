const moduleStart = 'window.__ModuleLoader__.load({id:';

// A response can contain several factories. Keep each patch inside its own
// factory and leave the loader's stylesheet metadata and adjacent modules intact.
export function adaptClientModule(source: string, packageName: string, adapt: (factory: string) => string, { optional = false } = {}) {
  const marker = `${moduleStart}\`${packageName}\`,`;
  const start = source.indexOf(marker);
  if (start === -1 && optional) return source;
  if (start === -1 || source.indexOf(marker, start + marker.length) !== -1) {
    throw new Error(`Expected one DSH client module for ${packageName}`);
  }
  const end = source.indexOf('return module.exports}', start);
  const next = source.indexOf(moduleStart, start + marker.length);
  if (end === -1 || (next !== -1 && end > next)) {
    throw new Error(`DSH client factory changed for ${packageName}`);
  }
  return source.slice(0, start) + adapt(source.slice(start, end)) + source.slice(end);
}

export function replaceClientAnchors(module: string, replacements: readonly (readonly [string | RegExp, string | ((...args: unknown[]) => string)])[], label: string) {
  for (const [anchor, replacement] of replacements) {
    const pattern = typeof anchor === 'string' || anchor.global ? anchor : new RegExp(anchor.source, anchor.flags + 'g');
    let matches = 0;
    module = module.replaceAll(pattern, (...args) => {
      matches++;
      return typeof replacement === 'function' ? replacement(...args) : replacement;
    });
    if (matches !== 1) throw new Error(`${label}: ${String(anchor).slice(0, 120)} (matched ${matches})`);
  }
  return module;
}
