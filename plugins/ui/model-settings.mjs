const catalog = '{value:`catalog`,label:t(`addCatalog`),disabled:!catalogEnabled,...catalogEnabled?{}:{title:t(`addCatalogExhausted`)}}';
const custom = '{value:`custom`,label:t(`addCustom`),disabled:!customEnabled,...customEnabled?{}:{title:t(`addCustomUnavailable`)}}';

const providerHints = {
  zh: {
    addCustomHint: '请按服务商提供的说明填写 API 地址、协议和模型，使用你自己的 API 密钥。',
    addCatalogHint: '从内置目录选择提供商，填写你自己的 API 密钥。',
  },
  en: {
    addCustomHint: 'Enter the API URL, protocol, and model from your provider’s documentation. Use your own API key.',
    addCatalogHint: 'Choose a provider from the catalog and enter your own API key.',
  },
};

export function modelSettingsAdapter(bundle) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-settings-models/client.js')) return;
  return source => {
    const options = `options:[${catalog},${custom}]`;
    const initialMode = 'const initial=catalogEnabled?`catalog`:`custom`';
    if (source.split(options).length !== 2) throw new Error('DSH model settings add-options anchor changed.');
    if (source.split(initialMode).length !== 2) throw new Error('DSH model settings initial-mode anchor changed.');
    const locales = 'ctx.locale.register(NS,{zh,en,ja,es,fr,de,ru,pt}),`ui-settings-models: copy dictionaries`';
    if (source.split(locales).length !== 2) throw new Error('DSH model settings translation anchor changed.');
    const translations = locales.replace('{zh,en,', () => '{zh:{...zh,...' + JSON.stringify(providerHints.zh)
      + '},en:{...en,...' + JSON.stringify(providerHints.en) + '},');
    return source.replace(locales, () => translations)
      .replace(options, () => `options:[${custom},${catalog}]`)
      .replace(initialMode, 'const initial=customEnabled?`custom`:`catalog`');
  };
}
