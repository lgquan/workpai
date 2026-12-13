import { readFile } from 'node:fs/promises';

export function readLegacyAdaptiveReasoning(path) {
  let evidence;
  return async function hasLegacyAdaptiveReasoning({ display, baseUrl, routeId, reasoningEfforts, profileEffort }) {
    // Preserve capabilities adopted before the settings card was removed, while their mapping still matches.
    if (!path || display.protocol !== 'anthropic-messages' || baseUrl !== 'https://api.anthropic.com' || !reasoningEfforts) return false;
    evidence ??= readFile(path, 'utf8').then(raw => new Map(JSON.parse(raw))).catch(() => new Map());
    const record = (await evidence).get(routeId);
    const stamp = JSON.stringify([Object.entries(reasoningEfforts).sort(), profileEffort]);
    return record?.capability?.mode === 'adaptive' && record.stamp === stamp;
  };
}
