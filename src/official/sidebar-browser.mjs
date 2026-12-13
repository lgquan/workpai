import { randomUUID } from 'node:crypto';
import { session } from 'electron';

const bootstrap = 'about:blank#';
const bingHosts = ['www.bing.com', 'cn.bing.com', 'bing.com'];
const partition = 'persist:workpai-sidebar-browser';
let browserSession;

function pageUrl(value) {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : undefined;
}

// Bing's desktop header and results use fixed widths even in a narrow viewport.
const bingResultsCss = `
@media (max-width: 1199px) {
  html, body, #b_header, #b_content {
    min-width: 0 !important;
  }

  html {
    overflow-x: clip !important;
  }

  body {
    width: auto !important;
    max-width: 100% !important;
    overflow-x: clip !important;
  }

  #b_header, #b_content, #b_footer {
    box-sizing: border-box !important;
    width: 100% !important;
    padding-inline: 16px !important;
    /* Keep off-screen carousel slides and desktop-positioned widgets inside their section. */
    overflow-x: clip !important;
  }

  #sb_form, #sb_form .b_searchboxForm {
    display: flex !important;
    align-items: center !important;
    box-sizing: border-box !important;
    width: 100% !important;
    min-width: 0 !important;
    margin-inline: 0 !important;
  }

  #sb_form .b_logoArea {
    display: none !important;
  }

  #sb_form_q {
    flex: 1 !important;
    width: auto !important;
    min-width: 0 !important;
  }

  #sw_as {
    max-width: 100% !important;
    margin-inline: 0 !important;
  }

  #id_h {
    float: none !important;
    width: fit-content !important;
    max-width: 100% !important;
    margin-inline-start: auto !important;
  }

  #b_notificationContainer {
    max-width: 100% !important;
  }

  #b_header .b_scopebar {
    width: auto !important;
    margin-inline: 0 !important;
  }

  #b_header .b_scopebar ul, #b_footer ul {
    width: auto !important;
    white-space: normal !important;
  }

  #b_content {
    display: block !important;
  }

  #b_content :is(main, aside),
  #b_content :has(:is(#b_results, #b_context, #b_dynRail)),
  #b_content :is(#b_results, #b_context, #b_dynRail, #b_tween, #b_pole) {
    display: block !important;
    box-sizing: border-box !important;
    width: 100% !important;
    min-width: 0 !important;
    max-width: 100% !important;
    margin-inline: 0 !important;
    padding-inline: 0 !important;
  }

  #b_results > li, #b_context > li {
    box-sizing: border-box !important;
    min-width: 0 !important;
    max-width: 100% !important;
    overflow-wrap: anywhere !important;
  }

  #b_results .b_caption :is(.b_lineclamp2, .b_lineclamp3, .b_lineclamp4) {
    -webkit-line-clamp: unset !important;
    line-clamp: none !important;
  }

  #b_footerItems {
    padding-inline: 0 !important;
  }
}
`;

function sharedBrowserSession() {
  if (browserSession) return browserSession;
  browserSession = session.fromPartition(partition);
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.setPermissionRequestHandler((_sender, _permission, callback) => callback(false));
  browserSession.setDevicePermissionHandler(() => false);
  browserSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  browserSession.on('will-download', event => event.preventDefault());
  browserSession.webRequest.onBeforeRequest(({ url, resourceType }, callback) => {
    const target = URL.parse(url);
    // The guest partition has no access to the app protocol, including through subresources.
    const secondaryScheme = resourceType !== 'mainFrame' && ['about:', 'data:', 'blob:', 'ws:', 'wss:'].includes(target?.protocol);
    const allowed = secondaryScheme || Boolean(pageUrl(url)) || url.startsWith(bootstrap);
    callback({ cancel: !allowed });
  });
  return browserSession;
}

// The lease contract comes from DSH's Desktop Browser guest implementation (MIT).
export function bindSidebarBrowser(owner, history) {
  const sharedSession = sharedBrowserSession();
  const guests = new Map();

  async function release(lease) {
    const reservation = guests.get(lease);
    guests.delete(lease);
    const guest = reservation?.guest;
    if (!guest || guest.isDestroyed()) return;
    const destroyed = new Promise(resolve => guest.once('destroyed', resolve));
    guest.close({ waitForBeforeUnload: false });
    await destroyed;
  }

  function releaseAll() {
    for (const lease of guests.keys()) void release(lease).catch(error => console.error(error.message));
  }

  owner.on('will-attach-webview', (event, preferences, params) => {
    const lease = params.src?.startsWith(bootstrap) ? params.src.slice(bootstrap.length) : undefined;
    const reservation = guests.get(lease);
    if (!reservation || reservation.attached || params.partition !== partition) {
      event.preventDefault();
      return;
    }
    reservation.attached = true;
    for (const key of Object.keys(preferences)) {
      if (key !== 'disablePopups') delete preferences[key];
    }
    Object.assign(preferences, {
      partition, sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, plugins: false,
      navigateOnDragDrop: false, disableDialogs: true, devTools: false,
    });
    params.httpreferrer = '';
  });

  owner.on('did-attach-webview', (_event, guest) => {
    let lease;
    guest.once('dom-ready', () => {
      const initial = guest.getURL();
      lease = initial.startsWith(bootstrap) ? initial.slice(bootstrap.length) : undefined;
      const reservation = guests.get(lease);
      if (!reservation?.attached || sharedSession !== guest.session || reservation.guest) {
        guest.close({ waitForBeforeUnload: false });
        return;
      }
      reservation.guest = guest;
      guest.once('destroyed', () => guests.delete(lease));
    });
    guest.on('dom-ready', () => {
      const url = pageUrl(guest.getURL());
      if (guests.get(lease)?.guest !== guest || url?.pathname !== '/search' || !bingHosts.includes(url.hostname)) return;
      void guest.insertCSS(bingResultsCss, { cssOrigin: 'user' }).catch(() => {});
    });
    guest.setWindowOpenHandler(({ url, postBody }) => {
      const target = pageUrl(url);
      if (target && postBody === undefined && guests.get(lease)?.guest === guest && !owner.isDestroyed()) {
        owner.send('official:browser-open-requested', { lease, url: target.href });
      }
      return { action: 'deny' };
    });
    const restrictNavigation = event => {
      if (event.isMainFrame && !pageUrl(event.url)) event.preventDefault();
    };
    guest.on('will-frame-navigate', restrictNavigation);
    guest.on('will-redirect', restrictNavigation);
    guest.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback(); });
    function recordVisit() {
      if (guests.get(lease)?.guest !== guest) return;
      const url = pageUrl(guest.getURL());
      if (url && url.href.length <= 4096) history.record(url.href, guest.getTitle().trim().slice(0, 300));
    }
    guest.on('did-finish-load', recordVisit);
    guest.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (isMainFrame && !guest.isLoadingMainFrame()) recordVisit();
    });
  });

  owner.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) releaseAll();
  });
  owner.on('render-process-gone', releaseAll);
  owner.once('destroyed', releaseAll);

  return {
    acquire(workspace) {
      if (typeof workspace !== 'string' || !/^(?:cwd|session):.+$/su.test(workspace) || workspace.length > 4096) {
        throw new Error('浏览器工作区无效。');
      }
      const lease = randomUUID();
      guests.set(lease, { attached: false });
      return { lease, partition };
    },
    release,
    guest: lease => guests.get(lease)?.guest,
  };
}
