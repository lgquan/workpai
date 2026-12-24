import { requestedFollowupChannel, revisesFollowup } from '../../typed/followup-channel.js';
import { voicePageReference } from '../../typed/voice-context.js';
requestedFollowupChannel('完成后发到微信', 'follow');
revisesFollowup('完成后提醒我');
voicePageReference('读一下这页');
// @ts-expect-error text must be a string
requestedFollowupChannel(42);
// @ts-expect-error action has a closed set of values
requestedFollowupChannel('提醒我', 'send');
