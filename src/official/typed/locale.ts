// DSH registers zh and en in LocaleRuntime before adding the optional languages.
// Keep the built-in catalog so settings and startup resolve the same two choices.
export function adaptLocaleClient(bundle: string) {
  if (!bundle.includes('@deepseek-ai/dsh-client-locale/client.js')) return;
  return (source: string) => {
    const optionalLanguages = /for\(const\[id,label\]of\[\[[^;]+?\]\]\)ctx\.effect\(\(\)=>locale\.addLanguage\([^;]+?\);/u;
    if (!optionalLanguages.test(source)) throw new Error('DSH locale registration contract changed');
    return source.replace(optionalLanguages, '');
  };
}
