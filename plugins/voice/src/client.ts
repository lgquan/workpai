import { parseSpeechTags, SpeechTagParser } from './call-text.js';
import type { VoiceTtsFailureCode } from './voice-types.js';

window.__ModuleLoader__.load({
  id: 'voice',
  factory: (require) => {
    const module: { exports: Partial<ClientPlugin> } = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const { MarkdownText, Tooltip, Switch, IconCopyOutlineRegular, IconCheckOutlineRegular, useClipboardCopy } = require('@deepseek-ai/dsh-client-ui-primitives');
    let uiLocale: ClientContext['locale'];
    const subscribeLanguage = (notify: () => void) => uiLocale.subscribe(notify);
    const currentLanguage = () => uiLocale.getSnapshot().active;
    const useUiLocale = () => React.useSyncExternalStore(subscribeLanguage, currentLanguage);
    function uiText(zh: string, en: string, ...values: unknown[]) {
      const text = uiLocale.resolveText({ zh, en });
      return values.length ? text.replace(/\{(\d+)\}/gu, (_, index) => String(values[Number(index)])) : text;
    }
    const markdownLabels: ClientMarkdownProps['labels'] = {
      code: {
        get copyLabel() { return uiText('复制', 'Copy'); },
        get copiedLabel() { return uiText('已复制', 'Copied'); },
        toolbarLabels: {
          get codeLabel() { return uiText('代码', 'Code'); },
          get wrapLabel() { return uiText('自动换行', 'Wrap lines'); },
          get unwrapLabel() { return uiText('取消自动换行', 'Unwrap lines'); },
        },
      },
      get footnotes() { return uiText('脚注', 'Footnotes'); },
    };
    const search = new URLSearchParams(window.location.search);
    const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const nativeMode = (fragment.get('screenVoiceNative') || search.get('screenVoiceNative')) === '1';
    const nativeSessionId = String(fragment.get('screenVoiceSession') || search.get('screenVoiceSession') || '').trim();
    const desktop = window.screenVoiceDesktop;
    const projectCall = nativeSessionId.startsWith('workpai-claude-');
    const API_HEADER = { 'content-type': 'application/json', 'x-workpai-screen-voice': '1' };
    const settingsPath = '/screen-voice/settings';

    const css = `
      .dsc-reply-action{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
      .dsc-reply-action svg{width:calc(17px + var(--dsh-content-font-delta,0px));height:calc(17px + var(--dsh-content-font-delta,0px))}
      .dsc-read-message[aria-disabled=true]{opacity:.4;cursor:default}
      .dsc-reply-action:not([aria-disabled=true]):hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
      .dsc-read-message[data-playing]{pointer-events:auto}
      .dsc-reply-action:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
      .dsc-live-reply-actions{display:flex;align-items:center;gap:8px;padding-block-start:12px}
      @media (hover:hover) {
        .workpai-router-turn:not(:has(>.workpai-router-bubble:hover))
          >.dsc-live-reply-actions[data-reveal-on-hover]:not(:hover,:has(:focus-visible)){
          opacity:0;pointer-events:none
        }
        .workpai-router-turn:not(:has(>.workpai-router-bubble:hover))
          >.dsc-live-reply-actions[data-reveal-on-hover]:not(:hover,:has(:focus-visible)) .dsc-read-message{
          pointer-events:none
        }
      }
      .dsc-auto-read-switch[aria-checked='true']{background:var(--dsw-alias-state-success-primary)}
      .dsc-read-wave{display:inline-flex;align-items:center;justify-content:center;gap:2px;width:14px;height:12px;color:var(--dsw-alias-brand-primary)}
      .dsc-read-wave span{width:2px;height:5px;border-radius:2px;background:currentColor;animation:dsc-read-wave .82s ease-in-out infinite alternate}
      .dsc-read-wave span:nth-child(2){height:7px;animation-delay:-.49s}
      .dsc-read-wave span:nth-child(3){height:12px;animation-delay:-.16s}
      .dsc-read-wave span:nth-child(4){height:5px;animation-delay:-.65s}
      @keyframes dsc-read-wave{0%,100%{transform:scaleY(.45)}48%{transform:scaleY(1)}72%{transform:scaleY(.65)}}
      .dsc-toggle{align-items:center;justify-content:center;display:inline-flex;width:28px;height:28px;padding:0;border:0;border-radius:8px;cursor:pointer;color:var(--dsw-alias-label-secondary,#69707d);background:transparent}
      .dsc-toggle:hover,.dsc-toggle:focus-visible{color:var(--dsw-alias-label-primary,#15171c);background:var(--dsw-alias-interactive-bg-hover,rgba(20,24,32,.07))}.dsc-toggle:disabled{opacity:.48;cursor:wait}
      html[data-screen-voice-native="1"]{color-scheme:light!important}html[data-screen-voice-native="1"],html[data-screen-voice-native="1"] body{width:100%;height:100%;margin:0;overflow:hidden;background:transparent!important;color:#191b20}html[data-screen-voice-native="1"] body{font-family:"Segoe UI","Microsoft YaHei UI",sans-serif}
      html[data-screen-voice-native="1"] body *{visibility:hidden!important}html[data-screen-voice-native="1"] body .dsc-call-shell,html[data-screen-voice-native="1"] body .dsc-call-shell *{visibility:visible!important}
      .dsc-call-shell{position:fixed;inset:0;z-index:2147483600;display:flex;flex-direction:column;box-sizing:border-box;padding:0 7px 6px;border-radius:22px;background:linear-gradient(155deg,#fcfdff,#f3f5f9);-webkit-backdrop-filter:blur(28px) saturate(1.1);backdrop-filter:blur(28px) saturate(1.1);color:#191b20}
      html[data-screen-voice-native="1"] .dsc-call-shell{inset:22px auto auto 22px;width:280px;height:420px;box-shadow:0 4px 8px rgba(25,28,36,.16),0 7px 18px rgba(25,28,36,.14)}
      html[data-screen-voice-native="1"] .dsc-call-shell[data-compact="true"]{inset:12px auto auto 12px;width:192px;height:40px;box-shadow:0 3px 6px rgba(25,28,36,.17),0 4px 10px rgba(25,28,36,.12)}
      html[data-screen-voice-native="1"] .dsc-call-shell[data-compact="true"][data-compact-logo] { width: 232px; }
      .dsc-call-head{position:relative;height:30px;display:flex;align-items:center;justify-content:center;flex:0 0 auto;cursor:move;user-select:none}.dsc-call-title{font-size:10.5px;font-weight:500;color:#555d68}.dsc-window-drag{position:absolute;left:0;top:0;width:12px;height:100%;cursor:move}
      .dsc-call-head,.dsc-window-drag{-webkit-app-region:drag}.dsc-window-actions{-webkit-app-region:no-drag}
      .dsc-call-head[data-has-logo] {
        box-sizing: border-box;
        height: 46px;
        padding-top: 12px;
      }
      .dsc-call-header-logo {
        width: 28px;
        height: 28px;
        object-fit: contain;
        pointer-events: none;
      }
      .dsc-call-head[data-has-logo] .dsc-call-title {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
      }
      .dsc-compact-logo {
        -webkit-app-region: drag;
        display: grid;
        flex: 0 0 28px;
        height: 28px;
        place-items: center;
        cursor: move;
        user-select: none;
      }
      .dsc-compact-logo img {
        width: 25px;
        height: 25px;
        object-fit: contain;
        pointer-events: none;
      }
      .dsc-call-transcript{flex:1;min-height:0;overflow-y:auto;padding:6px 3px;scrollbar-width:thin;display:flex;flex-direction:column;gap:7px}
      .dsc-call-empty{margin:auto 10px;text-align:center;color:#292d34;font-size:13px;line-height:1.55}.dsc-call-empty small{display:block;margin-top:3px;font-size:9.5px;color:#5b636e}
      .dsc-controls .dsc-control-mouse[data-active=true] { color: #246548; background: #dcece3; }
      .dsc-control:focus-visible { outline: 2px solid #347865; outline-offset: 1px; }
      .dsc-interrupt:focus-visible {
        outline: 2px solid #347865;
        outline-offset: 1px;
      }
      .dsc-controls .dsc-interrupt-slot { gap: 8px; }
      .dsc-controls .dsc-command-resume { background: #dcece3; color: #246548; }
      .dsc-controls .dsc-command-stop { color: #ad352f; }
      .dsc-call-notices { display: contents; }
      .dsc-composer[data-desktop] .dsc-input {
        max-height: 54px;
        overflow-y: auto!important;
      }
      .dsc-composer[data-desktop]:focus-within { border-color: #86bda8; }
      .dsc-composer[data-desktop] .dsc-send { background: #246548; }
      .dsc-message{display:flex;flex-direction:column;max-width:89%;color:#191b20;font-size:12.5px;line-height:1.45;white-space:pre-wrap;word-break:break-word}.dsc-message-user{align-self:flex-end;align-items:flex-end}.dsc-message-assistant{align-self:stretch;align-items:stretch;max-width:100%;min-width:0}
      .dsc-bubble{padding:6px 8px;border-radius:12px}.dsc-message-user .dsc-bubble{background:rgba(229,233,239,.92);border:1px solid rgba(255,255,255,.78);border-bottom-right-radius:4px}.dsc-message-assistant .dsc-bubble{padding:6px 2px;background:transparent}.dsc-live{opacity:1}
      .dsc-caption-provisional{color:#515b68;text-decoration:underline dotted;text-underline-offset:2px}
      .dsc-copy{align-self:flex-start;display:inline-flex;align-items:center;gap:3px;height:26px;margin:1px 0 2px;padding:0 7px;border:0;border-radius:8px;background:transparent;box-shadow:none;color:#5f6874;font:11.5px/1 "Segoe UI","Microsoft YaHei UI",sans-serif;cursor:pointer}.dsc-copy:hover{background:rgba(28,33,42,.055);color:#252930}.dsc-copy:focus-visible{outline:2px solid #85b2e6;outline-offset:1px;background:rgba(28,33,42,.055)}
      .dsc-markdown{min-width:0;white-space:normal;overflow-wrap:anywhere;--dsw-alias-label-primary:#191b20;--dsw-alias-label-secondary:#5b636e;--dsw-alias-label-tertiary:#5b636e;--dsw-alias-label-caption:#a8b0bc;--dsw-alias-border-l1:#dce1e8;--dsw-alias-markdown-inline-code:#e6eaf0;--dsw-alias-brand-primary:#2169bf;--dsw-radius-sm:4px}
      .dsc-message .dsc-markdown>div{font:inherit;color:inherit}.dsc-message .dsc-markdown p{margin:0 0 7px}.dsc-message .dsc-markdown strong{font-weight:650}.dsc-message .dsc-markdown :is(h1,h2,h3,h4,h5,h6){margin:10px 0 5px;font:650 13px/1.5 "Segoe UI","Microsoft YaHei UI",sans-serif;color:inherit}.dsc-message .dsc-markdown :is(h1,h2){font-size:14px}
      .dsc-message .dsc-markdown :is(ul,ol){margin:5px 0 7px;padding-left:20px}.dsc-message .dsc-markdown li{margin:3px 0}.dsc-message .dsc-markdown li>p{margin:0}.dsc-message .dsc-markdown li>:is(ul,ol){margin:3px 0}.dsc-message .dsc-markdown li::marker{color:#5b636e;line-height:inherit}.dsc-message .dsc-markdown blockquote{margin:7px 0;padding-left:9px;border-left:2px solid #b6beca;color:#5b636e}.dsc-message .dsc-markdown hr{margin:9px 0;border:0;border-top:1px solid #dce1e8}
      .dsc-message .dsc-markdown a{color:#2169bf}.dsc-message .dsc-markdown code{white-space:pre-wrap;overflow-wrap:anywhere}.dsc-message .dsc-markdown :not(pre)>code{display:inline;padding:1px 4px;border:1px solid #dce1e8;border-radius:4px;background:#e6eaf0;color:#303744;font-family:Consolas,"Courier New",monospace}.dsc-message .dsc-markdown :is(pre,table){max-width:100%;overflow-x:auto}.dsc-message .dsc-markdown img{max-width:100%;height:auto}.dsc-message .dsc-markdown>div>:first-child{margin-top:0}.dsc-message .dsc-markdown>div>:last-child{margin-bottom:0}
      .dsc-message .dsc-markdown .md-code-block{min-width:0;max-width:100%;margin:8px 0;overflow:hidden;border:1px solid #dce1e8;border-radius:10px;background:#eef1f6;--dsl-code-block-background:#eef1f6;--dsl-code-block-banner-background-color:#e6eaf1;--dsl-code-block-content-font:11px/1.6 Consolas,"Courier New",monospace;--shiki-background:#eef1f6;--shiki-foreground:#303744;--shiki-token-keyword:#8250b5;--shiki-token-constant:#0550ae;--shiki-token-function:#6639ba;--shiki-token-string-expression:#0a5c36;--shiki-token-comment:#6a737d;--shiki-token-punctuation:#57606a;--shiki-token-parameter:#953800;--shiki-token-link:#2169bf}
      .dsc-message .dsc-markdown [data-code-block-banner]{position:static;min-height:24px;padding:3px 10px;background:#e6eaf1;color:#5b636e;font:11px/18px "Segoe UI","Microsoft YaHei UI",sans-serif}.dsc-message .dsc-markdown [data-code-block-banner] button{display:none}
      .dsc-message .dsc-markdown pre{box-sizing:border-box;min-width:0;max-width:100%;padding:10px 12px;font:11px/1.6 Consolas,"Courier New",monospace;overflow-x:auto;white-space:pre;overflow-wrap:normal;word-break:normal;scrollbar-width:thin}.dsc-message .dsc-markdown pre code,.dsc-message .dsc-markdown pre .line{white-space:pre;overflow-wrap:normal;word-break:normal}
      .dsc-call-progress{display:flex;align-items:center;gap:6px;flex:none;min-height:18px;padding:1px 5px 4px;color:#2169bf;font:11.5px/18px "Segoe UI","Microsoft YaHei UI",sans-serif;white-space:nowrap}.dsc-call-progress-text{min-width:0;overflow:hidden;text-overflow:ellipsis;animation:dsc-progress-pulse 1.8s ease-in-out infinite}.dsc-call-progress-time{flex:none;font-variant-numeric:tabular-nums}@keyframes dsc-progress-pulse{50%{opacity:.56}}@media(prefers-reduced-motion:reduce){.dsc-call-progress-text{animation:none}}
      .dsc-call-error{margin:0 8px 8px;padding:8px 10px;border-radius:10px;background:#fff1f0;color:#a52a24;font-size:12px;text-align:center}.dsc-call-retry{margin-left:8px;padding:2px 7px;border:0;border-radius:6px;background:rgba(165,42,36,.1);color:inherit;cursor:pointer}
      .dsc-call-empty .dsc-call-retry { display: block; margin: 8px auto 0; background: #dcece3; color: #246548; }
      .dsc-approval{margin:0 3px 7px;padding:7px 9px;border:1px solid rgba(177,122,18,.18);border-radius:10px;background:rgba(255,242,199,.72);color:#6d4b0c;box-shadow:0 4px 14px rgba(99,67,10,.05)}.dsc-approval-title{font-size:11.5px;font-weight:650;line-height:1.3}.dsc-approval-detail{margin-top:2px;font-size:10.5px;line-height:1.35;color:#8a651f}
      .dsc-composer{box-sizing:content-box;display:flex;align-items:flex-end;flex-shrink:0;gap:4px;min-height:36px;padding:4px 4px 4px 9px;border:1px solid rgba(255,255,255,.9);border-radius:13px;background:rgba(255,255,255,.72);box-shadow:0 5px 18px rgba(27,33,44,.07),inset 0 1px 0 rgba(255,255,255,.92);-webkit-backdrop-filter:blur(24px) saturate(1.12);backdrop-filter:blur(24px) saturate(1.12)}
      .dsc-input{box-sizing:border-box;flex:1;min-width:0;min-height:36px;max-height:92px;overflow-y:hidden;resize:none;border:0;outline:0;background:transparent;color:#191b20;font:12px/1.4 "Segoe UI","Microsoft YaHei UI",sans-serif;padding:9.6px 0}.dsc-input::placeholder{color:#5b636e;opacity:1}
      .dsc-send{width:24px;height:24px;margin-bottom:6px;flex:0 0 auto;border:0;border-radius:50%;display:flex;align-items:center;justify-content:center;background:rgba(34,37,43,.88);color:white;cursor:pointer}.dsc-send:disabled{opacity:.24;cursor:default}
      .dsc-controls{height:34px;display:flex;align-items:center;justify-content:space-between;padding:0 3px;flex:0 0 auto}.dsc-interrupt-slot{min-width:72px;display:flex;align-items:center}.dsc-interrupt{height:24px;padding:0 4px;border:0;border-radius:7px;display:flex;align-items:center;gap:5px;background:transparent;color:#5f6874;font:11.5px/1 "Segoe UI","Microsoft YaHei UI",sans-serif;cursor:pointer}.dsc-interrupt:hover{background:rgba(255,255,255,.62);color:#252930}.dsc-control-group{margin-left:auto;display:flex;align-items:center;gap:12px}.dsc-control{position:relative;width:24px;height:24px;padding:0;border:0;border-radius:7px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:#5f6874;background:transparent;box-shadow:none;transition:color .15s ease,background .15s ease}
      .dsc-control:hover{background:rgba(255,255,255,.62);color:#252930}.dsc-control[data-active="true"]{color:#2169bf;background:transparent}.dsc-control-mic[data-active="true"]{color:#2c7040;background:transparent}.dsc-control-mic[data-muted="true"]{color:#d44840;background:rgba(212,72,64,.1)}.dsc-control-mic[data-muted="true"]:hover{color:#b9342e;background:rgba(212,72,64,.16)}.dsc-control-end{color:#d44840}.dsc-control-end:hover{color:#b9342e;background:rgba(255,228,225,.68)}
      .dsc-control:disabled{opacity:.45;cursor:default;background:transparent}
      .dsc-finish-speech{flex:none;align-self:center;margin:0 0 5px;padding:8px 18px;border:0;border-radius:10px;background:transparent;color:#626872;font:13px/1.3 "Segoe UI","Microsoft YaHei UI",sans-serif;cursor:pointer}
      .dsc-finish-speech:hover{background:rgba(255,255,255,.38);color:#363b43}.dsc-finish-speech:focus-visible{outline:2px solid #85b2e6;outline-offset:1px}
      .dsc-context-menu{position:fixed;z-index:2147483647;min-width:72px;box-sizing:border-box;padding:4px;border:1px solid #d5d9df;border-radius:8px;background:#fff;color:#202228;box-shadow:0 8px 24px rgba(20,24,32,.18)}.dsc-context-menu button{width:100%;height:28px;padding:0 12px;border:0;border-radius:5px;background:transparent;color:#202228;font:12px/1 "Segoe UI","Microsoft YaHei UI",sans-serif;text-align:left;cursor:pointer}.dsc-context-menu button:hover,.dsc-context-menu button:focus-visible{outline:0;background:#e3edf9;color:#172033}
      .dsc-settings{list-style:none;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);transition:border-color .16s,background .16s}.dsc-settings:hover,.dsc-settings[data-open="true"]{border-color:var(--dsw-alias-label-dimmed)}.dsc-settings[data-open="true"]{background:var(--dsw-alias-bg-layer-2)}
      h2.dsc-settings-name{margin:0}
      .dsc-settings-head{display:flex;width:100%;box-sizing:border-box;align-items:center;gap:12px;padding:14px 16px;border:0;border-radius:12px;background:transparent;color:inherit;font:inherit;text-align:left}.dsc-settings-head-text{display:flex;min-width:0;flex:1;flex-direction:column;gap:4px}.dsc-settings-name{color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:1.4}.dsc-settings-description{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:1.5}.dsc-settings-pending,.dsc-settings-badge{flex:none;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500;line-height:17px;white-space:nowrap}.dsc-settings-badge-muted{padding:1px 8px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:17px;white-space:nowrap}
      .dsc-settings-body{margin:0 16px;padding-bottom:8px;border-top:1px solid var(--dsw-alias-border-l2)}.dsc-settings-field{display:flex;flex-direction:column;gap:6px;padding:12px 0}.dsc-settings-field-head{display:flex;align-items:center;gap:8px}.dsc-settings-label{min-width:0;flex:1;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.5}.dsc-settings-input{box-sizing:border-box;width:100%;height:34px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.5}.dsc-settings-input:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none}.dsc-settings-input:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}.dsc-settings-hint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}.dsc-settings-provider{padding:2px 0 4px;border-top:1px solid var(--dsw-alias-border-l2)}.dsc-settings-provider-head{display:flex;align-items:center;gap:8px;padding-top:12px}.dsc-settings-provider-name{min-width:0;flex:1;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:1.5}.dsc-settings-provider-price{flex:none;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.5}
      .dsc-settings-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:12px 0 4px;border-top:1px solid var(--dsw-alias-border-l2)}.dsc-settings-status{min-width:0;flex:1;margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}.dsc-settings-status[data-error="true"]{color:var(--dsw-alias-label-error)}.dsc-settings-discard,.dsc-settings-save{padding:5px 14px;appearance:none;border:1px solid transparent;border-radius:8px;font:inherit;font-size:13px;line-height:1.5;cursor:pointer}.dsc-settings-discard{border-color:var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary)}.dsc-settings-discard:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed);color:var(--dsw-alias-label-primary)}.dsc-settings-save{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}.dsc-settings-discard:disabled,.dsc-settings-save:disabled{opacity:.4;cursor:default}.dsc-settings-discard:focus-visible,.dsc-settings-save:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
      .dsc-dictionary{box-sizing:border-box;width:min(520px,calc(100vw - 32px));max-height:calc(100dvh - 32px);padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:0 18px 54px #0004}
      .dsc-dictionary::backdrop{background:#0006}.dsc-dictionary-panel{box-sizing:border-box;display:flex;flex-direction:column;height:min(600px,calc(100dvh - 34px));gap:12px;padding:16px}
      .dsc-dictionary-header,.dsc-dictionary-prompt,.dsc-dictionary-actions,.dsc-dictionary-row{display:flex;align-items:center;gap:8px}
      .dsc-dictionary-header{justify-content:space-between;flex-wrap:wrap}.dsc-dictionary-header h2{margin:0;font-size:16px;font-weight:600}
      .dsc-dictionary-header .dsc-dictionary-actions{flex:0 1 268px;min-width:0;margin-left:auto}.dsc-dictionary-search{flex:1 1 0;min-width:0}.dsc-dictionary-header button{flex:none;white-space:nowrap}
      .dsc-dictionary-prompt{flex-wrap:wrap}.dsc-dictionary-prompt input{flex:1 1 120px;min-width:0}.dsc-dictionary-prompt span{flex:1 0 130px;font-size:13px}
      .dsc-dictionary-error{margin:4px 0 0;color:var(--dsw-alias-label-error);font-size:12px}.dsc-dictionary-list{flex:1;min-height:0;overflow:auto}
      .dsc-dictionary-list ul{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin:0;padding:0;list-style:none}
      @media (max-width:380px){.dsc-dictionary-list ul{grid-template-columns:minmax(0,1fr)}}
      .dsc-dictionary-row{min-width:0;padding:3px 8px 3px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-3)}
      .dsc-dictionary-row .dsc-dictionary-editor{flex:1;min-width:0}.dsc-dictionary-row .dsc-dictionary-prompt{flex-wrap:nowrap}.dsc-dictionary-row .dsc-dictionary-prompt input{flex:1;height:32px;padding:0 6px}
      .dsc-dictionary-row:hover,.dsc-dictionary-row:focus-within{background:var(--dsw-alias-bg-layer-2)}
      .dsc-dictionary-word{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px}
      .dsc-dictionary-icon{display:grid;place-items:center;width:32px;height:32px;flex:none;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
      .dsc-dictionary-icon:hover{background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary)}.dsc-dictionary-icon:disabled{opacity:.4;cursor:default}
      .dsc-dictionary-icon:focus-visible,.dsc-dictionary-entry:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
      @media (hover:hover) and (pointer:fine){.dsc-dictionary-row-actions{opacity:0}.dsc-dictionary-row:hover .dsc-dictionary-row-actions,.dsc-dictionary-row:focus-within .dsc-dictionary-row-actions{opacity:1}}
      .dsc-dictionary-footer{flex-wrap:wrap}.dsc-dictionary-empty{margin:12px 0;text-align:center;color:var(--dsw-alias-label-secondary);font-size:13px}
      .dsc-dictionary-entry{display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:pointer;text-align:left}.dsc-dictionary-entry span+span{color:var(--dsw-alias-label-secondary)}
      .dsc-window-actions{position:absolute;right:-1px;top:6px;display:flex;gap:2px}.dsc-window-action{width:25px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:#5f6874;display:flex;align-items:center;justify-content:center;cursor:pointer}.dsc-window-action:hover{background:rgba(255,255,255,.7);color:#252930}.dsc-window-close:hover{background:#fbe3e0;color:#b9342e}.dsc-call-title{max-width:150px;margin-right:40px}
      .dsc-call-shell[data-compact="true"]{inset:auto;left:0;top:0;width:192px;height:40px;padding:6px 10px 6px 12px;border-radius:18px;background:#fdfdfe}.dsc-call-shell[data-compact="true"] .dsc-call-head,.dsc-call-shell[data-compact="true"] .dsc-call-transcript,.dsc-call-shell[data-compact="true"] .dsc-call-progress,.dsc-call-shell[data-compact="true"] .dsc-composer,.dsc-call-shell[data-compact="true"] .dsc-interrupt-slot,.dsc-call-shell[data-compact="true"] .dsc-approval,.dsc-call-shell[data-compact="true"] .dsc-call-error{display:none}.dsc-call-shell[data-compact="true"] .dsc-controls{height:100%;padding:0}.dsc-call-shell[data-compact="true"] .dsc-control-group{width:100%;justify-content:space-between;gap:0}.dsc-call-shell[data-compact="true"] .dsc-control{width:28px;height:28px;border-radius:12px;color:#747b86}.dsc-call-shell[data-compact="true"] .dsc-control svg{width:20px;height:20px;stroke-width:1.9}.dsc-call-shell[data-compact="true"] .dsc-control-end{color:#ed574b}.dsc-call-shell[data-compact="true"] .dsc-control-end svg{width:23px;height:23px}.dsc-call-shell[data-compact="true"] .dsc-control[data-active="true"]{color:#3478d5}.dsc-call-shell[data-compact="true"] .dsc-control-mic[data-active="true"]{color:#36865a}.dsc-call-shell[data-compact="true"] .dsc-control-mic[data-muted="true"]{color:#ed574b;background:transparent}.dsc-call-shell[data-compact="true"] .dsc-control-expand{margin-left:8px}.dsc-call-shell[data-compact="true"] .dsc-control-expand::before{content:"";position:absolute;left:-6px;top:6px;width:1px;height:16px;background:#e1e4e9}.dsc-control-speaker[data-active="false"]{color:#9a6570}
    `;

    const tag = document.querySelector<HTMLStyleElement>('style[data-plugin-css="voice"]') || document.createElement('style');
    tag.dataset.pluginCss = 'voice';
    tag.textContent = css;
    if (!tag.isConnected) document.head.appendChild(tag);

    function svg(paths: string[], size = 18, strokeWidth = 1.7) {
      return React.createElement('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        ...paths.map((path, index) => React.createElement('path', { key: index, d: path })));
    }
    const icons = {
      mouse: () => svg(['M5 9a7 7 0 0 1 14 0v6a7 7 0 0 1-14 0Z', 'M12 6v4']),
      screen: () => svg(['M5 5h14a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z', 'M9 21h6', 'M12 17.5V21'], 18),
      /*!
       * Lucide Phone (https://lucide.dev/icons/phone)
       * ISC License
       *
       * Copyright (c) 2026 Lucide Icons and Contributors
       *
       * Permission to use, copy, modify, and/or distribute this software for any
       * purpose with or without fee is hereby granted, provided that the above
       * copyright notice and this permission notice appear in all copies.
       *
       * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
       * WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
       * MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
       * ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
       * WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
       * ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
       * OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
       */
      phoneOutline: () => svg([
        'M13.832 16.568a1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 6.392 6.384',
      ], 18, 2),
      speaker: () => svg(['M11 4 6 8H3v8h3l5 4V4Z', 'M15 8a6 6 0 0 1 0 8', 'M18 5a10 10 0 0 1 0 14']),
      speakerOff: () => svg(['M11 4 6 8H3v8h3l5 4V4Z', 'm16 9 6 6', 'm22 9-6 6']),
      minimize: () => svg(['M5 12h14'], 14),
      close: () => svg(['m6 6 12 12', 'M18 6 6 18'], 14),
      expand: () => svg(['M14 4h6v6', 'm20 4-7 7', 'M10 20H4v-6', 'm4 20 7-7'], 15),
      mic: (size?: number) => svg(['M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z', 'M5.5 10.5a6.5 6.5 0 0 0 13 0', 'M12 17v4', 'M9 21h6'], size),
      muted: () => svg(['M9 8v3a3 3 0 0 0 4.8 2.4', 'M15 9V6a3 3 0 0 0-5.7-1.3', 'M5.5 10.5A6.5 6.5 0 0 0 17 13', 'M12 17v4', 'M9 21h6', 'M3 3l18 18']),
      phone: () => React.createElement('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'currentColor', 'aria-hidden': true }, React.createElement('path', { d: 'M12 7C7.8 7 4.05 8.6 1.22 11.22a1 1 0 0 0-.02 1.44l2.1 2.1c.3.3.75.38 1.13.19l2.85-1.42a1 1 0 0 0 .55-.9v-2.2a16.4 16.4 0 0 1 8.34 0v2.2c0 .38.21.73.55.9l2.85 1.42c.38.19.84.11 1.13-.19l2.1-2.1a1 1 0 0 0-.02-1.44C19.95 8.6 16.2 7 12 7Z' })),
      stop: () => React.createElement('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, 'aria-hidden': true }, React.createElement('circle', { cx: 12, cy: 12, r: 9 }), React.createElement('rect', { x: 9, y: 9, width: 6, height: 6, rx: 1, fill: 'currentColor', stroke: 'none' })),
      send: () => svg(['M12 19V5', 'M6.5 10.5 12 5l5.5 5.5'], 13),
      copy: () => svg(['M8 8h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z', 'M10 8V5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-1'], 14),
    };

    const activityLabels: Record<ClientCallActivity['phase'], string> = {
      get queued() { return uiText('正在等待处理...', 'Waiting…'); },
      get thinking() { return uiText('正在深度求索中...', 'Thinking…'); },
      get responding() { return uiText('正在回复...', 'Replying…'); },
      get tool() { return uiText('正在调用工具...', 'Using a tool…'); },
      get approval() { return uiText('等待权限确认...', 'Waiting for approval…'); },
      get completed() { return uiText('已完成', 'Completed'); },
      get interrupted() { return uiText('已中断', 'Interrupted'); },
      get failed() { return uiText('处理失败', 'Failed'); },
    };
    function activityBusy(activity: ClientCallActivity) {
      return !['completed', 'interrupted', 'failed'].includes(activity.phase);
    }

    function markdown(text: string, streaming: boolean) {
      return React.createElement('div', { className: 'dsc-markdown' },
        React.createElement(MarkdownText, { text, streaming, variant: 'body', omitHtml: true, labels: markdownLabels }));
    }

    function presentedSpeechText(text: string, streaming = false): string {
      if (!text.includes('[')) return text;
      return streaming ? new SpeechTagParser().push(text).text : parseSpeechTags(text).text;
    }

    function presentAssistantBlocks(blocks: readonly ClientChatBlock[], streaming: boolean): readonly ClientChatBlock[] {
      let presented: ClientChatBlock[] | undefined;
      blocks.forEach((block, index) => {
        if (block.kind !== 'text' || typeof block.text !== 'string') return;
        const text = presentedSpeechText(block.text, streaming);
        if (text === block.text) return;
        presented ??= blocks.slice();
        presented[index] = { ...block, text };
      });
      return presented ?? blocks;
    }

    function presentAssistantNode(node: ClientChatNode): ClientChatNode {
      const { data } = node;
      if (node.kind === 'assistant-step' && data.blocks) {
        const blocks = presentAssistantBlocks(data.blocks, data.status === 'running');
        return blocks === data.blocks ? node : { ...node, data: { ...data, blocks } };
      }
      const { closing } = data;
      if (node.kind === 'turn-tail' && closing?.blocks) {
        const blocks = presentAssistantBlocks(closing.blocks, false);
        return blocks === closing.blocks ? node : { ...node, data: { ...data, closing: { ...closing, blocks } } };
      }
      return node;
    }

    function installSpeechTagRendering(slots: ClientContext['slots']): () => void {
      const name = 'conversation.chat.node';
      // Keep the host entries and their exclusive child slots intact.
      const replacements = new Map<ClientChatEntry, { original: ClientChatRenderer; wrapper: ClientChatRenderer }>();
      const restore = (entry: ClientChatEntry, replacement: { original: ClientChatRenderer; wrapper: ClientChatRenderer }) => {
        if (entry.component === replacement.wrapper) entry.component = replacement.original;
        replacements.delete(entry);
      };
      const update = () => {
        const entries = new Set(slots.entriesOfSlot?.(name));
        for (const [entry, replacement] of replacements) {
          if (!entries.has(entry)) restore(entry, replacement);
        }
        for (const entry of entries) {
          if ((entry.options.key !== 'assistant-step' && entry.options.key !== 'turn-tail') || replacements.has(entry)
            || !Object.getOwnPropertyDescriptor(entry, 'component')?.writable) continue;
          const original = entry.component;
          const wrapper: ClientChatRenderer = props => React.createElement(original, { ...props, node: presentAssistantNode(props.node) });
          entry.component = wrapper;
          replacements.set(entry, { original, wrapper });
        }
      };
      const unsubscribe = slots.subscribe?.(name, update);
      update();
      return () => {
        unsubscribe?.();
        for (const [entry, replacement] of replacements) restore(entry, replacement);
      };
    }
    function copyText(text: string) {
      const active = document.activeElement as HTMLElement | null;
      const helper = document.createElement('textarea');
      helper.value = text;
      helper.setAttribute('readonly', '');
      helper.style.position = 'fixed';
      helper.style.opacity = '0';
      // Native mode hides the host page outside the call shell. A hidden
      // textarea can report copy success without updating the clipboard.
      (document.querySelector('.dsc-call-shell') || document.body).appendChild(helper);
      helper.select();
      try { return document.execCommand('copy'); }
      catch { return false; }
      finally { helper.remove(); active?.focus?.({ preventScroll: true }); }
    }
    async function postJson<T extends ClientApiResult = ClientApiResult>(path: string, body: unknown): Promise<T> {
      const response = await fetch(path, { method: 'POST', headers: API_HEADER, body: JSON.stringify(body) });
      const result = await response.json().catch(() => ({})) as T;
      if (!response.ok || !result.ok) throw new Error(result.reason || `HTTP ${response.status}`);
      return result;
    }

    function voiceUrl(sessionId: string) {
      const url = new URL('/screen-voice/voice', window.location.href);
      url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('sessionId', sessionId);
      return url;
    }
    function resample(input: Float32Array, fromRate: number, toRate: number): number[] {
      if (fromRate === toRate) return [...input];
      const ratio = fromRate / toRate;
      const result = new Array(Math.floor(input.length / ratio));
      for (let index = 0; index < result.length; index += 1) {
        const position = index * ratio;
        const left = Math.floor(position);
        const fraction = position - left;
        const right = Math.min(left + 1, input.length - 1);
        result[index] = input[left] * (1 - fraction) + input[right] * fraction;
      }
      return result;
    }
    function waitForSocket(socket: ClientVoiceSocket): Promise<void> {
      if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const clean = () => {
          socket.removeEventListener('open', opened);
          socket.removeEventListener('error', failed);
          socket.removeEventListener('close', failed);
        };
        const opened = () => { clean(); resolve(); };
        const failed = () => { clean(); reject(new Error(uiText('无法连接语音服务', 'Could not connect to the voice service'))); };
        socket.addEventListener('open', opened, { once: true });
        socket.addEventListener('error', failed, { once: true });
        socket.addEventListener('close', failed, { once: true });
      });
    }
    function waitForReady(socket: ClientVoiceSocket): Promise<ClientReady> {
      return new Promise<ClientReady>((resolve, reject) => {
        const clean = () => { socket.removeEventListener('message', received); socket.removeEventListener('close', closed); };
        const received = (message: MessageEvent) => {
          if (message.data instanceof ArrayBuffer) return;
          let event;
          try { event = JSON.parse(String(message.data)); } catch { return; }
          clean();
          if (event?.type === 'ready') resolve(event);
          else reject(new Error(event?.message || uiText('语音服务启动失败', 'Voice service failed to start')));
        };
        const closed = () => { clean(); reject(new Error(uiText('语音服务在启动前断开', 'Voice service disconnected before startup'))); };
        socket.addEventListener('message', received);
        socket.addEventListener('close', closed, { once: true });
      });
    }

    type TranscriptionPart = ClientCaptionPart & { live: boolean; failed?: true };
    type TranscriptionGroup = { id: string; parts: TranscriptionPart[] };
    type TranscriptionEvent = Extract<ClientVoiceEvent, { type: `transcription.${string}` }>;

    class PcmPlayer {
      readonly context = new AudioContext();
      private playing = new Set<AudioBufferSourceNode>();
      private playAt = 0;
      private chunks: Uint8Array[] = [];
      private bytes = 0;
      private done = false;

      constructor(private outputAudio: Pick<ClientReady['audio'], 'outputSampleRate' | 'playbackRate'>,
        private onPlaybackEnded = () => {}, private onPlaybackActivity?: (active: boolean) => void) {
        if (onPlaybackActivity) this.context.addEventListener('statechange', () => this.publishPlaybackActivity());
      }

      private publishPlaybackActivity(): void {
        this.onPlaybackActivity?.(this.playing.size > 0 && this.context.state === 'running');
      }

      queue(chunk: Uint8Array): void {
        if (!chunk.byteLength) return;
        this.chunks.push(chunk);
        this.bytes += chunk.byteLength;
        if (this.bytes >= this.outputAudio.outputSampleRate * 0.08) this.flush();
      }

      private flush(): void {
        const sampleBytes = this.bytes - (this.bytes % 2);
        if (!sampleBytes) return;
        const merged = new Uint8Array(this.bytes);
        let offset = 0;
        for (const chunk of this.chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
        this.bytes -= sampleBytes;
        this.chunks = this.bytes ? [merged.slice(sampleBytes)] : [];
        const samples = sampleBytes / 2;
        const buffer = this.context.createBuffer(1, samples, this.outputAudio.outputSampleRate);
        const channel = buffer.getChannelData(0);
        const view = new DataView(merged.buffer, 0, sampleBytes);
        for (let index = 0; index < samples; index++) channel[index] = view.getInt16(index * 2, true) / 32768;
        const node = this.context.createBufferSource();
        const rate = this.outputAudio.playbackRate ?? 1;
        node.playbackRate.value = rate;
        node.buffer = buffer;
        node.connect(this.context.destination);
        const start = Math.max(this.playAt, this.context.currentTime);
        this.playAt = start + buffer.duration / rate;
        this.playing.add(node);
        node.onended = () => {
          this.playing.delete(node);
          this.publishPlaybackActivity();
          this.notifyPlaybackEnded();
        };
        node.start(start);
        this.publishPlaybackActivity();
      }

      begin(): void { this.done = false; }

      finish(): void { this.flush(); this.done = true; this.notifyPlaybackEnded(); }

      private notifyPlaybackEnded(): void {
        if (!this.done || this.playing.size) return;
        this.done = false;
        this.onPlaybackEnded();
      }

      stop(): void {
        this.done = false;
        this.chunks = [];
        this.bytes = 0;
        for (const node of this.playing) { try { node.stop(); } catch { /* ended */ } }
        this.playing.clear();
        this.playAt = this.context.currentTime;
      }
    }

    type OperationAction = 'desktop' | 'stop' | 'pause' | 'resume' | 'exit';

    class CallController {
      declare snapshot: ClientSnapshot;
      declare listeners: Set<() => void>;
      declare messageIndex: Map<string, ClientMessage>;
      readonly transcriptionParts = new Map<string, { group: TranscriptionGroup; part: TranscriptionPart }>();
      declare socket: ClientVoiceSocket | null;
      declare stream: MediaStream | null;
      declare inputContext: AudioContext | null;
      private player: PcmPlayer | null = null;
      private microphoneOwner?: symbol;
      declare source: MediaStreamAudioSourceNode | null;
      declare processor: ScriptProcessorNode | null;
      declare silent: GainNode | null;
      speechSuppressed = false;
      pendingScreenSharingUpdates = 0;
      private pendingSpeakerUpdates = 0;
      private callAudio?: ClientReady['audio'];
      private recoverableError = false;
      private pendingControl?: OperationAction;
      private openingAudio?: { frames: ArrayBuffer[]; samples: number; started: number };
      private desktopMessage = 0;
      constructor() {
        this.snapshot = { state: 'off', muted: false, speakerEnabled: true, screenSharing: false, manualSubmitEnabled: false, spokenPendingTaskIds: [], messages: [], activities: [], approvals: [], error: null };
        this.listeners = new Set();
        this.messageIndex = new Map();
        this.socket = null;
        this.stream = null;
        this.inputContext = null;
        this.source = null;
        this.processor = null;
        this.silent = null;
      }
      getSnapshot = () => this.snapshot;
      subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
      publish(patch: Partial<ClientSnapshot>, recoverableError = false) {
        if ('error' in patch) this.recoverableError = recoverableError;
        this.snapshot = { ...this.snapshot, ...patch };
        for (const listener of this.listeners) listener();
      }
      clearRecoverableError() {
        if (this.recoverableError) this.publish({ error: null });
      }
      upsertMessage(
        id: string, role: ClientMessage['role'], text: string, live: boolean,
        activityId = this.snapshot.activities.at(-1)?.id,
        presentation?: 'spoken' | 'original-while-pending' | 'original' | ClientCaptionPart[],
      ) {
        if (!id) return;
        const originalWhilePending = presentation === 'original-while-pending' ? true : undefined;
        const spoken = presentation === 'spoken' ? true : undefined;
        const displayOriginal = presentation === 'original' ? true : undefined;
        const captionParts = Array.isArray(presentation) ? presentation : undefined;
        const current = this.messageIndex.get(id);
        if (current) {
          current.text = text;
          current.live = live;
          current.captionParts = captionParts;
          current.originalWhilePending = originalWhilePending;
          current.displayOriginal = displayOriginal;
          if (spoken) current.spoken = spoken;
        } else {
          const item: ClientMessage = {
            id, role, text, live,
            ...(captionParts && { captionParts }),
            ...(role === 'assistant' ? { activityId, spoken, originalWhilePending, displayOriginal } : {}),
          };
          this.messageIndex.set(id, item); this.snapshot.messages.push(item);
        }
        this.publish({ messages: [...this.snapshot.messages] });
      }
      appendMessage(id: string, role: ClientMessage['role'], delta: string) { const current = this.messageIndex.get(id); this.upsertMessage(id, role, `${current?.text || ''}${delta}`, true); }
      removeLiveMessage(id: string, role: ClientMessage['role']) {
        const message = this.messageIndex.get(id);
        if (message?.role !== role || !message.live) return;
        this.messageIndex.delete(id);
        this.publish({ messages: this.snapshot.messages.filter(item => item !== message) });
      }
      addTranscriptionPart(id: string, group: TranscriptionGroup = { id, parts: [] }) {
        const part: TranscriptionPart = { text: '', live: true };
        group.parts.push(part);
        const entry = { group, part };
        this.transcriptionParts.set(id, entry);
        return entry;
      }
      renderTranscription({ id, parts }: TranscriptionGroup) {
        const captionParts = parts.filter(part => parts.length === 1 || !part.failed).map(part => {
          const text = part.text.trimStart();
          const provisional = text ? part.provisional?.trimEnd() : part.provisional?.trim();
          return { text: provisional ? text : text.trimEnd(), provisional };
        }).filter(part => part.text || part.provisional);
        const text = captionParts.map(part => part.text + (part.provisional ?? '')).join(' ');
        const live = parts.some(part => part.live);
        if (text || live) this.upsertMessage(id, 'user', text, live, undefined, live ? captionParts : undefined);
        else this.removeLiveMessage(id, 'user');
      }
      receiveTranscription(event: TranscriptionEvent) {
        const id = event.utteranceId;
        if (!id) return;
        const existing = this.transcriptionParts.get(id);
        if (event.type === 'transcription.continued') {
          if (event.withdraw) return;
          const previous = this.transcriptionParts.get(event.previousUtteranceId);
          if (!previous || existing?.group === previous.group) return;
          if (!existing) this.addTranscriptionPart(id, previous.group);
          else {
            const merged = existing.group;
            previous.group.parts.push(...merged.parts);
            for (const entry of this.transcriptionParts.values()) {
              if (entry.group === merged) entry.group = previous.group;
            }
            this.messageIndex.delete(merged.id);
            this.snapshot.messages = this.snapshot.messages.filter(message => message.id !== merged.id);
          }
          this.renderTranscription(previous.group);
          return;
        }
        const { group, part } = existing ?? this.addTranscriptionPart(id);
        if (!part.live || (existing && event.type === 'transcription.started')) return;
        if (event.type === 'transcription.updated' || event.type === 'transcription.completed') part.text = String(event.text || '');
        part.provisional = event.type === 'transcription.updated' ? event.provisional : undefined;
        if (event.type === 'transcription.discarded') part.text = '';
        if (event.type === 'transcription.failed') part.failed = true;
        part.live = event.type === 'transcription.started' || event.type === 'transcription.updated';
        this.renderTranscription(group);
        if (event.type === 'transcription.failed') this.publish({ error: event.message });
        else if (event.type === 'transcription.completed' && part.text.trim()) this.clearRecoverableError();
      }
      setSpokenPending(taskId: string, pending: boolean) {
        const pendingIds = this.snapshot.spokenPendingTaskIds;
        if (pending === pendingIds.includes(taskId)) return;
        this.publish({ spokenPendingTaskIds: pending ? [...pendingIds, taskId] : pendingIds.filter(id => id !== taskId) });
      }
      receiveTaskObservation(observation: NonNullable<ClientReady['result']>['observation']) {
        const { taskId, status, voiceMessage, spokenPending, showOriginalWhilePending, displayOriginal } = observation;
        if (status !== 'completed') return;
        const replyId = `dsh:${taskId}`;
        if (displayOriginal && voiceMessage?.text.trim()) {
          this.upsertMessage(replyId, 'assistant', voiceMessage.text, false, taskId, 'original');
          this.setSpokenPending(taskId, false);
          return;
        }
        const reply = this.messageIndex.get(replyId);
        if (reply?.displayOriginal) return;
        if (spokenPending === true) {
          if (!reply) {
            if (showOriginalWhilePending && voiceMessage?.text.trim()) {
              this.upsertMessage(replyId, 'assistant', voiceMessage.text, false, taskId, 'original-while-pending');
            }
            this.setSpokenPending(taskId, true);
          }
          return;
        }
        if (voiceMessage?.text.trim() && !reply?.spoken) this.upsertMessage(replyId, 'assistant', voiceMessage.text, false, taskId);
        else if (!voiceMessage?.text.trim()) this.removeLiveMessage(replyId, 'assistant');
        this.setSpokenPending(taskId, false);
      }
      receiveSpoken(taskId: string, text: string, live: boolean) {
        if (!taskId || !text.trim()) return;
        const id = `dsh:${taskId}`;
        const reply = this.messageIndex.get(id);
        if (reply?.displayOriginal) {
          this.clearRecoverableError();
          return;
        }
        if (live && reply && !reply.live && !reply.originalWhilePending) return;
        this.upsertMessage(id, 'assistant', text, live, taskId, live ? undefined : 'spoken');
        this.setSpokenPending(taskId, live);
        this.clearRecoverableError();
      }
      receiveActivity(activity: ClientReady['activity']) {
        if (!activity) return;
        const existing = this.snapshot.activities.find(item => item.id === activity.id);
        const entry = { ...activity, startedAt: activity.startedAt ?? existing?.startedAt ?? Date.now() };
        const activities = existing
          ? this.snapshot.activities.map(item => item.id === activity.id ? entry : item)
          : [...this.snapshot.activities, entry].slice(-12);
        this.publish({ activities });
      }
      endActivities(detail: string) {
        this.publish({ activities: this.snapshot.activities.map(activity => activityBusy(activity)
          ? { ...activity, phase: 'interrupted', detail, tools: activity.tools.map(tool => tool.status === 'running' ? { ...tool, status: 'interrupted' } : tool) }
          : activity) });
      }
      async start(sessionId: string) {
        void this.stop(false);
        this.publish({ state: 'connecting', worker: false, muted: false, allowScreenSharing: undefined, screenSharing: false, manualSubmitEnabled: false, spokenPendingTaskIds: [], error: null, messages: [], activities: [], approvals: [] });
        this.messageIndex.clear();
        this.transcriptionParts.clear();
        let openingSocket: ClientVoiceSocket | undefined;
        try {
          const socket = desktop ? desktop.openSocket(sessionId) : new WebSocket(voiceUrl(sessionId));
          socket.binaryType = 'arraybuffer';
          this.socket = openingSocket = socket;
          await waitForSocket(socket);
          const ready = await waitForReady(socket);
          if (!this.isOpenSocket(socket)) return;
          if (ready?.audio?.inputSampleRate !== 16000 || ready.audio.format !== 'pcm_s16le') throw new Error(uiText('语音服务返回了不支持的音频格式', 'Unsupported audio format from the voice service'));
          this.callAudio = ready.audio;
          this.speechSuppressed = ready.speakerEnabled === false;
          const allowScreenSharing = ready.worker || ready.allowOperations
            ? ready.allowScreenSharing === true : ready.allowScreenSharing !== false;
          this.publish({
            worker: ready.worker === true,
            allowOperations: Boolean(desktop && nativeMode && !projectCall && !ready.worker && ready.allowOperations),
            allowDesktopControl: ready.allowDesktopControl === true,
            desktopOnly: ready.desktopOnly === true,
            desktopUnavailable: ready.desktopUnavailable,
            callUnavailable: ready.desktopOnly ? ready.message : undefined,
            speakerEnabled: ready.speakerEnabled !== false,
            allowScreenSharing,
            screenSharing: allowScreenSharing && !ready.desktopOnly && ready.screenSharing === true,
            manualSubmitEnabled: ready.manualSubmitEnabled === true,
            spokenPendingTaskIds: ready.spokenPendingTaskIds ?? [],
          });
          this.receiveActivity(ready.activity);
          const result = ready.result;
          if (result) {
            const { observation, spoken } = result;
            if (observation.displayOriginal && observation.voiceMessage?.text.trim()) this.receiveTaskObservation(observation);
            else if (spoken?.trim()) this.receiveSpoken(observation.taskId, spoken, observation.spokenPending === true);
            else this.receiveTaskObservation(observation);
          }
          const player = this.player = new PcmPlayer(ready.audio, () => {
            if (this.socket === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'playback.ended' }));
            this.publish({ state: 'listening' });
          });
          let disconnectReason: string | undefined;
          socket.addEventListener('message', (event) => {
            if (this.socket === socket) {
              disconnectReason = this.onMessage(event) ?? disconnectReason;
            }
          });
          socket.addEventListener('close', () => {
            if (this.socket !== socket) return;
            void this.stop(false);
            this.endActivities(uiText('语音连接已断开', 'Voice disconnected'));
            this.publish({ state: 'error', manualSubmitEnabled: false, error: disconnectReason ?? uiText('语音连接已断开，请重试。', 'Voice disconnected. Try again.') });
          });
          await player.context.resume().catch(() => {});
          if (!this.isOpenSocket(socket)) return;
          await this.syncMicrophone();
          if (this.isOpenSocket(socket)) this.publish({ state: 'listening', error: null });
        } catch (error) {
          if (openingSocket && this.socket !== openingSocket) return;
          void this.stop(false);
          this.publish({ state: 'error', error: String((error as { message?: unknown })?.message || error) });
          throw error;
        }
      }
      isOpenSocket(socket: ClientVoiceSocket) { return this.socket === socket && socket.readyState === WebSocket.OPEN; }
      private releaseMicrophone() {
        this.openingAudio = undefined;
        this.microphoneOwner = undefined;
        this.processor?.disconnect();
        this.source?.disconnect();
        this.silent?.disconnect();
        for (const track of this.stream?.getTracks() ?? []) track.stop();
        const input = this.inputContext;
        this.stream = null;
        this.inputContext = null;
        this.source = null;
        this.processor = null;
        this.silent = null;
        return input?.close().catch(() => {});
      }
      private async syncMicrophone() {
        const socket = this.socket;
        if (!socket || !this.isOpenSocket(socket) || !this.callAudio) return;
        if (this.snapshot.desktopOnly && !this.openingAudio && (!this.snapshot.operation || this.snapshot.operation.desktop?.mode === 'disconnected')) {
          return this.releaseMicrophone();
        }
        if (this.microphoneOwner || this.snapshot.microphoneUnavailable) return;
        // A permission prompt can resolve after exit and even after the next desktop session starts.
        const owner = this.microphoneOwner = Symbol();
        try {
          await this.openMicrophone(socket, this.callAudio.inputSampleRate, owner);
        } catch (error) {
          if (owner !== this.microphoneOwner) return;
          if (!this.snapshot.allowOperations || !this.snapshot.allowDesktopControl) throw error;
          this.publish({ muted: true, microphoneUnavailable: true });
          await this.releaseMicrophone();
        }
      }
      private async openMicrophone(socket: ClientVoiceSocket, inputSampleRate: number, owner: symbol) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        if (owner !== this.microphoneOwner || !this.isOpenSocket(socket)) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        this.stream = stream;
        for (const track of stream.getTracks()) track.enabled = !this.snapshot.muted;
        const input = this.inputContext = new AudioContext();
        await input.resume().catch(() => {});
        if (owner !== this.microphoneOwner || !this.isOpenSocket(socket)) return;
        this.source = input.createMediaStreamSource(stream);
        this.processor = input.createScriptProcessor(1024, 1, 1);
        this.silent = input.createGain();
        this.silent.gain.value = 0;
        this.processor.onaudioprocess = (event) => {
          const { muted, operation, desktopOnly } = this.snapshot;
          if (muted || owner !== this.microphoneOwner || !this.isOpenSocket(socket)) return;
          const opening = this.openingAudio;
          if (!opening) {
            if (this.pendingControl || (!operation && desktopOnly)) return;
            if (operation && (operation.stopped || (operation.mode !== 'continuous' && operation.desktop?.openingAudio === undefined)
              || operation.desktop?.mode !== 'desktop' || operation.desktop.transcriptionUnavailable)) return;
          }
          const samples = resample(event.inputBuffer.getChannelData(0), input.sampleRate, inputSampleRate);
          const pcm = new Int16Array(samples.length);
          for (let index = 0; index < samples.length; index += 1) pcm[index] = Math.round(Math.max(-1, Math.min(1, samples[index])) * 32767);
          if (opening) {
            opening.samples += pcm.length;
            if (opening.samples <= 4 * inputSampleRate) opening.frames.push(pcm.buffer);
            return;
          }
          socket.send(pcm.buffer);
        };
        this.source.connect(this.processor); this.processor.connect(this.silent); this.silent.connect(input.destination);
      }
      private bufferOpeningAudio() {
        if (this.openingAudio) return;
        this.openingAudio = !this.snapshot.muted && !this.snapshot.microphoneUnavailable
          ? { frames: [], samples: 0, started: Date.now() } : undefined;
        if (this.snapshot.desktopOnly) void this.syncMicrophone();
      }
      private flushOpeningAudio(revision?: number) {
        const opening = this.openingAudio;
        this.openingAudio = undefined;
        if (!this.socket || !this.isOpenSocket(this.socket)) return;
        // An incomplete command could invert the user's intent. Discard it as a whole.
        if (opening?.samples && (opening.samples > 4 * 16000 || Date.now() - opening.started > 4000)) {
          this.operationControl('pause', true);
          this.publish({ error: uiText('连接用时较长，已暂停。继续后请重新说一遍。', 'Connecting took too long. Resume and repeat your command.') }, true);
          return;
        }
        // The ASR-only provider accepts the bounded pre-roll before fresh PCM.
        // Pacing it behind live input would also delay a spoken correction.
        if (opening) for (const frame of opening.frames) this.socket.send(frame);
        if (revision !== undefined) this.socket.send(JSON.stringify({ type: 'audio.ready', revision }));
      }
      onMessage(message: MessageEvent): string | undefined {
        if (message.data instanceof ArrayBuffer) { this.queueAudio(message.data); return; }
        let event: ClientVoiceEvent;
        try { event = JSON.parse(String(message.data)); } catch { return; }
        if (event.type === 'closed') return event.reason?.trim() || undefined;
        if (event.type === 'call.availability') {
          if (event.desktopOnly) this.pendingScreenSharingUpdates = 0;
          this.publish({
            desktopOnly: event.desktopOnly, callUnavailable: event.desktopOnly ? event.message : undefined,
            ...(event.desktopOnly && { screenSharing: false }),
          });
          void this.syncMicrophone();
          return;
        }
        if (event.type === 'operation.state' && this.snapshot.allowOperations) {
          const exiting = this.pendingControl === 'exit' || this.pendingControl === 'stop';
          if (event.active && (exiting || (this.pendingControl === 'pause' && event.desktop?.mode === 'desktop'))) return;
          // A fast send may already have started buffering for the typed
          // correction while its preceding focus-based pause is in transit.
          const sending = this.pendingControl === 'pause' && this.openingAudio;
          this.pendingControl = undefined;
          const switching = event.active !== Boolean(this.snapshot.operation);
          if (switching) this.pendingScreenSharingUpdates = 0;
          if (switching && this.callAudio) {
            this.pendingSpeakerUpdates = 0;
            this.stopPlayback();
            this.speechSuppressed = true;
            this.clearRecoverableError();
          }
          const paused = event.desktop?.mode === 'paused' || event.desktop?.mode === 'disconnected';
          if (!event.active || event.stopped) this.openingAudio = undefined;
          else if (event.desktop?.transcriptionUnavailable || (paused && !(sending && event.desktop?.mode === 'paused'))) {
            if (this.openingAudio?.samples) {
              this.publish({ error: uiText('开头的语音未送达，请重说或输入文字。', 'The opening audio was lost. Repeat or type your command.') }, true);
            }
            this.openingAudio = undefined;
          }
          if (paused) {
            this.speechSuppressed = true;
            this.stopPlayback();
          }
          window.screenVoiceNative?.setOperating?.(event.active, false, paused);
          this.publish({
            operation: event.active ? event : undefined,
            ...(switching && { screenSharing: false }),
            ...((switching || paused) && { state: 'listening' }),
            ...(switching && event.active && { speakerEnabled: false }),
          });
          if (event.active && !event.stopped && event.desktop?.mode === 'desktop'
            && (event.mode === 'continuous' || event.desktop.openingAudio !== undefined)) {
            this.flushOpeningAudio(event.desktop.openingAudio);
          }
          if (this.snapshot.desktopOnly) void this.syncMicrophone();
          if (!event.active && event.message) this.publish({ error: event.message }, true);
          return;
        }
        const id = String(('utteranceId' in event && event.utteranceId) || '');
        if (event.type === 'call.activity') { this.receiveActivity(event.activity); return; }
        if (event.type === 'audio.manual_submit') { this.publish({ manualSubmitEnabled: event.enabled === true }); return; }
        if (event.type === 'task.observation') {
          this.receiveTaskObservation(event.observation);
          return;
        }
        if (event.type === 'task.spoken' || event.type === 'task.spoken.updated') {
          this.receiveSpoken(event.taskId, event.text, event.type === 'task.spoken.updated');
          return;
        }
        if (event.type === 'speaker.updated') {
          if (this.pendingSpeakerUpdates > 0) this.pendingSpeakerUpdates--;
          if (!this.pendingSpeakerUpdates) this.publish({ speakerEnabled: event.enabled && !textOnlyControl(this.snapshot) });
          return;
        }
        if (event.type === 'screen-sharing.updated') {
          if (!this.canToggleScreenSharing()) return;
          if (this.pendingScreenSharingUpdates > 0) this.pendingScreenSharingUpdates--;
          if (!this.pendingScreenSharingUpdates) this.publish({ screenSharing: event.enabled });
          return;
        }
        if (event.type === 'speech.turn.started') {
          const { operation, desktopOnly } = this.snapshot;
          this.speechSuppressed = !event.enabled || this.pendingSpeakerUpdates > 0 || Boolean(this.pendingControl)
            || Boolean(operation || desktopOnly);
          return;
        }
        if (event.type === 'transcription.started' || event.type === 'transcription.continued' || event.type === 'transcription.updated'
          || event.type === 'transcription.completed' || event.type === 'transcription.discarded' || event.type === 'transcription.failed') this.receiveTranscription(event);
        else if (event.type === 'output_text.started') this.upsertMessage(id, 'assistant', '', true);
        else if (event.type === 'output_text.delta' || event.type === 'output_text.done') {
          const text = String(event.text || '');
          if (event.type === 'output_text.delta') this.appendMessage(id, 'assistant', text);
          else this.upsertMessage(id, 'assistant', text, false);
          if (id && text.trim()) this.clearRecoverableError();
        }
        else if (event.type === 'output_audio.started' && this.snapshot.speakerEnabled && !this.speechSuppressed) {
          this.clearRecoverableError();
          this.player?.begin();
          this.publish({ state: 'speaking' });
        }
        else if (event.type === 'output_audio.done') this.player?.finish();
        else if (event.type === 'response.interrupted') { this.stopPlayback(); this.publish({ state: 'listening' }); }
        else if (event.type === 'approval.required') {
          const approval = event.approval;
          if (!approval?.id) return;
          const approvals = this.snapshot.approvals.filter((item) => item.id !== approval.id);
          this.publish({ approvals: [...approvals, approval] });
        }
        else if (event.type === 'approval.resolved') {
          this.publish({ approvals: this.snapshot.approvals.filter((item) => item.id !== event.approvalId) });
        }
        else if (event.type === 'error') {
          const error = event.ttsCode ? ttsFailureMessage(event.ttsCode) : String(event.message || uiText('语音服务发生错误', 'Voice service error'));
          this.publish({ error }, event.recoverable === true);
        }
      }
      queueAudio(bytes: ArrayBuffer) {
        if (!this.snapshot.speakerEnabled || this.speechSuppressed) return;
        this.player?.queue(new Uint8Array(bytes));
        if (bytes.byteLength > 0) this.clearRecoverableError();
      }
      stopPlayback() {
        this.player?.stop();
      }
      operationControl(action: OperationAction, openingLost = false) {
        const { operation, allowOperations } = this.snapshot;
        if (!allowOperations || this.socket?.readyState !== WebSocket.OPEN) return;
        if (action === 'desktop') {
          if (operation || this.pendingControl || !this.snapshot.allowDesktopControl) return;
        } else if (!operation && !(action === 'stop' && this.pendingControl === 'desktop')) return;
        const mode = operation?.desktop?.mode;
        if (action === 'pause' && mode !== 'desktop') return;
        if (action === 'resume' && mode !== 'paused' && mode !== 'disconnected') return;
        if (this.pendingControl === action) return;
        this.pendingControl = action;
        // Only a deliberate start/resume can collect the first words during handshake.
        // Automatic reconnects must never replay audio from a previous connection.
        const starting = action === 'desktop' || action === 'resume';
        if (starting) this.bufferOpeningAudio();
        else this.openingAudio = undefined;
        this.stopPlayback();
        this.speechSuppressed = true;
        if (this.snapshot.state === 'speaking') this.publish({ state: 'listening' });
        if (starting) window.screenVoiceNative?.setOperating?.(true, true);
        const language = currentLanguage().startsWith('zh') ? 'zh' : 'en';
        this.socket.send(JSON.stringify({
          type: 'operation.control', action, language,
          ...(openingLost && { openingLost: true }),
          ...(action === 'resume' && this.openingAudio && { buffering: true }),
          ...(action === 'desktop' && { id: 'desktop' }),
        }));
      }
      setMuted(muted: boolean) {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN || this.snapshot.microphoneUnavailable) return;
        if (muted) this.openingAudio = undefined;
        for (const track of this.stream?.getTracks() || []) track.enabled = !muted;
        const { operation, desktopOnly } = this.snapshot;
        if (muted && !this.pendingControl && (operation ? operation.mode === 'continuous'
          || operation.desktop?.openingAudio !== undefined : !desktopOnly)) {
          this.socket.send(JSON.stringify({ type: 'audio.commit' }));
        }
        this.publish({ muted, ...(muted && !projectCall ? { manualSubmitEnabled: false } : {}) });
      }
      finishAudio() {
        if (!this.snapshot.manualSubmitEnabled || this.snapshot.muted || this.socket?.readyState !== WebSocket.OPEN
          || this.pendingControl || this.snapshot.operation || this.snapshot.desktopOnly) return;
        this.publish({ manualSubmitEnabled: false });
        try { this.socket.send(JSON.stringify({ type: 'audio.finish' })); }
        catch { this.publish({ error: uiText('无法提交本轮语音，请重试。', 'Could not send this voice message. Try again.') }); }
      }
      submitText(text: string, desktopCommand = false) {
        const value = String(text || '').trim();
        if (!value || this.socket?.readyState !== WebSocket.OPEN) return false;
        const operation = this.snapshot.operation;
        const target = operation?.desktop;
        if (desktopCommand) {
          // A fast paste may arrive before the pause triggered by focus is
          // acknowledged. Both controls travel over the same ordered socket.
          if (!target || operation?.stopped || (this.pendingControl && this.pendingControl !== 'pause') ||
              (target.mode !== 'paused' && !(target.mode === 'desktop' && operation?.mode === 'continuous'))) return false;
          if (value.length > 4000) {
            this.publish({ error: uiText('请将桌面指令缩短到 4000 字以内', 'Limit desktop commands to 4,000 characters.') }, true);
            return false;
          }
          if (target.mode === 'paused' || this.pendingControl === 'pause') this.bufferOpeningAudio();
          window.screenVoiceNative?.setOperating?.(true, true);
          this.socket.send(JSON.stringify({ type: 'operation.control', action: 'desktopText', text: value,
            ...(this.openingAudio && { buffering: true }) }));
          this.upsertMessage('desktop:' + ++this.desktopMessage, 'user', value, false);
          this.clearRecoverableError();
          return true;
        }
        // A render of the regular composer can outlive a switch to desktop control.
        if (operation || this.pendingControl || this.snapshot.desktopOnly) return false;
        this.socket.send(JSON.stringify({ type: 'text.submit', text: value })); return true;
      }
      private canToggleScreenSharing() {
        const { allowScreenSharing, operation, desktopOnly } = this.snapshot;
        return allowScreenSharing && !operation && !desktopOnly && !this.pendingControl;
      }
      toggleScreenSharing() {
        const { socket, snapshot } = this;
        if (!socket || socket.readyState !== WebSocket.OPEN || !this.canToggleScreenSharing() || !canShareScreen(snapshot.state)) return;
        const enabled = !snapshot.screenSharing;
        try {
          socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled }));
        } catch {
          this.publish({ error: uiText('共享屏幕切换失败，请重试。', 'Could not switch screen sharing. Try again.') });
          return;
        }
        this.pendingScreenSharingUpdates++;
        this.publish({ screenSharing: enabled });
      }
      setSpeakerEnabled(enabled: boolean) {
        if (this.socket?.readyState !== WebSocket.OPEN || textOnlyControl(this.snapshot)) return;
        if (this.pendingControl === 'desktop' || this.pendingControl === 'exit' || this.pendingControl === 'stop') return;
        // Re-enabling never resumes the response that was muted halfway through.
        this.speechSuppressed = true;
        this.stopPlayback();
        this.pendingSpeakerUpdates++;
        this.publish({ speakerEnabled: enabled, state: 'listening' });
        this.socket.send(JSON.stringify({ type: 'speaker.set', enabled }));
      }
      interruptResponse() {
        if (this.socket?.readyState !== WebSocket.OPEN) return;
        this.socket.send(JSON.stringify({ type: 'response.interrupt' }));
        this.stopPlayback();
        this.publish({ state: 'listening' });
      }
      async stop(sendClose = true) {
        const socket = this.socket;
        const inputClosed = this.releaseMicrophone();
        const output = this.player?.context;
        if (this.snapshot.allowOperations) {
          window.screenVoiceNative?.setOperating?.(false);
          if (sendClose && this.snapshot.operation) this.operationControl('exit');
        }
        this.socket = null;
        this.pendingScreenSharingUpdates = 0;
        this.pendingSpeakerUpdates = 0;
        this.callAudio = undefined;
        this.pendingControl = undefined;
        this.publish({
          screenSharing: false, allowOperations: false, allowDesktopControl: false, desktopOnly: false,
          desktopUnavailable: undefined, callUnavailable: undefined, operation: undefined,
          manualSubmitEnabled: false, microphoneUnavailable: false, spokenPendingTaskIds: [],
        });
        if (sendClose && socket?.readyState === WebSocket.OPEN) { try { socket.send(JSON.stringify({ type: 'session.close' })); } catch { /* closing */ } }
        this.stopPlayback();
        socket?.close();
        this.player = null;
        if (sendClose) { this.endActivities(uiText('通话已结束', 'Call ended')); this.publish({ state: 'off', muted: false, approvals: [] }); }
        await Promise.allSettled([inputClosed, output?.close()]);
      }
    }

    const controller = new CallController();
    const canShareScreen = (state: ClientSnapshot['state']) => state === 'listening' || state === 'speaking';

    function resumeDesktop() {
      controller.operationControl('resume');
    }

    function textOnlyControl(snapshot: ClientSnapshot) {
      return Boolean(snapshot.operation);
    }

    function CallWindow() {
      useUiLocale();
      const snapshot = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
      const operation = snapshot.operation;
      const [compact, setCompact] = React.useState(false);
      const [shortcuts, setShortcuts] = React.useState({ pause: true, stop: true });
      const showControl = !compact && snapshot.allowOperations && canShareScreen(snapshot.state);
      const showSharing = !operation && !snapshot.desktopOnly && (snapshot.allowScreenSharing ?? projectCall);
      const sharingLabel = snapshot.screenSharing ? uiText('停止共享屏幕', 'Stop sharing') : uiText('共享屏幕', 'Share screen');
      const canStart = snapshot.allowDesktopControl === true;
      const mouseLabel = operation ? uiText('退出操作', 'Exit control') : uiText('控制桌面', 'Control desktop');
      const toggleOperation = () => {
        if (operation) controller.operationControl('exit');
        else if (canStart) controller.operationControl('desktop');
      };
      const desktopState = operation?.desktop;
      const paused = desktopState?.mode === 'paused';
      const disconnected = desktopState?.mode === 'disconnected';
      const canResume = paused || disconnected;
      const resumeLabel = disconnected ? uiText('重试连接', 'Reconnect') : uiText('继续控制桌面', 'Resume desktop control');
      const desktopCommand = Boolean(operation && !operation.stopped && (paused || desktopState?.mode === 'desktop'));
      const showComposer = desktopCommand || (!operation && !snapshot.desktopOnly);
      const messages = snapshot.messages.map(message => {
        if (message.role !== 'assistant') return message;
        const text = presentedSpeechText(message.text, message.live);
        return text === message.text ? message : { ...message, text };
      });
      const currentActivity = operation ? undefined : snapshot.activities.at(-1);
      const processing = Boolean(currentActivity && activityBusy(currentActivity));
      const replies = messages.filter(message => message.role === 'assistant');
      const progressLabel = processing && currentActivity ? activityLabels[currentActivity.phase] : undefined;
      const activityReplyId = currentActivity?.replyId ?? currentActivity?.id;
      const latestReply = activityReplyId
        ? replies.find(message => message.id === `dsh:${activityReplyId}`) ?? replies.at(-1)
        : replies.at(-1);
      // Speech text completion can wait for playback. The host turn ending is
      // authoritative for full text, including a reply that is still being read.
      const latestSpokenPending = activityReplyId
        ? snapshot.spokenPendingTaskIds.includes(activityReplyId) : snapshot.spokenPendingTaskIds.length > 0;
      const copyableReply = (!latestSpokenPending || latestReply?.originalWhilePending) && latestReply?.text.trim() && (currentActivity
        ? currentActivity.phase === 'completed' && (!latestReply.activityId || latestReply.activityId === activityReplyId)
        : !latestReply.live) ? latestReply : undefined;
      const controlError = disconnected || desktopState?.needsCorrection ? operation?.message : undefined;
      const error = controlError || snapshot.error || (snapshot.worker && currentActivity?.phase === 'failed' ? currentActivity.detail : undefined);
      const chatDraft = React.useState('');
      const commandDraft = React.useState('');
      const [draft, setDraft] = desktopCommand ? commandDraft : chatDraft;
      const draftVersion = React.useRef(0);
      const version = draftVersion.current;
      const enterPressed = React.useRef(false);
      const [contextMenu, setContextMenu] = React.useState<{ text: string; x: number; y: number } | null>(null);
      const [copyResult, setCopyResult] = React.useState<{ id: string; text: string; label: string } | null>(null);
      React.useEffect(() => {
        if (!copyResult) return;
        const timer = window.setTimeout(() => setCopyResult(null), 1500);
        return () => window.clearTimeout(timer);
      }, [copyResult]);
      const transcriptRef = React.useRef<HTMLDivElement>(null);
      const inputRef = React.useRef<HTMLTextAreaElement>(null);
      React.useEffect(() => {
        if (!desktopCommand || !paused) return;
        const focusCommand = () => inputRef.current?.focus();
        window.addEventListener('screen-voice-command', focusCommand);
        return () => window.removeEventListener('screen-voice-command', focusCommand);
      }, [desktopCommand, paused]);
      const resizeInput = () => {
        const input = inputRef.current;
        if (!input) return;
        input.style.setProperty('font-size', '12px', 'important');
        input.style.height = 'auto';
        const contentHeight = input.scrollHeight;
        input.style.height = `${Math.min(contentHeight, 92)}px`;
        input.style.overflowY = contentHeight > 92 ? 'auto' : 'hidden';
      };
      React.useEffect(() => {
        void controller.start(nativeSessionId).catch(() => {});
        return () => { void controller.stop(); };
      }, []);
      React.useEffect(() => {
        const syncLayout = (event: Event) => {
          const value = (event as CustomEvent<{ compact?: boolean }>).detail?.compact;
          if (typeof value === 'boolean') setCompact(value);
        };
        window.addEventListener('screen-voice-layout', syncLayout);
        return () => {
          window.removeEventListener('screen-voice-layout', syncLayout);
        };
      }, []);
      React.useEffect(() => {
        const stop = () => controller.operationControl('stop');
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'Escape' && !event.repeat && !event.isComposing) stop();
        };
        const onShortcuts = (event: Event) => {
          const detail = (event as CustomEvent<{ stop: boolean; pause: boolean }>).detail;
          if (typeof detail?.stop === 'boolean' && typeof detail.pause === 'boolean') setShortcuts(detail);
        };
        window.addEventListener('screen-voice-resume', resumeDesktop);
        window.addEventListener('screen-voice-shortcuts', onShortcuts);
        window.addEventListener('screen-voice-stop', stop);
        window.addEventListener('keydown', onKey);
        return () => {
          window.removeEventListener('screen-voice-resume', resumeDesktop);
          window.removeEventListener('screen-voice-shortcuts', onShortcuts);
          window.removeEventListener('screen-voice-stop', stop);
          window.removeEventListener('keydown', onKey);
        };
      }, []);
      React.useLayoutEffect(() => { resizeInput(); }, [draft, compact, showComposer, desktopCommand]);
      React.useLayoutEffect(() => {
        // Progress can arrive after the user's message and reduce the viewport.
        // Reposition before paint; waiting for assistant text leaves that message clipped.
        const transcript = transcriptRef.current;
        if (transcript && !compact) transcript.scrollTop = transcript.scrollHeight;
      }, [snapshot.messages, progressLabel !== undefined, compact, snapshot.approvals.length, error, copyableReply?.id, snapshot.operation]);
      React.useEffect(() => {
        if (!contextMenu) return undefined;
        const close = () => setContextMenu(null);
        const keydown = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
        window.addEventListener('pointerdown', close);
        window.addEventListener('blur', close);
        window.addEventListener('keydown', keydown);
        return () => {
          window.removeEventListener('pointerdown', close);
          window.removeEventListener('blur', close);
          window.removeEventListener('keydown', keydown);
        };
      }, [contextMenu]);
      const openContextMenu = (event: import('react').MouseEvent<HTMLDivElement>) => {
        const input = (event.target as Element | null)?.closest?.<HTMLInputElement | HTMLTextAreaElement>('textarea,input');
        if (desktop && input) {
          setContextMenu(null);
          return;
        }
        event.preventDefault();
        let text = String(window.getSelection?.()?.toString() || '');
        if (input && Number.isInteger(input.selectionStart) && Number.isInteger(input.selectionEnd)) {
          text = input.value.slice(input.selectionStart!, input.selectionEnd!);
        }
        if (!text) { setContextMenu(null); return; }
        const bounds = event.currentTarget.getBoundingClientRect();
        setContextMenu({
          text,
          x: Math.max(bounds.left + 6, Math.min(event.clientX, bounds.right - 82)),
          y: Math.max(bounds.top + 6, Math.min(event.clientY, bounds.bottom - 42)),
        });
      };
      const copyContextText = () => {
        if (!contextMenu?.text) return;
        copyText(contextMenu.text);
        setContextMenu(null);
      };
      const connecting = desktopCommand && !paused && operation?.mode !== 'continuous';
      const sendDisabled = !draft.trim() || snapshot.state === 'off' || connecting;
      const sendLabel = desktopCommand ? uiText('发送并继续控制', 'Send and resume control') : uiText('发送', 'Send');
      const send = () => {
        if (sendDisabled || version !== draftVersion.current || !controller.submitText(draft, desktopCommand)) return;
        // Reject repeated clicks on this draft without blocking the next identical command.
        draftVersion.current++;
        if (desktopCommand) inputRef.current?.blur();
        setDraft('');
      };
      const hangup = () => {
        void controller.stop();
        if (desktop) window.screenVoiceNative?.close();
        else void postJson('/screen-voice/native/close', { sessionId: nativeSessionId }).catch(() => window.screenVoiceNative?.close());
      };
      const setWindowCompact = (value: boolean) => {
        setCompact(value);
        window.screenVoiceNative?.setCompact(value);
      };
      const retry = () => {
        const current = controller.getSnapshot();
        if (current.state === 'error' || (current.desktopOnly && !current.allowDesktopControl && canShareScreen(current.state))) {
          void controller.start(nativeSessionId).catch(() => {});
        }
      };
      const retryButton = React.createElement('button', { type: 'button', className: 'dsc-call-retry', onClick: retry }, uiText('重试', 'Retry'));
      const startedAt = currentActivity?.startedAt;
      const [now, setNow] = React.useState(Date.now());
      React.useEffect(() => {
        if (!processing || startedAt === undefined) return;
        const tick = () => setNow(Date.now());
        tick();
        const timer = window.setInterval(tick, 1000);
        return () => window.clearInterval(timer);
      }, [processing, currentActivity?.id, startedAt]);
      const seconds = startedAt === undefined ? undefined : Math.max(0, Math.floor((now - startedAt) / 1000));
      const elapsed = seconds === undefined ? '' : seconds < 60 ? uiText('{0}秒', '{0}s', seconds)
        : seconds < 3600 ? uiText('{0}分{1}秒', '{0}m {1}s', Math.floor(seconds / 60), seconds % 60)
          : uiText('{0}小时{1}分{2}秒', '{0}h {1}m {2}s', Math.floor(seconds / 3600), Math.floor(seconds % 3600 / 60), seconds % 60);
      const transcript = messages.filter(message => message.text).map(message => {
        const userCaption = message.captionParts?.map((part, index) => React.createElement(React.Fragment, { key: index },
          index > 0 ? ' ' : '', part.text, part.provisional && React.createElement('span', {
            className: 'dsc-caption-provisional', title: uiText('暂存转写，可能修正', 'Interim transcript, subject to change'),
          }, part.provisional)));
        const content = message.role === 'assistant' ? markdown(message.text, message.live) : userCaption ?? message.text;
        return React.createElement('div', { key: message.id, className: `dsc-message dsc-message-${message.role}${message.live ? ' dsc-live' : ''}` },
          React.createElement('div', { className: 'dsc-bubble' }, content),
          copyableReply === message && React.createElement('button', {
            type: 'button', className: 'dsc-copy', 'aria-label': uiText('复制最新回复', 'Copy latest reply'),
            onClick: () => setCopyResult({ id: message.id, text: message.text, label: copyText(message.text) ? uiText('已复制', 'Copied') : uiText('复制失败', 'Copy failed') }),
          }, icons.copy(), React.createElement('span', { 'aria-live': 'polite' }, copyResult?.id === message.id && copyResult.text === message.text ? copyResult.label : uiText('复制', 'Copy'))));
      });
      const canFinishSpeech = !operation && !snapshot.desktopOnly && !compact && !snapshot.muted && snapshot.manualSubmitEnabled
        && (snapshot.state === 'listening' || snapshot.state === 'speaking');
      const logoUrl = window.screenVoiceNative?.logoUrl;
      const compactLogo = compact ? logoUrl : undefined;
      const headerLogo = compact ? undefined : logoUrl;
      const textOnly = textOnlyControl(snapshot);
      const speakerLabel = textOnly ? uiText('桌面控制仅提供文字回复', 'Desktop control uses text replies only')
        : snapshot.speakerEnabled ? uiText('关闭扬声器', 'Turn off speaker') : uiText('打开扬声器', 'Turn on speaker');
      const noMicrophone = snapshot.microphoneUnavailable || desktopState?.transcriptionUnavailable;
      const micMuted = snapshot.muted || noMicrophone;
      const microphone = React.createElement('button', {
        type: 'button', className: 'dsc-control dsc-control-mic', 'data-active': !micMuted, 'data-muted': micMuted,
        disabled: noMicrophone,
        onClick: () => controller.setMuted(!snapshot.muted), 'aria-label': noMicrophone
          ? uiText('麦克风不可用', 'Microphone unavailable')
          : snapshot.muted ? uiText('打开麦克风', 'Unmute microphone') : uiText('静音', 'Mute'),
      }, micMuted ? icons.muted() : icons.mic());
      return React.createElement('div', {
        className: 'dsc-call-shell', 'data-compact': compact, 'data-compact-logo': compactLogo ? '' : undefined,
        'data-screen-voice-call': '', onContextMenu: openContextMenu,
      },
        compact && !compactLogo && React.createElement('div', { className: 'dsc-window-drag' }),
        React.createElement('div', { className: 'dsc-call-head', 'data-has-logo': headerLogo ? '' : undefined },
          headerLogo && React.createElement('img', { className: 'dsc-call-header-logo', src: headerLogo, alt: 'WorkPai', draggable: false }),
          React.createElement('span', { className: 'dsc-call-title' },
            snapshot.state === 'connecting' ? uiText('正在连接…', 'Connecting…')
              : snapshot.state === 'speaking' ? (snapshot.muted ? uiText('正在回复 · 麦克风已静音', 'Replying · Microphone muted') : uiText('正在回复 · 可以插话', 'Replying · Speak to interrupt'))
              : desktopState?.transcriptionUnavailable ? uiText('转写不可用，可输入文字', 'Transcription unavailable · Type instead')
              : snapshot.microphoneUnavailable ? uiText('麦克风不可用，可输入文字', 'Microphone unavailable · Type instead')
              : snapshot.muted ? uiText('麦克风已静音', 'Microphone muted')
              : operation || snapshot.desktopOnly ? null
              : snapshot.worker && !projectCall ? uiText('Worker 语音通话', 'Worker voice call')
              : !snapshot.allowOperations && snapshot.allowScreenSharing ? uiText('屏幕语音通话', 'Voice and screen call') : uiText('语音通话', 'Voice call')),
          React.createElement('div', { className: 'dsc-window-actions' },
            !operation && React.createElement('button', { type: 'button', className: 'dsc-window-action', onClick: () => setWindowCompact(true), 'aria-label': uiText('收起窗口', 'Collapse window') }, icons.minimize()),
            React.createElement('button', { type: 'button', className: 'dsc-window-action dsc-window-close', onClick: hangup, 'aria-label': uiText('关闭通话', 'Close call') }, icons.close()))),
        React.createElement('div', { className: 'dsc-call-transcript', ref: transcriptRef },
          !operation && snapshot.desktopOnly && React.createElement('div', { className: 'dsc-call-empty' },
            snapshot.callUnavailable || uiText('普通语音通话暂不可用', 'Voice calling is unavailable.'),
            !snapshot.allowDesktopControl && snapshot.desktopUnavailable && React.createElement('small', null, snapshot.desktopUnavailable),
            !snapshot.allowDesktopControl && showControl && retryButton),
          !operation && !snapshot.desktopOnly && !snapshot.messages.length && !snapshot.activities.length
            && !snapshot.spokenPendingTaskIds.length && React.createElement('div', { className: 'dsc-call-empty' },
              uiText('你好，有什么想聊的？', 'Hi, what’s on your mind?'),
              !snapshot.allowOperations && snapshot.allowScreenSharing && React.createElement('small', null, uiText('需要我看屏幕时，打开下方的共享按钮', 'Use the share button below to show me your screen.'))),
          transcript),
        (snapshot.approvals.length > 0 || error) && React.createElement('div', { className: 'dsc-call-notices' },
          snapshot.approvals.length > 0 && React.createElement('div', { className: 'dsc-approval', role: 'status', 'aria-live': 'polite' },
            React.createElement('div', { className: 'dsc-approval-title' }, uiText('需要审批', 'Approval required')),
            React.createElement('div', { className: 'dsc-approval-detail' }, uiText('需要确认：{0}。请在 DSH Web 中审批{1}', 'Please review {0} in WorkPai{1}', snapshot.approvals[0].action, snapshot.approvals.length > 1 ? uiText('（{0} 项）', ' ({0} items)', snapshot.approvals.length) : ''))),
          error && React.createElement('div', { className: 'dsc-call-error' }, error, snapshot.state === 'error' && retryButton)),
        progressLabel && React.createElement('div', { className: 'dsc-call-progress' },
          React.createElement('span', { className: 'dsc-call-progress-text', role: 'status', 'aria-live': 'polite' }, progressLabel),
          processing && elapsed && React.createElement('span', { className: 'dsc-call-progress-time', 'aria-hidden': true }, elapsed)),
        canFinishSpeech && React.createElement('button', {
          type: 'button', className: 'dsc-finish-speech', onClick: () => controller.finishAudio(), 'aria-label': uiText('点击以发送', 'Click to send'),
        }, uiText('点击以发送', 'Click to send')),
        showComposer && React.createElement('div', { className: 'dsc-composer', 'data-desktop': desktopCommand ? '' : undefined },
          React.createElement('textarea', {
            key: desktopCommand ? 'command' : 'chat', className: 'dsc-input', ref: inputRef, rows: 1, value: draft, disabled: connecting,
            placeholder: desktopCommand ? uiText('输入桌面指令…', 'Type a desktop command…') : uiText('发信息...', 'Message…'),
            'aria-label': desktopCommand ? uiText('桌面指令', 'Desktop command') : undefined,
            onFocus: () => {
              if (desktopCommand && !paused) controller.operationControl('pause');
            },
            onBlur: () => { enterPressed.current = false; },
            onChange: (event) => {
              draftVersion.current++;
              setDraft(event.target.value);
            },
            onKeyDown: (event: import('react').KeyboardEvent<HTMLTextAreaElement>) => {
              if (event.key !== 'Enter' || event.repeat || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              // Transfer focus only once Enter is released. A late key-up
              // would otherwise look like a takeover in the target app.
              if (desktopCommand) enterPressed.current = true;
              else send();
            },
            onKeyUp: (event: import('react').KeyboardEvent<HTMLTextAreaElement>) => {
              if (event.key !== 'Enter' || !enterPressed.current) return;
              enterPressed.current = false;
              if (desktopCommand && !event.nativeEvent.isComposing) send();
            },
          }),
          React.createElement('button', {
            type: 'button', className: 'dsc-send', disabled: sendDisabled,
            onClick: send, 'aria-label': sendLabel, title: desktopCommand ? sendLabel : undefined,
          }, icons.send())),
        React.createElement('div', { className: 'dsc-controls' },
          React.createElement('div', { className: 'dsc-interrupt-slot' },
            desktopState && React.createElement('button', {
              type: 'button', className: canResume ? 'dsc-control dsc-command-resume' : 'dsc-control',
              onClick: canResume ? resumeDesktop : () => controller.operationControl('pause'),
              'aria-label': canResume ? resumeLabel : uiText('暂停', 'Pause'),
              'aria-keyshortcuts': shortcuts.pause ? 'Control+Alt+Space' : undefined,
            }, canResume ? svg(['M7 4v16l13-8Z'], 16) : svg(['M7 5v14', 'M17 5v14'], 16, 2.5)),
            operation ? React.createElement('button', {
              type: 'button', className: 'dsc-control dsc-command-stop', onClick: () => controller.operationControl('stop'),
              'aria-label': uiText('停止', 'Stop'), 'aria-keyshortcuts': shortcuts.stop ? 'Escape' : undefined,
            }, icons.stop())
            : snapshot.state === 'speaking' && React.createElement('button', { type: 'button', className: 'dsc-interrupt', onClick: () => controller.interruptResponse(), 'aria-label': uiText('打断回复', 'Interrupt reply') }, icons.stop(), React.createElement('span', null, uiText('打断回复', 'Interrupt reply')))),
          React.createElement('div', { className: 'dsc-control-group' },
            compactLogo && React.createElement('div', { className: 'dsc-compact-logo' },
              React.createElement('img', { src: compactLogo, alt: 'WorkPai', draggable: false })),
            showControl && microphone,
            showSharing && React.createElement('button', {
              type: 'button', className: 'dsc-control', 'data-active': snapshot.screenSharing,
              disabled: !snapshot.allowScreenSharing || !canShareScreen(snapshot.state),
              onClick: () => controller.toggleScreenSharing(),
              'aria-label': sharingLabel, 'aria-pressed': snapshot.screenSharing, title: sharingLabel,
            }, icons.screen()),
            showControl && React.createElement('button', {
              type: 'button', className: 'dsc-control dsc-control-mouse',
              'data-active': Boolean(operation), 'aria-pressed': Boolean(operation), 'aria-label': mouseLabel,
              title: !operation && !canStart ? snapshot.desktopUnavailable : mouseLabel,
              disabled: !operation && !canStart,
              onClick: toggleOperation,
            }, icons.mouse()),
            React.createElement('button', {
              type: 'button', className: 'dsc-control dsc-control-speaker', disabled: textOnly,
              'data-active': snapshot.speakerEnabled, 'aria-pressed': snapshot.speakerEnabled,
              'aria-label': speakerLabel, title: textOnly ? speakerLabel : undefined,
              onClick: () => controller.setSpeakerEnabled(!snapshot.speakerEnabled),
            }, snapshot.speakerEnabled ? icons.speaker() : icons.speakerOff()),
            !showControl && microphone,
            React.createElement('button', { type: 'button', className: 'dsc-control dsc-control-end', onClick: hangup, 'aria-label': uiText('挂断', 'Hang up') }, icons.phone()),
            compact && React.createElement('button', { type: 'button', className: 'dsc-control dsc-control-expand', onClick: () => setWindowCompact(false), 'aria-label': uiText('展开窗口', 'Expand window') }, icons.expand()))),
        contextMenu && React.createElement('div', { className: 'dsc-context-menu', style: { left: contextMenu.x, top: contextMenu.y }, role: 'menu', onPointerDown: (event) => event.stopPropagation() },
          React.createElement('button', { type: 'button', role: 'menuitem', onClick: copyContextText }, uiText('复制', 'Copy'))));
    }

    function showVoiceLaunchPopup(ctx: ClientContext, sessionId: string, message: string) {
      try { ctx.conversation.input.for(ctx.sessions.scope(sessionId)).notify('error', message); }
      catch { window.alert(message); }
    }

    function ttsFailureMessage(code: VoiceTtsFailureCode) {
      switch (code) {
        case 'FREE_TIER_ONLY':
          return uiText('百炼语音合成的免费额度已用完。请在百炼控制台查看「免费额度用完即停」设置。',
            'The free quota for speech synthesis has run out. Check the free-tier-only option in your Bailian billing settings.');
        case 'NO_AUDIO':
          return uiText('百炼语音合成未返回音频，请重试。', 'Bailian returned no audio. Please try again.');
        case 'NOT_CONFIGURED':
          return uiText('请先在「设置 → 语音」中配置百炼地址和 API Key。', 'Set the Bailian endpoint and API key in Settings → Voice.');
        default:
          return uiText('语音朗读暂不可用，请稍后重试。', 'Read-aloud is temporarily unavailable. Please try again later.');
      }
    }

    function notifyOpenFailure(ctx: ClientContext, sessionId: string, error: unknown) {
      const message = uiText('无法打开屏幕语音通话：{0}', 'Could not open voice call: {0}', String((error as { message?: unknown })?.message || error));
      showVoiceLaunchPopup(ctx, sessionId, message);
    }

    function supportsReadAloud(sessionId: string | undefined): sessionId is string {
      return typeof sessionId === 'string' && (sessionId.startsWith('workpai-claude-') || window.isWorkPaiGlobalRouter?.(sessionId) === true);
    }

    let manual: { sessionId: string; messageId: string; lifetime: AbortController; audible: boolean } | undefined;
    let automatic: { sessionId: string; messageId: string; location?: { turn: number; step: number };
      started: boolean; textFinished: boolean; planning: boolean; stop(): void } | undefined;
    let callOpen = false;
    const playbackListeners = new Set<() => void>();
    const subscribePlayback = (listener: () => void) => {
      playbackListeners.add(listener);
      return () => { playbackListeners.delete(listener); };
    };
    const publishPlayback = () => { for (const listener of playbackListeners) listener(); };

    function stopManual() {
      if (!manual) return;
      const { lifetime } = manual;
      manual = undefined;
      lifetime.abort();
      publishPlayback();
    }

    async function playMessage(ctx: ClientContext, sessionId: string, messageId: string): Promise<void> {
      const alreadyPlaying = manual?.sessionId === sessionId && manual.messageId === messageId;
      stopManual();
      if (alreadyPlaying || callOpen || !desktop?.readMessage) return;
      const lifetime = new AbortController();
      manual = { sessionId, messageId, lifetime, audible: false };
      publishPlayback();

      const { signal } = lifetime;
      let player: PcmPlayer | undefined;
      let failure: VoiceTtsFailureCode | undefined;
      let playbackEnded!: () => void;
      const finished = new Promise<void>(resolve => { playbackEnded = resolve; });
      const stop = () => { player?.stop(); playbackEnded(); };
      signal.addEventListener('abort', stop, { once: true });
      try {
        for await (const frame of desktop.readMessage(sessionId, messageId, signal)) {
          if (signal.aborted) break;
          if (frame.type === 'error') { failure = frame.code; break; }
          if (frame.type === 'ready') {
            player = new PcmPlayer({ outputSampleRate: 24_000, playbackRate: frame.rate }, playbackEnded, audible => {
              if (manual?.lifetime !== lifetime || manual.audible === audible) return;
              manual.audible = audible;
              publishPlayback();
            });
            void player.context.resume().catch(() => {});
          } else if (frame.type === 'audio') {
            player?.queue(Uint8Array.from(atob(frame.audio), byte => byte.charCodeAt(0)));
          }
        }
        if (player && !signal.aborted) { player.finish(); await finished; }
      } catch {
        failure ??= 'UNAVAILABLE';
      } finally {
        signal.removeEventListener('abort', stop);
        stop();
        void player?.context.close().catch(() => {});
        if (manual?.lifetime === lifetime) {
          stopManual();
          if (failure) showVoiceLaunchPopup(ctx, sessionId, ttsFailureMessage(failure));
        }
      }
    }

    function matchesAssistant(messageId: string | undefined, sourceId: string): boolean {
      return messageId === sourceId || messageId?.startsWith(`${sourceId}:`) === true;
    }

    function LiveReadAloud({ sessionId, turn, useChat }: LiveReplyActionsProps) {
      const sourceId = React.useSyncExternalStore(subscribePlayback, () =>
        automatic?.sessionId === sessionId && automatic.started ? automatic.messageId : undefined);
      const revealOnHover = React.useSyncExternalStore(subscribePlayback, () =>
        automatic?.sessionId === sessionId && (automatic.planning || automatic.textFinished));
      const location = sourceId ? automatic?.location : undefined;
      const text = useChat(({ nodes, locations }) => {
        if (!sourceId || (location && location.turn !== turn)) return '';
        const rows = locations.getTurn(turn).map(key => nodes.get(key));
        if (rows.some(row => row?.kind === 'turn-tail' && matchesAssistant(row.data.closing?.finalNode?.messageId, sourceId))) return '';
        const replies = rows.filter(row => row?.kind === 'assistant-step' && row.data.status !== 'interrupted');
        let reply = replies.find(row => location ? row?.data.step === location.step : matchesAssistant(row?.data.finalNode?.messageId, sourceId));
        // DSH assigns the message id at settlement. Until then the current streaming reply owns the button.
        if (!reply && !location) {
          reply = replies.reverse().find(row => row?.data.status === 'running' && row.data.blocks?.some(block => block.kind === 'text' && block.text?.trim()));
          if (reply && nodes.values().some(row => row.kind === 'assistant-step' && matchesAssistant(row.data.finalNode?.messageId, sourceId))) return '';
        }
        return presentAssistantBlocks(reply?.data.blocks ?? [], reply?.data.status === 'running')
          .flatMap(block => block.kind === 'text' ? [block.text] : []).join('');
      });
      return sourceId && text.trim() ? React.createElement('div', { className: 'dsc-live-reply-actions',
        'data-reveal-on-hover': revealOnHover || undefined },
        React.createElement(LiveReplyCopy, { text }),
        React.createElement(MessageReadAloud, { sessionId, messageId: sourceId })) : null;
    }

    function LiveReplyCopy({ text }: { text: string }) {
      const { copied, onCopy } = useClipboardCopy(text);
      const label = copied ? uiText('已复制', 'Copied') : uiText('复制', 'Copy');
      return React.createElement(Tooltip, { label, side: 'bottom' },
        React.createElement('button', { type: 'button', className: 'dsc-reply-action', 'aria-label': label, onClick: onCopy },
          React.createElement(copied ? IconCheckOutlineRegular : IconCopyOutlineRegular)));
    }

    function MessageReadAloud({ sessionId, messageId, onRead }: { sessionId: string; messageId: string; onRead?: () => void }) {
      useUiLocale();
      const auto = () => automatic?.sessionId === sessionId && matchesAssistant(messageId, automatic.messageId) ? automatic : undefined;
      const state = React.useSyncExternalStore(subscribePlayback, () => callOpen ? 'call'
        : manual?.sessionId === sessionId && manual.messageId === messageId ? manual.audible ? 'playing' : 'pending'
          : auto()?.started ? 'playing' : auto() ? 'pending' : 'idle');
      const active = state === 'playing' || state === 'pending';
      if (!onRead && !active) return null;
      const label = active ? uiText('停止朗读', 'Stop reading') : uiText('朗读', 'Read aloud');
      return React.createElement(Tooltip, { label: state === 'call' ? uiText('通话结束后可朗读', 'Available after the call') : label, side: 'bottom' },
        React.createElement('button', { type: 'button', className: 'dsc-reply-action dsc-read-message', 'aria-label': label,
          'aria-disabled': state === 'call' || undefined, 'data-playing': active ? '' : undefined,
          onClick: () => {
            const current = auto();
            if (current) current.stop();
            else onRead?.();
          } },
        state === 'playing' ? React.createElement('span', { className: 'dsc-read-wave', 'aria-hidden': true },
          React.createElement('span'), React.createElement('span'), React.createElement('span'), React.createElement('span')) : icons.speaker()));
    }

    async function receiveReadAloud(sessionId: string, signal: AbortSignal): Promise<void> {
      const stream = desktop?.readAloud?.(sessionId, signal);
      if (!stream) return;
      type Playback = { id: string; messageId: string; location?: { turn: number; step: number }; rate: number;
        chunks: Uint8Array[]; finished: boolean; textFinished: boolean; planning: boolean; stopped?: boolean };
      const pending: Playback[] = [];
      let incoming: Playback | undefined;
      let playing: { entry: Playback; player: PcmPlayer; state: NonNullable<typeof automatic> } | undefined;

      function disposePlaying() {
        const current = playing;
        if (!current) return;
        playing = undefined;
        current.player.stop();
        void current.player.context.close().catch(() => {});
        if (automatic === current.state) {
          automatic = undefined;
          publishPlayback();
        }
      }

      function playNext() {
        if (playing || callOpen || manual || signal.aborted) return;
        const entry = pending.shift();
        if (!entry) return;
        const state = { sessionId, messageId: entry.messageId, location: entry.location,
          started: false, textFinished: entry.textFinished, planning: entry.planning, stop() {
          if (playing?.entry !== entry) return;
          entry.stopped = true;
          disposePlaying();
          const query = new URLSearchParams({ sessionId, playbackId: entry.id });
          void fetch(`/screen-voice/read-aloud/stop?${query}`, { method: 'POST', headers: API_HEADER }).catch(() => {});
          playNext();
        } };
        const player = new PcmPlayer({ outputSampleRate: 24_000, playbackRate: entry.rate }, () => {
          if (playing?.entry !== entry) return;
          disposePlaying();
          playNext();
        }, audible => {
          if (automatic !== state || !audible || state.started) return;
          state.started = true;
          publishPlayback();
        });
        playing = { entry, player, state };
        automatic = state;
        publishPlayback();
        void player.context.resume().catch(() => {});
        for (const chunk of entry.chunks.splice(0)) player.queue(chunk);
        if (entry.finished) player.finish();
      }

      const stop = () => {
        pending.length = 0;
        incoming = undefined;
        disposePlaying();
      };
      signal.addEventListener('abort', stop, { once: true });
      const unsubscribePlayback = subscribePlayback(() => { if (manual || callOpen) stop(); });
      try {
        for await (const frame of stream) {
          if (signal.aborted) break;
          if (callOpen || manual) continue;
          if (frame.type === 'ready') {
            if (!frame.playbackId) continue;
            incoming = { id: frame.playbackId, messageId: frame.messageId, location: frame.location, rate: frame.rate,
              chunks: [], finished: false, textFinished: frame.textFinished === true, planning: frame.planning === true };
            pending.push(incoming);
            playNext();
          } else if (frame.type === 'stop') stop();
          else if (frame.type === 'text-finished') {
            const entry = pending.find(entry => entry.id === frame.playbackId);
            if (entry) entry.textFinished = true;
            if (playing?.entry.id === frame.playbackId) {
              playing.entry.textFinished = playing.state.textFinished = true;
              publishPlayback();
            }
          }
          else if (frame.type === 'bind') {
            for (const entry of pending) if (entry.messageId === frame.id) entry.messageId = frame.messageId;
            if (playing?.entry.messageId === frame.id) {
              playing.entry.messageId = playing.state.messageId = frame.messageId;
              publishPlayback();
            }
          }
          else if (incoming && !incoming.stopped) {
            if (frame.type === 'audio') {
              const chunk = Uint8Array.from(atob(frame.audio), byte => byte.charCodeAt(0));
              if (playing?.entry === incoming) playing.player.queue(chunk);
              else incoming.chunks.push(chunk);
            } else {
              incoming.finished = true;
              if (playing?.entry === incoming) playing.player.finish();
            }
          }
        }
      } catch { /* Automatic playback is optional even when its local stream closes unexpectedly. */ }
      finally {
        unsubscribePlayback();
        signal.removeEventListener('abort', stop);
        stop();
      }
    }

    function DesktopLauncher({ sessionId, ctx }: { sessionId?: string; ctx: ClientContext }) {
      useUiLocale();
      const marker = React.useRef<HTMLSpanElement>(null);
      React.useLayoutEffect(() => {
        if (!supportsReadAloud(sessionId) || !desktop?.readAloud) return;
        const lifetime = new AbortController();
        void receiveReadAloud(sessionId, lifetime.signal);
        return () => {
          lifetime.abort();
          if (manual?.sessionId === sessionId) stopManual();
        };
      }, [sessionId]);
      React.useLayoutEffect(() => {
        const card = marker.current?.closest('[data-composer-card]');
        if (!card || !sessionId || !desktop) return;
        let opening = false;
        const launch = (event: Event) => {
          if (!(event.target instanceof Element) || !event.target.hasAttribute('data-workpai-voice-start') || opening) return;
          opening = true;
          void Promise.resolve()
            .then(() => desktop.open(sessionId))
            .then(result => {
              if (result === 'active-call') {
                showVoiceLaunchPopup(ctx, sessionId, uiText('请先挂断当前通话，再发起新的语音通话。', 'End the current call before starting another one.'));
              }
            })
            .catch(error => notifyOpenFailure(ctx, sessionId, error))
            .finally(() => { opening = false; });
        };
        card.addEventListener('workpai-voice-start', launch);
        return () => card.removeEventListener('workpai-voice-start', launch);
      }, [ctx, sessionId]);
      return sessionId ? React.createElement('span', { ref: marker, hidden: true, 'data-screen-voice-launcher': '' }) : null;
    }

    function OpenButton({ sessionId, ctx }: { sessionId?: string; ctx: ClientContext }) {
      useUiLocale();
      const [launching, setLaunching] = React.useState(false);
      if (nativeMode) return null;
      const open = async () => {
        if (!sessionId || launching) return;
        setLaunching(true);
        try { await postJson('/screen-voice/native/open', { sessionId }); }
        catch (error) { notifyOpenFailure(ctx, sessionId, error); }
        finally { setLaunching(false); }
      };
      return React.createElement('button', { type: 'button', className: 'dsc-toggle', disabled: launching, onClick: () => { void open(); }, 'aria-label': uiText('发起屏幕语音通话', 'Start voice and screen call') }, icons.phoneOutline());
    }

    const dictionaryCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { sensitivity: 'base', numeric: true });

    const voiceTerms: Record<string, string> = {
      '女声': 'Female', '男声': 'Male',
      '普通话': 'Mandarin', '多语种与方言': 'Multilingual and dialects', '英语': 'English',
      '保加利亚语': 'Bulgarian', '荷兰语': 'Dutch', '匈牙利语': 'Hungarian',
      '罗马尼亚语': 'Romanian', '丹麦语': 'Danish', '克罗地亚语': 'Croatian',
      '希腊语': 'Greek', '捷克语': 'Czech', '挪威语': 'Norwegian',
      '瑞典语': 'Swedish', '印地语': 'Hindi', '斯洛伐克语': 'Slovak',
      '芬兰语': 'Finnish', '乌尔都语': 'Urdu', '塞尔维亚语': 'Serbian',
      '墨西哥西班牙语': 'Mexican Spanish', '立陶宛语': 'Lithuanian', '拉脱维亚语': 'Latvian',
      '土耳其语': 'Turkish', '波斯语': 'Persian', '希伯来语': 'Hebrew',
      '蒙古语': 'Mongolian', '斯洛文尼亚语': 'Slovenian', '阿塞拜疆语': 'Azerbaijani',
      '波兰语': 'Polish', '加泰罗尼亚语': 'Catalan', '高棉语': 'Khmer',
      '巴西葡萄牙语': 'Brazilian Portuguese', '老挝语': 'Lao', '格鲁吉亚语': 'Georgian',
      '南非荷兰语': 'Afrikaans', '尼泊尔语': 'Nepali', '白俄罗斯语': 'Belarusian',
      '马拉雅拉姆语': 'Malayalam', '卢森堡语': 'Luxembourgish', '阿尔巴尼亚语': 'Albanian',
      '泰米尔语': 'Tamil', '僧伽罗语': 'Sinhala', '泰卢固语': 'Telugu',
      '爱沙尼亚语': 'Estonian', '宿务语': 'Cebuano', '波斯尼亚语': 'Bosnian',
      '缅甸语': 'Burmese', '亚美尼亚语': 'Armenian', '拉丁语': 'Latin',
      '冰岛语': 'Icelandic', '马耳他语': 'Maltese', '斯瓦希里语': 'Swahili',
      '哈萨克语': 'Kazakh', '塞舌尔克里奥尔语': 'Seychellois Creole', '乌克兰语': 'Ukrainian',
      '日语': 'Japanese', '韩语': 'Korean', '法语': 'French',
      '德语': 'German', '俄语': 'Russian', '意大利语': 'Italian',
      '西班牙语': 'Spanish', '葡萄牙语': 'Portuguese', '阿拉伯语': 'Arabic',
      '印尼语': 'Indonesian', '越南语': 'Vietnamese', '马来语': 'Malay',
      '泰语': 'Thai', '菲律宾语（他加禄语）': 'Filipino (Tagalog)',
      '甜妹': 'Sweet', '浪漫': 'Romantic', '风情': 'Expressive',
      '元气': 'Energetic', '亲切': 'Friendly', '自然': 'Natural',
      '俏丽': 'Lively', '可爱': 'Cute', '明亮': 'Bright',
      '清亮': 'Clear', '柔和': 'Soft', '清甜': 'Light and sweet',
      '纯净': 'Pure', '知性': 'Articulate', '清纯': 'Innocent',
      '成熟': 'Mature', '质感': 'Rich', '气声': 'Breathy',
      '稳重': 'Steady', '端庄': 'Dignified', '贵气': 'Refined',
      '温柔': 'Gentle', '高亢': 'High-pitched', '热情': 'Enthusiastic',
      '俏皮': 'Playful', '低沉': 'Deep', '浑厚': 'Resonant',
      '沉稳': 'Composed', '磁性': 'Magnetic', '轻快': 'Upbeat',
      'ABC口音': 'Chinese American accent', '温暖': 'Warm', '智慧': 'Wise',
      '东北': 'Northeastern Chinese', '直率': 'Direct', '积极': 'Positive',
      '多情': 'Emotional', '忧郁': 'Melancholic', '优雅': 'Elegant',
      '温润': 'Mellow', '睿智': 'Insightful', '博才': 'Knowledgeable',
      '干练': 'Efficient', '理智': 'Rational', '低音': 'Bass',
      '懵懂': 'Naive', '英式女声': 'British female', '英式男声': 'British male',
      '美式女声': 'American female', '美式男声': 'American male', '高傲妃子音': 'Regal and aloof',
      '天真男童音': 'Innocent boy', '可爱甜美音': 'Sweet and cute', '顽皮少年音': 'Mischievous teen',
      '温柔淡定女': 'Gentle and calm', '高雅气质女': 'Elegant and poised', '细腻柔声女': 'Delicate and soft',
      '温婉邻家女': 'Warm and approachable', '元气甜美女': 'Bright and sweet', '温暖痴情男': 'Warm and devoted',
      '睿智轻熟男': 'Mature and wise', '呆板大暖男': 'Earnest and warm', '阳光大男孩': 'Cheerful young man',
      '古代诗仙男': 'Classical poet', '稚气呆板女': 'Childlike and earnest', '阳光男童声': 'Cheerful boy',
      '戏剧化童声': 'Dramatic child', '飞天泡泡音': 'Bubbly', '飒爽利落女': 'Confident and crisp',
      '温暖治愈女': 'Warm and soothing', '抑扬顿挫女': 'Expressive', '沉稳质感男': 'Steady and rich',
      '利落从容女': 'Calm and direct', '优雅知性女': 'Elegant and articulate', '清爽利落男': 'Fresh and crisp',
      '沉稳权威女': 'Calm and authoritative', '激情推销男': 'Enthusiastic salesperson',
      '社交陪伴': 'Companionship', '广告营销': 'Advertising', '广播': 'Radio',
      '客服助手': 'Customer support', '旁白': 'Narration', '有声书': 'Audiobooks',
      '儿童故事': 'Children’s stories', '新闻播报': 'News', '语音助手': 'Voice assistants',
      '音乐电台': 'Music radio', '配音讲解': 'Voice-over', '方言': 'Dialects',
      '诗词朗诵': 'Poetry', '童声': 'Child voice', '英文': 'English',
      '儿童陪伴': 'Children’s companion', '社交陪伴（精品中文）': 'Companionship (Mandarin)', '角色音': 'Characters',
      '客服': 'Customer service', '社交陪伴（标杆音色）': 'Companionship (featured)', '消费电子-儿童有声书': 'Children’s audiobooks',
      '消费电子-儿童陪伴': 'Children’s devices', '直播带货': 'Live shopping',
    };
    function englishVoiceTerms(value?: string) {
      return value?.split('、').map(term => voiceTerms[term] ?? term).join(', ');
    }

    function SettingsCard({ ctx }: { ctx: ClientContext }) {
      useUiLocale();
      type SettingsResponse = import('./settings-types.js').SettingsResponse;
      type VoiceOption = import('./settings-types.js').VoiceOption;
      type SettingsDraft = Pick<ClientSettings, 'websocketUrl' | 'voice' | 'ttsVoice' | 'hotwords' | 'autoReadReplies'> & { rateMultiplier: string };
      type VoiceConfig = Pick<SettingsResponse, 'voices' | 'ttsVoices'>;

      const initialSettings: SettingsDraft = {
        websocketUrl: '',
        voice: 'longanqian_v3.1',
        ttsVoice: '',
        rateMultiplier: '1.0',
        hotwords: [],
        autoReadReplies: false,
      };
      const keyRef = 'DASHSCOPE_API_KEY';
      const [settings, setSettings] = React.useState(initialSettings);
      const [savedSettings, setSavedSettings] = React.useState(initialSettings);
      const [voiceConfig, setVoiceConfig] = React.useState<VoiceConfig | null>(null);
      const [apiKey, setApiKey] = React.useState('');
      const [keyConfigured, setKeyConfigured] = React.useState(false);
      const [loading, setLoading] = React.useState(true);
      const [saving, setSaving] = React.useState(false);
      const [status, setStatus] = React.useState('');
      const [failed, setFailed] = React.useState(false);
      const dictionaryRef = React.useRef<HTMLDialogElement>(null);
      const wordInputRef = React.useRef<HTMLInputElement>(null);
      const [dictionaryDraft, setDictionaryDraft] = React.useState<string[]>([]);
      const [dictionarySearch, setDictionarySearch] = React.useState('');
      const [wordEdit, setWordEdit] = React.useState<{ index?: number; value: string } | null>(null);
      const [wordError, setWordError] = React.useState('');
      const [confirmClear, setConfirmClear] = React.useState(false);

      React.useLayoutEffect(() => {
        wordInputRef.current?.focus({ preventScroll: true });
      }, [wordEdit !== null, wordEdit?.index]);
      React.useEffect(() => {
        const dialog = dictionaryRef.current;
        const onEscape = (event: KeyboardEvent) => {
          if (!dialog?.open || event.key !== 'Escape' || event.isComposing) return;
          event.stopPropagation();
          event.preventDefault();
          dialog.close();
        };
        window.addEventListener('keydown', onEscape, true);
        return () => {
          window.removeEventListener('keydown', onEscape, true);
          if (dialog?.open) dialog.close();
        };
      }, []);

      const applySaved = ({ websocketUrl, voice, ttsVoice, rateMultiplier, hotwords, autoReadReplies, voices, ttsVoices }: SettingsResponse) => {
        const saved = { websocketUrl, voice, ttsVoice, rateMultiplier: rateMultiplier.toFixed(1), hotwords, autoReadReplies };
        setSettings(saved);
        setSavedSettings(saved);
        setVoiceConfig({ voices, ttsVoices });
      };

      React.useEffect(() => {
        let active = true;
        const loadSettings = fetch(settingsPath).then(async (response) => {
          const value = await response.json() as SettingsResponse;
          if (!response.ok || !value.ok) throw new Error(uiText('加载实时语音设置失败', 'Could not load voice settings'));
          if (active) applySaved(value);
        }).catch(() => {
          if (active) {
            setFailed(true);
            setStatus(uiText('加载实时语音设置失败', 'Could not load voice settings'));
          }
        });
        const loadKey = ctx.remote?.credentials?.describe?.([keyRef]).then((result) => {
          if (active && result?.ok) {
            setKeyConfigured(Boolean(result.value?.[keyRef]?.configured));
          }
        }).catch(() => {});
        void Promise.all([loadSettings, loadKey]).finally(() => { if (active) setLoading(false); });
        return () => { active = false; };
      }, [ctx]);

      const voiceChanged = settings.websocketUrl !== savedSettings.websocketUrl
        || settings.ttsVoice !== savedSettings.ttsVoice
        || settings.rateMultiplier !== savedSettings.rateMultiplier
        || settings.hotwords.length !== savedSettings.hotwords.length
        || settings.hotwords.some((word, index) => word !== savedSettings.hotwords[index]);
      const readAloudChanged = settings.autoReadReplies !== savedSettings.autoReadReplies;
      const dirty = voiceChanged || readAloudChanged || Boolean(apiKey.trim());
      const busy = loading || saving;
      let isSingapore = false;
      try {
        isSingapore = new URL(settings.websocketUrl.trim()).hostname.endsWith('.ap-southeast-1.maas.aliyuncs.com');
      } catch { /* The user may still be entering the address. */ }
      const availableTtsVoices = voiceConfig?.ttsVoices.filter(option => !option.region || !isSingapore) ?? [];
      const selectedTtsVoice = availableTtsVoices.find(option => option.id === settings.ttsVoice) ?? availableTtsVoices[0];
      const savedVoice = voiceConfig?.voices.find(option => option.id === savedSettings.voice);
      const voice = isSingapore && savedVoice?.region === 'cn-beijing' ? initialSettings.voice : savedSettings.voice;
      const ttsVoice = selectedTtsVoice?.id ?? initialSettings.ttsVoice;

      const update = <K extends keyof SettingsDraft>(field: K, value: SettingsDraft[K]) => {
        setSettings((current) => ({ ...current, [field]: value }));
        setStatus('');
        setFailed(false);
      };

      const save = async () => {
        setSaving(true);
        setStatus('');
        setFailed(false);
        try {
          const key = apiKey.trim();
          if (key || voiceChanged) {
            const rateMultiplier = Number(settings.rateMultiplier);
            if (!Number.isFinite(rateMultiplier) || rateMultiplier < 0.5 || rateMultiplier > 2) {
              throw new Error(uiText('语速倍率须在 0.5 到 2.0 之间', 'Choose a speed between 0.5 and 2.0'));
            }
            if (!settings.websocketUrl.trim()) {
              throw new Error(uiText('请输入阿里云百炼业务空间的 WebSocket API 地址', 'Enter the WebSocket API URL for your Alibaba Cloud Model Studio workspace'));
            }
            if (key) {
              const result = await ctx.remote.credentials.set(keyRef, key).catch(() => null);
              if (!result?.ok) throw new Error(uiText('API Key 保存失败', 'Could not save API key'));
              setApiKey('');
              setKeyConfigured(true);
            }
            if (voiceChanged || readAloudChanged) {
              const { autoReadReplies, ...voiceSettings } = settings;
              const result = await postJson<SettingsResponse>(settingsPath, { ...voiceSettings, voice, ttsVoice, rateMultiplier,
                ...(readAloudChanged && { autoReadReplies }) });
              applySaved(result);
            }
          } else if (readAloudChanged) {
            applySaved(await postJson<SettingsResponse>(settingsPath, { autoReadReplies: settings.autoReadReplies }));
          }
          setStatus(readAloudChanged && !voiceChanged && !key
            ? uiText('已保存自动朗读设置。', 'Automatic read-aloud settings saved.')
            : uiText('已保存。朗读设置即时生效，其他设置在下次通话时生效。', 'Saved. Read-aloud settings apply immediately. Other changes apply on your next call.'));
        } catch (error) {
          setFailed(true);
          setStatus(String((error as { message?: unknown })?.message || error));
        } finally {
          setSaving(false);
        }
      };

      const discard = () => {
        setSettings(savedSettings);
        setApiKey('');
        setStatus('');
        setFailed(false);
      };

      const voiceDetails = (option: VoiceOption | undefined) => {
        if (option && !currentLanguage().startsWith('zh')) {
          const details = [option.gender, option.chinese, option.style].map(englishVoiceTerms).filter(Boolean).join(' · ');
          return option.scenario ? details + ' (' + englishVoiceTerms(option.scenario) + ')' : details;
        }
        const details = [option?.gender, option?.chinese, option?.style].filter(Boolean).join(' · ');
        return option?.scenario ? `${details}（${option.scenario}）` : details;
      };

      const renderTtsVoiceField = () => {
        const id = 'dsc-tts-voice';
        const hintId = `${id}-hint`;
        const details = voiceDetails(selectedTtsVoice);
        return React.createElement('div', { className: 'dsc-settings-field' },
          React.createElement('label', { className: 'dsc-settings-label', htmlFor: id }, uiText('音色', 'Voice')),
          React.createElement('select', {
            id, className: 'dsc-settings-input', 'aria-describedby': hintId,
            disabled: busy || availableTtsVoices.length === 0, value: ttsVoice,
            onChange: (event: import('react').ChangeEvent<HTMLSelectElement>) => update('ttsVoice', event.target.value),
          }, availableTtsVoices.map(option => React.createElement('option', { key: option.id, value: option.id },
            [uiText(option.label, /\p{Script=Han}/u.test(option.label) ? option.id : option.label), voiceDetails(option)].filter(Boolean).join(' · ')))),
          React.createElement('p', { id: hintId, className: 'dsc-settings-hint' },
            details && `${details} · `,
            React.createElement('a', {
              href: 'https://help.aliyun.com/zh/model-studio/qwen-audio-tts-voice-list#qwen-audio-3-1-tts-flash',
              target: '_blank', rel: 'noopener noreferrer',
            }, uiText('查看官方说明和试听', 'Voice guide and samples'))));
      };

      const openDictionary = () => {
        setDictionaryDraft([...settings.hotwords].sort(dictionaryCollator.compare));
        setDictionarySearch('');
        setWordEdit(null);
        setWordError('');
        setConfirmClear(false);
        dictionaryRef.current?.showModal();
      };

      const closeDictionary = () => dictionaryRef.current?.close();

      const resetDictionary = () => {
        if (dictionaryRef.current?.open) return;
        setDictionaryDraft([]);
        setDictionarySearch('');
        setWordEdit(null);
        setWordError('');
        setConfirmClear(false);
      };

      const startWordEdit = (index?: number) => {
        setConfirmClear(false);
        setWordError('');
        setWordEdit({ index, value: index === undefined ? '' : dictionaryDraft[index] });
      };

      const cancelWordEdit = () => {
        setWordEdit(null);
        setWordError('');
      };

      const commitWord = () => {
        if (!wordEdit) return;
        const word = wordEdit.value.trim();
        if (!word) {
          setWordError(uiText('请输入词或短语。', 'Enter a word or phrase.'));
        } else if (/[\r\n\u2028\u2029]/.test(word)) {
          setWordError(uiText('每条只能填写一个词或短语。', 'Enter one word or phrase at a time.'));
        } else if (dictionaryDraft.some((entry, index) => entry === word && index !== wordEdit.index)) {
          setWordError(uiText('这个词已在词库中。', 'This word is already in the dictionary.'));
        } else {
          const index = wordEdit.index;
          setDictionaryDraft(words => {
            const updated = [...words];
            if (index === undefined) updated.push(word);
            else updated[index] = word;
            return updated.sort(dictionaryCollator.compare);
          });
          cancelWordEdit();
        }
      };

      const renderWordEditor = (edit: NonNullable<typeof wordEdit>) => {
        const inline = edit.index !== undefined;
        const buttonClass = inline ? 'dsc-dictionary-icon' : undefined;
        return React.createElement('div', { className: 'dsc-dictionary-editor' },
          React.createElement('div', { className: 'dsc-dictionary-prompt' },
            React.createElement('input', {
              id: 'dsc-dictionary-input', ref: wordInputRef, className: 'dsc-settings-input', type: 'text', spellCheck: false,
              'aria-label': inline ? uiText('编辑词条', 'Edit entry') : uiText('添加词条', 'Add entry'),
              'aria-invalid': Boolean(wordError), 'aria-describedby': wordError ? 'dsc-dictionary-word-error' : undefined,
              placeholder: uiText('例如 DeepSeek Harness', 'For example, DeepSeek Harness'), value: edit.value,
              onChange: (event: import('react').ChangeEvent<HTMLInputElement>) => {
                setWordEdit({ ...edit, value: event.target.value });
                setWordError('');
              },
              onKeyDown: (event: import('react').KeyboardEvent<HTMLInputElement>) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  commitWord();
                }
              },
            }),
            React.createElement('button', {
              id: 'dsc-dictionary-cancel-word', type: 'button', className: buttonClass ?? 'dsc-settings-discard',
              title: inline ? uiText('取消', 'Cancel') : undefined, 'aria-label': inline ? uiText('取消编辑', 'Cancel editing') : undefined, onClick: cancelWordEdit,
            }, inline ? icons.close() : uiText('取消', 'Cancel')),
            React.createElement('button', {
              id: 'dsc-dictionary-commit-word', type: 'button', className: buttonClass ?? 'dsc-settings-save',
              title: inline ? uiText('更新', 'Update') : undefined, 'aria-label': inline ? uiText('更新词条', 'Update entry') : undefined, onClick: commitWord,
            }, inline ? svg(['m5 12 4 4L19 6'], 17) : uiText('加入', 'Add'))),
          wordError && React.createElement('p', { id: 'dsc-dictionary-word-error', className: 'dsc-dictionary-error', role: 'alert' }, wordError));
      };

      const dictionaryQuery = dictionarySearch.trim().toLowerCase();
      const visibleWords = dictionaryDraft.map((word, index) => ({ word, index }))
        .filter(({ word }) => word.toLowerCase().includes(dictionaryQuery));

      const renderDictionary = () => React.createElement('dialog', {
        id: 'dsc-dictionary-dialog', ref: dictionaryRef, className: 'dsc-dictionary',
        'aria-labelledby': 'dsc-dictionary-title', onClose: resetDictionary,
      },
        React.createElement('div', { className: 'dsc-dictionary-panel' },
          React.createElement('header', { className: 'dsc-dictionary-header' },
            React.createElement('h2', { id: 'dsc-dictionary-title' }, uiText('个人词库', 'Personal dictionary')),
            React.createElement('div', { className: 'dsc-dictionary-actions' },
              React.createElement('input', {
                id: 'dsc-dictionary-search', type: 'search', className: 'dsc-settings-input dsc-dictionary-search',
                'aria-label': uiText('搜索词条', 'Search entries'), placeholder: uiText('搜索词条', 'Search entries'), value: dictionarySearch, spellCheck: false,
                disabled: wordEdit !== null || confirmClear,
                onChange: (event: import('react').ChangeEvent<HTMLInputElement>) => setDictionarySearch(event.target.value),
              }),
              React.createElement('button', {
                id: 'dsc-dictionary-clear', type: 'button', className: 'dsc-settings-discard',
                disabled: dictionaryDraft.length === 0 || confirmClear, onClick: () => { cancelWordEdit(); setConfirmClear(true); },
              }, uiText('清空', 'Clear')),
              React.createElement('button', {
                id: 'dsc-dictionary-add', type: 'button', className: 'dsc-settings-save',
                disabled: wordEdit !== null || confirmClear, onClick: () => startWordEdit(),
              }, uiText('添加', 'Add')))),
          confirmClear && React.createElement('div', { className: 'dsc-dictionary-prompt' },
            React.createElement('span', null, uiText('清空全部 {0} 个词条？', 'Clear all {0} entries?', dictionaryDraft.length)),
            React.createElement('button', {
              id: 'dsc-dictionary-cancel-clear', type: 'button', className: 'dsc-settings-discard', onClick: () => setConfirmClear(false),
            }, uiText('取消', 'Cancel')),
            React.createElement('button', {
              id: 'dsc-dictionary-confirm-clear', type: 'button', className: 'dsc-settings-save',
              onClick: () => { setDictionaryDraft([]); setConfirmClear(false); },
            }, uiText('确认清空', 'Clear all'))),
          wordEdit && wordEdit.index === undefined && renderWordEditor(wordEdit),
          React.createElement('div', { className: 'dsc-dictionary-list' },
            visibleWords.length ? React.createElement('ul', null,
              visibleWords.map(({ word, index }) => React.createElement('li', { key: word, className: 'dsc-dictionary-row' },
                wordEdit?.index === index ? renderWordEditor(wordEdit) : React.createElement(React.Fragment, null,
                  React.createElement('span', { className: 'dsc-dictionary-word', title: word }, word),
                  React.createElement('div', { className: 'dsc-dictionary-actions dsc-dictionary-row-actions' },
                    React.createElement('button', {
                      type: 'button', className: 'dsc-dictionary-icon', title: uiText('编辑', 'Edit'), 'aria-label': uiText('编辑 {0}', 'Edit {0}', word),
                      disabled: wordEdit !== null || confirmClear, onClick: () => startWordEdit(index),
                    }, svg(['m15 5 4 4', 'm4 16 11-11a2.8 2.8 0 0 1 4 4L8 20H4Z'], 17)),
                    React.createElement('button', {
                      type: 'button', className: 'dsc-dictionary-icon', title: uiText('删除', 'Delete'), 'aria-label': uiText('删除 {0}', 'Delete {0}', word),
                      disabled: wordEdit !== null || confirmClear, onClick: () => setDictionaryDraft(words => words.filter(entry => entry !== word)),
                    }, svg(['M4 7h16', 'M9 7V4h6v3', 'm6 7 1 13h10l1-13', 'M10 11v5', 'M14 11v5'], 17))))))) :
              React.createElement('p', { className: 'dsc-dictionary-empty' }, dictionaryDraft.length ? uiText('没有找到匹配的词条', 'No matching entries') : uiText('词库为空', 'Your dictionary is empty'))),
          React.createElement('footer', { className: 'dsc-settings-footer dsc-dictionary-footer' },
            React.createElement('p', { className: 'dsc-settings-status' }, uiText('完成后请保存设置，下次通话生效。', 'Save settings when you finish. Changes apply on your next call.')),
            React.createElement('button', {
              id: 'dsc-dictionary-cancel', type: 'button', className: 'dsc-settings-discard', onClick: closeDictionary,
            }, uiText('取消', 'Cancel')),
            React.createElement('button', {
              id: 'dsc-dictionary-done', type: 'button', className: 'dsc-settings-save', disabled: wordEdit !== null || confirmClear,
              onClick: () => {
                const displayedWords = [...settings.hotwords].sort(dictionaryCollator.compare);
                if (dictionaryDraft.length !== displayedWords.length || dictionaryDraft.some((word, index) => word !== displayedWords[index])) {
                  update('hotwords', dictionaryDraft);
                }
                closeDictionary();
              },
            }, uiText('完成', 'Done')))));

      return React.createElement('section', { className: 'dsc-settings', 'data-open': true },
        React.createElement('div', { className: 'dsc-settings-head' },
          React.createElement('h2', { className: 'dsc-settings-head-text dsc-settings-name' }, uiText('语音', 'Voice')),
          dirty && React.createElement('span', { className: 'dsc-settings-pending' }, uiText('未保存', 'Unsaved'))),
        React.createElement('div', { className: 'dsc-settings-body' },
          React.createElement('div', { className: 'dsc-settings-field' },
            React.createElement('div', { className: 'dsc-settings-label' },
              React.createElement('label', { htmlFor: 'dsc-realtime-url' }, uiText('WebSocket API 地址', 'WebSocket API URL')),
              uiText('（', ' ('),
              React.createElement('a', {
                href: 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key',
                target: '_blank', rel: 'noopener noreferrer',
              }, uiText('阿里云百炼', 'Alibaba Cloud Model Studio')),
              uiText('）', ')')),
            React.createElement('input', {
              id: 'dsc-realtime-url', className: 'dsc-settings-input', type: 'url', autoComplete: 'off', spellCheck: false,
              disabled: busy, value: settings.websocketUrl,
              placeholder: uiText('wss://<业务空间 ID>.<地域>.maas.aliyuncs.com/api-ws/v1/realtime', 'wss://<workspace-id>.<region>.maas.aliyuncs.com/api-ws/v1/realtime'),
              'aria-describedby': 'dsc-realtime-url-hint',
              onChange: (event: import('react').ChangeEvent<HTMLInputElement>) => {
                update('websocketUrl', event.target.value);
              },
            }),
            React.createElement('p', { className: 'dsc-settings-hint', id: 'dsc-realtime-url-hint' },
              uiText('填写与 API Key 同地域的百炼业务空间地址。北京用 cn-beijing，新加坡用 ap-southeast-1。',
                'Use the workspace URL for your API key’s region. Use cn-beijing for Beijing or ap-southeast-1 for Singapore.'))),
          React.createElement('div', { className: 'dsc-settings-field' },
            React.createElement('div', { className: 'dsc-settings-field-head' },
              React.createElement('label', { className: 'dsc-settings-label', htmlFor: 'dsc-realtime-api-key' }, 'API Key'),
              React.createElement('span', { className: keyConfigured ? 'dsc-settings-badge' : 'dsc-settings-badge-muted' }, keyConfigured ? uiText('已设置', 'Configured') : uiText('未设置', 'Not set'))),
            React.createElement('input', {
              id: 'dsc-realtime-api-key', className: 'dsc-settings-input', type: 'password',
              autoComplete: 'off', disabled: busy, value: apiKey,
              placeholder: keyConfigured ? uiText('留空表示不修改', 'Leave blank to keep the current key') : uiText('输入与 WebSocket 地址对应的 API Key', 'Enter the API key for this WebSocket URL'),
              onChange: (event) => { setApiKey(event.target.value); setStatus(''); setFailed(false); },
            }),
            React.createElement('p', { className: 'dsc-settings-hint' }, uiText('API Key 保存在 DSH 凭据库。', 'Your API key is stored in the DSH credential store.'))),
          renderTtsVoiceField(),
          desktop?.readAloud && React.createElement('div', { className: 'dsc-settings-field' },
            React.createElement('div', { className: 'dsc-settings-field-head' },
              React.createElement('span', { className: 'dsc-settings-label' }, uiText('回复自动朗读', 'Read replies aloud automatically')),
              React.createElement(Switch, { className: 'dsc-auto-read-switch', label: uiText('回复自动朗读', 'Read replies aloud automatically'), checked: settings.autoReadReplies, disabled: busy,
                onChange: (enabled: boolean) => update('autoReadReplies', enabled) })),
            React.createElement('p', { className: 'dsc-settings-hint', id: 'dsc-auto-read-hint' },
              uiText('适用于所有项目主会话。会话右上角菜单也可以更改此设置。', 'Applies to all main project chats. You can also change it in the top-right chat menu.'),
              (!savedSettings.websocketUrl || !keyConfigured) && uiText(' 可先保存开关，配置百炼地址和 API Key 后即可朗读。', ' You can save this setting now and add the Model Studio URL and API key later.'))),
          React.createElement('div', { className: 'dsc-settings-field' },
            React.createElement('label', { className: 'dsc-settings-label', htmlFor: 'dsc-realtime-rate' }, uiText('朗读语速倍率', 'Read-aloud speed')),
            React.createElement('input', {
              id: 'dsc-realtime-rate', className: 'dsc-settings-input', type: 'number',
              min: 0.5, max: 2, step: 0.1, disabled: busy, value: settings.rateMultiplier,
              onChange: (event) => update('rateMultiplier', event.target.value),
            })),
          React.createElement('div', { className: 'dsc-settings-field' },
            React.createElement('button', {
              id: 'dsc-realtime-hotwords', type: 'button', className: 'dsc-settings-input dsc-dictionary-entry',
              disabled: busy, 'aria-haspopup': 'dialog', 'aria-controls': 'dsc-dictionary-dialog', onClick: openDictionary,
            }, React.createElement('span', null, uiText('个人词库', 'Personal dictionary')), React.createElement('span', null, uiText('{0} 个词条 ›', '{0} entries ›', settings.hotwords.length))),
            renderDictionary()),
          React.createElement('div', { className: 'dsc-settings-footer' },
            React.createElement('p', { className: 'dsc-settings-status', role: 'status', 'data-error': failed }, loading ? uiText('正在加载…', 'Loading…') : status),
            React.createElement('button', { type: 'button', className: 'dsc-settings-discard', disabled: !dirty || busy, onClick: discard }, uiText('放弃', 'Discard')),
            React.createElement('button', { type: 'button', className: 'dsc-settings-save', disabled: !dirty || busy, onClick: save }, saving ? uiText('保存中…', 'Saving…') : uiText('保存', 'Save')))));
    }

    const inject = ['locale', 'conversation', 'sessions', 'slots', 'uiWorkspace', 'remote', 'remote.credentials',
      ...(desktop?.readAloud && !nativeMode ? ['contextMenus'] : [])];
    function apply(ctx: ClientContext) {
      uiLocale = ctx.locale;
      if (nativeMode) {
        document.documentElement.dataset.screenVoiceNative = '1';
        if (nativeSessionId) queueMicrotask(() => { try { ctx.uiWorkspace.openSession(nativeSessionId); } catch { /* call reports errors */ } });
      }
      const disposers: (() => void)[] = [];
      if (!nativeMode) disposers.push(ctx.slots.inject('conversation.input.right', () => ctx.slots.register({ name: 'conversation.input.right', id: 'screen-voice-call', order: 18 }, (props) => React.createElement(desktop ? DesktopLauncher : OpenButton, { ...props, ctx }))));
      if (nativeMode) disposers.push(ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'screen-voice-call-window', order: 1000 }, CallWindow)));
      else {
        if (desktop?.readMessage) {
          disposers.push(ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
            name: 'conversation.chat.assistant-actions', id: 'screen-voice.read-message', order: 10,
          }, ({ sessionId, messageId }) => supportsReadAloud(sessionId) ? React.createElement(MessageReadAloud, {
            sessionId, messageId, onRead: () => void playMessage(ctx, sessionId, messageId),
          }) : null)));
          const unsubscribe = desktop.onCallChanged?.(sessionId => {
            callOpen = sessionId !== null;
            if (callOpen) stopManual();
            publishPlayback();
          });
          disposers.push(() => { unsubscribe?.(); callOpen = false; stopManual(); });
        }
        if (desktop?.readAloud && ctx.contextMenus) {
          const key = 'screen-voice.speaker';
          disposers.push(ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({ name: 'contextMenu.icon', key }, icons.speaker)));
          disposers.push(ctx.contextMenus.register({
            id: 'screen-voice.auto-read-replies', target: 'sessionHeader', order: 250,
            async resolve({ sessionId }, signal) {
              if (!supportsReadAloud(sessionId)) return [];
              const response = await fetch(settingsPath, { signal });
              const value = await response.json() as import('./settings-types.js').SettingsResponse;
              if (!response.ok || !value.ok) return [];
              return [{ id: 'toggle', label: value.autoReadReplies ? uiText('关闭自动朗读', 'Turn off automatic read-aloud') : uiText('开启自动朗读', 'Turn on automatic read-aloud'), icon: { key },
                failureLabel: uiText('无法保存自动朗读设置', 'Could not save read-aloud settings'), run: async () => {
                  await postJson(settingsPath, { autoReadReplies: !value.autoReadReplies });
                } }];
            },
          }));
        }
        if (desktop?.readAloud && ctx.slots.registerFactory) disposers.push(ctx.slots.registerFactory({
          name: 'workPai.voice.liveReplyActions', scope: 'root',
        }, LiveReadAloud));
        disposers.push(installSpeechTagRendering(ctx.slots));
        const settingsSection = { id: 'screen-voice-settings', order: 60 };
        disposers.push(ctx.slots.inject('settings.section', () => ctx.slots.register({
          ...settingsSection, name: 'settings.section', label: () => uiText('语音', 'Voice'),
        }, () => React.createElement(SettingsCard, { ctx }))));
        disposers.push(ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          ...settingsSection, name: 'settings.section.icon',
        }, ({ size }) => svg(['M3 10v4M7.5 6v12M12 2.5v19M16.5 8v8M21 10v4'], size))));
      }
      return () => {
        for (const dispose of disposers.reverse()) { try { dispose?.(); } catch { /* Cordis owns cleanup */ } }
        if (nativeMode) { delete document.documentElement.dataset.screenVoiceNative; void controller.stop(); }
      };
    }
    exports.inject = inject;
    exports.apply = apply;
    return module.exports as ClientPlugin;
  },
});
