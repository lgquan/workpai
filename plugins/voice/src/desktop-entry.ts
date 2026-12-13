import type { Context } from '@deepseek-ai/cordis';
import type { PluginContext } from './host-types.js';
import * as voicePlugin from './index.js';
import * as bailian from './voice-bailian.js';
import VoiceRuntime from './voice-runtime.js';

export function apply(ctx: Context): void {
  ctx.plugin(VoiceRuntime);
  ctx.plugin(bailian, { desktop: true });
  ctx.plugin({
    inject: voicePlugin.inject,
    // The voice plugin supports other hosts through its own DSH service shapes.
    apply: child => voicePlugin.apply(child as unknown as PluginContext, { desktop: true }),
  });
}
