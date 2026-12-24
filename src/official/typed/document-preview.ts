interface ImageAsset { kind: 'image'; reference: string; mediaType: string; data: Uint8Array }

import { randomUUID } from 'node:crypto';

export const documentPreviewScheme = 'workpai-document-preview';
const previewOrigin = `${documentPreviewScheme}://document`;

const previewHeaders = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};
const previewPolicy = ["default-src 'none'", "base-uri 'none'", "form-action 'none'", 'frame-ancestors dsh-app://app'];
const interactivePolicy = [...previewPolicy, "script-src 'unsafe-inline' blob:", "style-src 'unsafe-inline' blob:",
  'img-src data: blob:', 'font-src data: blob:', 'media-src data: blob:', 'sandbox allow-scripts'].join('; ');
const staticPolicy = [...previewPolicy, "script-src 'none'", "style-src 'unsafe-inline' data:",
  'img-src data:', 'font-src data:', 'media-src data:', 'sandbox'].join('; ');

export function createDocumentPreviews() {
  const documents = new Map<string, { html: string; interactive: boolean }>();
  return {
    publish(html: string, interactive: boolean) {
      if (typeof html !== 'string' || typeof interactive !== 'boolean') throw new TypeError('HTML 预览内容无效。');
      const url = `${previewOrigin}/${randomUUID()}`;
      documents.set(url, { html, interactive });
      return url;
    },
    release(url: string) {
      documents.delete(url);
    },
    clear() {
      documents.clear();
    },
    serve(request: Pick<Request, 'url' | 'method'>) {
      const document = documents.get(request.url);
      if (!document || request.method !== 'GET') {
        return new Response(null, { status: 404 });
      }
      return new Response(document.html, { headers: {
        ...previewHeaders, 'content-security-policy': document.interactive ? interactivePolicy : staticPolicy,
      } });
    },
  };
}

// Runs in the DSH renderer alongside its CSS and script dependency packer.
export async function packDocumentImages(
  template: HTMLTemplateElement, readRelative: (reference: string, signal: AbortSignal) => Promise<{ data: Uint8Array }>,
  signal: AbortSignal, assets: ImageAsset[], limits: { count: number; bytes: number; assetBytes: number },
) {
  const mediaTypes = new Map([
    ['avif', 'image/avif'], ['bmp', 'image/bmp'], ['gif', 'image/gif'], ['ico', 'image/x-icon'],
    ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['png', 'image/png'], ['svg', 'image/svg+xml'], ['webp', 'image/webp'],
  ]);
  let remainingCount = limits.count;
  let remainingBytes = limits.bytes;
  const seen = new Set();
  for (const element of template.content.querySelectorAll('img[src],link[rel~="icon" i][href]')) {
    signal.throwIfAborted();
    if (remainingCount <= 0 || remainingBytes <= 0) break;
    const reference = element.getAttribute(element.localName === 'img' ? 'src' : 'href');
    if (!reference) continue;
    const path = reference.split(/[?#]/u, 1)[0];
    const extension = /\.([a-z0-9]+)$/iu.exec(path)?.[1].toLowerCase();
    const mediaType = extension && mediaTypes.get(extension);
    if (!mediaType || /^(?:[a-z][a-z\d+.-]*:|[/\\])/iu.test(path) || seen.has(reference)) continue;
    seen.add(reference);
    remainingCount--;

    let file;
    try {
      file = await readRelative(reference, signal);
    } catch {
      signal.throwIfAborted();
      // A broken image should not prevent the rest of the document from rendering.
      continue;
    }
    signal.throwIfAborted();
    const size = file.data.byteLength;
    if (size > limits.assetBytes || size > remainingBytes) continue;
    remainingBytes -= size;
    assets.push({ kind: 'image', reference, mediaType, data: file.data });
  }
}

// Render inside the DSH browser module. Keep assets as data URLs so the static
// frame never needs scripts, a network request, or access to the file reader.
function createStaticPreviewDocument(
  bundle: { data: Uint8Array; assets: ((ImageAsset | { kind: 'stylesheet'; reference: string }) & { data: Uint8Array & { toBase64(): string } })[] },
  sanitize: (html: string, options: Record<string, unknown>) => HTMLElement, decodeText: (data: Uint8Array) => string,
) {
  const root = sanitize(decodeText(bundle.data), {
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    ADD_TAGS: ['link'],
    FORBID_TAGS: ['script', 'noscript', 'base', 'meta', 'iframe', 'frame', 'object', 'embed',
      'set', 'animate', 'animateMotion', 'animateTransform'],
    FORBID_ATTR: ['xlink:href'],
  });
  const styles = new Map<string, string>();
  const images = new Map<string, string>();
  for (const asset of bundle.assets) {
    if (asset.kind === 'stylesheet') styles.set(asset.reference, `data:text/css;charset=utf-8;base64,${asset.data.toBase64()}`);
    if (asset.kind === 'image') images.set(asset.reference, `data:${asset.mediaType};base64,${asset.data.toBase64()}`);
  }
  for (const link of root.querySelectorAll('link')) {
    const rel = link.rel.toLowerCase().split(/\s+/u);
    const reference = link.getAttribute('href');
    const style = rel.includes('stylesheet') && styles.get(reference ?? '');
    const icon = rel.includes('icon') && images.get(reference ?? '');
    const resource = style || icon;
    if (!resource) {
      link.remove();
      continue;
    }
    const replacement = root.ownerDocument.createElement('link');
    replacement.rel = style ? 'stylesheet' : 'icon';
    replacement.href = resource;
    if (style && link.media) replacement.media = link.media;
    link.replaceWith(replacement);
  }
  for (const element of root.querySelectorAll('[href]:not(link)')) element.removeAttribute('href');
  for (const element of root.querySelectorAll('img[src],source[srcset],img[srcset]')) {
    element.removeAttribute('srcset');
    const reference = element.getAttribute('src');
    if (element.localName === 'img' && !/^data:image\//iu.test(reference ?? '')) {
      const resource = images.get(reference ?? '');
      if (resource) element.setAttribute('src', resource);
      else element.removeAttribute('src');
    }
  }
  return `<!doctype html>${root.outerHTML}`;
}

function adaptPreviewAssets(source: string) {
  const pack = 'async function packHtml(data,readRelative,signal){';
  const packed = 'seen.add(key)}return{data,assets}}';
  const script = 'const script=element.localName===`script`;const type=';
  const read = 'const asset=await readRelative(reference,signal);signal.throwIfAborted();';
  const capped = 'if(assets.length>=MAX_ASSETS)throw new Error(`HTML package exceeds its asset count limit`);';
  const encode = 'text:decodeText(asset.data)';
  const insert = "for(const asset of bundle.assets){\n    const script=asset.kind==='script';";
  if (![pack, packed, script, read, capped, encode, insert].every(anchor => source.includes(anchor))) {
    throw new Error('DSH HTML preview asset contract changed');
  }
  return source.replace(pack, () => `${packDocumentImages.toString()}\n${createStaticPreviewDocument.toString()}\n`
      + 'async function packHtml(data,readRelative,signal,interactive){')
    .replace(script, 'const script=element.localName===`script`;if(script&&!interactive)continue;const type=')
    .replace(capped, 'if(seen.size>=MAX_ASSETS){if(!interactive)break;throw new Error(`HTML package exceeds its asset count limit`);}')
    .replace(read, 'seen.add(key);const asset=await readRelative(reference,signal).catch(error=>{'
      + 'signal.throwIfAborted();if(interactive)throw error;});signal.throwIfAborted();if(asset===void 0)continue;')
    .replace(packed, '}await packDocumentImages(template,readRelative,signal,assets,'
      + '{count:MAX_ASSETS-seen.size,bytes:MAX_TOTAL_BYTES-total,assetBytes:MAX_ASSET_BYTES});return{data,assets}}')
    .replace(encode, 'text:asset.kind===`image`?`data:${asset.mediaType};base64,${asset.data.toBase64()}`:decodeText(asset.data)')
    .replace(insert, [
      'for(const asset of bundle.assets){',
      "    if(asset.kind==='image'){",
      `      for(const element of parsed.querySelectorAll('img[src],link[rel~="icon" i][href]')){`,
      "        const attribute=element.localName==='img'?'src':'href';",
      '        if(element.getAttribute(attribute)===asset.reference)element.setAttribute(attribute,asset.text);',
      '      }',
      '      continue;',
      '    }',
      "    const script=asset.kind==='script';",
    ].join('\n'));
}

export function adaptDocumentPreviewClient(bundle: string) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client.js')) return;
  return (source: string) => {
    const factory = source.indexOf('id:`@deepseek-ai/dsh-client-ui-sidebar-documentpreview`,factory:');
    const start = source.indexOf('function HtmlFrame(', factory);
    const end = source.indexOf('function HtmlBody(', start);
    const publish = 'url=URL.createObjectURL(new Blob([html],{type:`text/html`}));';
    const release = 'URL.revokeObjectURL(url)';
    const frame = source.slice(start, end);
    const frameProps = 'signal,frameName,t})';
    const build = 'const bundle=await packHtml(data,readRelative,controller.signal);controller.signal.throwIfAborted();const html=createHtmlDocument(bundle);';
    const sandbox = 'sandbox:`allow-scripts`';
    const body = source.slice(end);
    const preference = 'interactivePreview:ctx.configForms.developerTools.enabled';
    const staticBranch = 'if(!interactivePreview)return(0,react_jsx_runtime.jsx)(BasicHtmlFrame,{data:content.data,frameName,t});';
    const clearAssets = '(0,react.useEffect)(()=>{if(!interactivePreview)setResources([])},[interactivePreview,setResources]);';
    const mountedFrame = 'frameName,addResource,setResources,t},resourceAddress)';
    if (factory < 0 || start < 0 || end < 0
      || ![publish, release, frameProps, build, sandbox].every(anchor => frame.includes(anchor))
      || ![preference, staticBranch, clearAssets, mountedFrame].every(anchor => body.includes(anchor))) {
      throw new Error('DSH HTML preview client contract changed');
    }

    // Reuse DSH's bounded file reader and sandbox iframe. Publish the document
    // separately from the main window so the preview can use its own CSP.
    const adapted = frame.replace(frameProps, 'signal,frameName,t,interactive})')
      .replace(build, 'const bundle=await packHtml(data,readRelative,controller.signal,interactive).catch(error=>{'
        + 'if(interactive||controller.signal.aborted||signal.aborted)throw error;return{data,assets:[]};});'
        + 'controller.signal.throwIfAborted();'
        + 'const html=interactive?createHtmlDocument(bundle):createStaticPreviewDocument(bundle,purify_default.sanitize,decodeText);')
      .replace(sandbox, 'sandbox:interactive?`allow-scripts`:``')
      .replace(publish, [
        'url=await globalThis.officialDesktop.publishDocumentPreview(html,interactive);',
        'if(controller.signal.aborted||signal.aborted){globalThis.officialDesktop.releaseDocumentPreview(url);return}',
      ].join('')).replace(release, 'globalThis.officialDesktop.releaseDocumentPreview(url)');
    const assets = adaptPreviewAssets(source.slice(factory, start));
    const view = body.replace(preference, 'interactivePreview:globalThis.workPaiHtmlPreviewPreference')
      .replace(staticBranch, '')
      .replace(clearAssets, '')
      .replace(mountedFrame, 'frameName,addResource,setResources,t,interactive:interactivePreview},`${resourceAddress}:${interactivePreview}`)');
    return source.slice(0, factory) + assets + adapted + view;
  };
}
