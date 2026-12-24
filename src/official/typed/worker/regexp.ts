// Node 24 supports RegExp.escape. Drop the local check when the project targets a library with this declaration.
export function escapeRegExp(text: string) {
  const pattern: RegExpConstructor & { escape?(text: string): string } = RegExp;
  if (!pattern.escape) throw new TypeError('RegExp.escape is not a function');
  return pattern.escape(text);
}
