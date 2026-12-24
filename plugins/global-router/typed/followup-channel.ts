import { loadLegacy } from './legacy-loader.js';

type FollowupAction = 'follow' | 'cancel';
type FollowupChannel = 'desktop' | 'wechat';
interface LegacyModule {
  revisesFollowup(text: string): boolean;
  requestedFollowupChannel(text: string, action?: FollowupAction): FollowupChannel | undefined;
}
const legacy = await loadLegacy<LegacyModule>('../followup-channel.legacy.mjs');
export const revisesFollowup = legacy.revisesFollowup;
export const requestedFollowupChannel = legacy.requestedFollowupChannel;
