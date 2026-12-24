import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../panel.css', import.meta.url), 'utf8');
const sessionCss = readFileSync(new URL('../session.css', import.meta.url), 'utf8');
const chatCss = readFileSync(new URL('../chat.css', import.meta.url), 'utf8');
const connectorsCss = readFileSync(new URL('../connectors.css', import.meta.url), 'utf8');
const modelProviderOrderCss = readFileSync(new URL('../model-provider-order.css', import.meta.url), 'utf8');
const wechatCss = readFileSync(new URL('../wechat.css', import.meta.url), 'utf8');
const surfacesCss = readFileSync(new URL('../surfaces.css', import.meta.url), 'utf8');
const conversationCss = readFileSync(new URL('../conversation.css', import.meta.url), 'utf8');
const sidebarCss = readFileSync(new URL('../sidebar.css', import.meta.url), 'utf8');
const scheduleCss = readFileSync(new URL('../schedule.css', import.meta.url), 'utf8');
const settingsCss = readFileSync(new URL('../settings.css', import.meta.url), 'utf8');
const wechatIcon = readFileSync(new URL('../wechat.png', import.meta.url)).toString('base64');

interface UiHost {
  on(event: 'webserver/index-inject', handler: (injections: { kind: 'style'; text: string }[]) => void): void;
}

export function apply(ctx: UiHost) {
  ctx.on('webserver/index-inject', injections => {
    for (const text of [css, sessionCss, chatCss, connectorsCss, modelProviderOrderCss]) injections.push({ kind: 'style', text });
    injections.push({ kind: 'style', text: ':root{--workpai-wechat-image:url(data:image/png;base64,' + wechatIcon + ')}\n' + wechatCss });
    injections.push({ kind: 'style', text: surfacesCss });
    injections.push({ kind: 'style', text: conversationCss });
    injections.push({ kind: 'style', text: sidebarCss });
    injections.push({ kind: 'style', text: scheduleCss });
    injections.push({ kind: 'style', text: settingsCss });
  });
}
