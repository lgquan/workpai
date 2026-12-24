import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { prepareStartupMarker } from './data-directory.js';

const previewDomain = defineDomain({
  name: 'workpai_html_preview', version: 1,
  tables: { preferences: domainTable(z.object({ enabled: z.boolean() })) },
});
const endpoint = '/api/desktop/html-preview';
const key = 'interactive';

export async function createPreviewPreferences(ctx: {
  storageDomain: Pick<DomainFacility, 'open'>;
  settings: { describe(): { ns: string; user?: { enabled?: boolean }; value?: { enabled?: boolean } }[] };
}, dataRoot: string) {
  const domain = await ctx.storageDomain.open(previewDomain);
  const preferences = domain.table('preferences');
  if (!preferences.get(key)) {
    const legacy = ctx.settings.describe().find(section => section.ns === 'ui-settings');
    // Desktop versions before this split already initialized chat preferences.
    const installed = await prepareStartupMarker(dataRoot, 'chat-preferences-initialized');
    const upgrading = installed.completed || typeof legacy?.user?.enabled === 'boolean';
    const enabled = !upgrading || legacy?.value?.enabled === true;
    await preferences.put(key, { enabled });
  }
  return {
    injection: () => ({ kind: 'script', text: `globalThis.workPaiHtmlPreviewPreference=(${clientPreference.toString()})(${preferences.get(key)!.enabled},${JSON.stringify(endpoint)});` }),
    async handle(request: Request, pathname: string) {
      if (pathname !== endpoint) return;
      if (request.method !== 'PUT') return new Response(null, { status: 405, headers: { allow: 'PUT' } });
      const input = z.object({ enabled: z.boolean() }).safeParse(await request.json().catch(() => null)).data;
      if (typeof input?.enabled !== 'boolean') return new Response(null, { status: 400 });
      await preferences.put(key, { enabled: input.enabled });
      return Response.json({ enabled: input.enabled }, { headers: { 'cache-control': 'no-store' } });
    },
    close: () => domain.close(),
  };
}

function clientPreference(enabled: boolean, endpoint: string) {
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => enabled,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async setEnabled(next: boolean) {
      const response = await fetch(endpoint, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: next }),
      });
      if (!response.ok) throw new Error('HTML preview preference was not saved');
      enabled = (await response.json()).enabled;
      for (const listener of listeners) listener();
    },
  };
}

const labels = {
  zh: ['显示轨迹', '在会话中显示「轨迹」入口', 'HTML 交互预览', '允许运行 HTML 文件中的 JavaScript。关闭后仍显示页面样式和图片'],
  en: ['Show trajectory', 'Show the Trajectory tab in conversations', 'Interactive HTML preview', 'Run JavaScript in HTML files. Styles and images still display when off.'],
  ja: ['軌跡を表示', '会話に軌跡タブを表示します', 'HTML インタラクティブプレビュー', 'HTML の JavaScript を実行します。オフでもスタイルと画像は表示されます。'],
  es: ['Mostrar trayectoria', 'Muestra la pestaña de trayectoria en las conversaciones', 'Vista previa interactiva de HTML', 'Ejecuta JavaScript en archivos HTML. Al desactivarla, se siguen mostrando los estilos y las imágenes.'],
  fr: ['Afficher la trajectoire', 'Affiche l’onglet Trajectoire dans les conversations', 'Aperçu HTML interactif', 'Exécute le JavaScript des fichiers HTML. Les styles et les images restent visibles si cette option est désactivée.'],
  de: ['Verlauf anzeigen', 'Zeigt den Ausführungsverlauf in Unterhaltungen an', 'Interaktive HTML-Vorschau', 'Führt JavaScript in HTML-Dateien aus. Stile und Bilder bleiben auch bei ausgeschalteter Option sichtbar.'],
  ru: ['Показывать траекторию', 'Показывает вкладку траектории в беседах', 'Интерактивный предпросмотр HTML', 'Выполняет JavaScript в файлах HTML. Стили и изображения видны и при отключении.'],
  pt: ['Mostrar trajetória', 'Exibe a aba de trajetória nas conversas', 'Prévia interativa de HTML', 'Executa JavaScript em arquivos HTML. Estilos e imagens continuam visíveis quando desativada.'],
};

export function adaptPreviewSettingsClient(bundle: string) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-settings-general/client.js')) return;
  return (source: string) => {
    const row = '},DeveloperToolsRow));';
    const versionStart = source.indexOf('ctx.slots.inject(`settings.general.group.updates.item`,()=>ctx.slots.register({name:`settings.general.group.updates.item`,id:`current-version`,');
    const versionEnd = '},CurrentVersionRow));';
    const versionRowEnd = source.indexOf(versionEnd, versionStart);
    const documentAction = 'if(documentInjected!==void 0)ctx.slots.inject(`settings.action`,()=>ctx.slots.register({name:`settings.action`,id:`open-document`,order:0,locale:NS,inject:documentInjected},SettingsDocumentAction));';
    if (!source.includes(row) || !source.includes(documentAction) || versionStart < 0 || versionRowEnd < 0) {
      throw new Error('DSH preview settings client contract changed');
    }
    const resolveCopy = (index: number) => 'ctx.locale.resolveText('
      + JSON.stringify(Object.fromEntries(Object.entries(labels).map(([language, copy]) => [language, copy[index]]))) + ')';
    const renderRow = (title: number, description: number) => 'props=>(0,react_jsx_runtime.jsx)(DeveloperToolsRow,{...props,t:key=>'
      + `key===\`developerTools.title\`?${resolveCopy(title)}:`
      + `key===\`developerTools.description\`?${resolveCopy(description)}:props.t(key)})`;
    const previewRow = [
      `},${renderRow(0, 1)}));`,
      'ctx.slots.inject(`settings.general.group.display.item`,()=>ctx.slots.register({',
      'name:`settings.general.group.display.item`,id:`workpai-html-preview`,order:15.5,locale:NS,inject:()=>{',
      'const preview=globalThis.workPaiHtmlPreviewPreference;',
      `return{hooks:{developerTools:preview},setEnabled:preview.setEnabled};}},${renderRow(2, 3)}));`,
    ].join('');
    return (source.slice(0, versionStart) + source.slice(versionRowEnd + versionEnd.length))
      .replace(documentAction, '').replace(row, () => previewRow);
  };
}
