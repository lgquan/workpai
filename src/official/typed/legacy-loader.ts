export async function loadLegacy<T>(specifier: string): Promise<T> {
  return await import(specifier) as unknown as T;
}
