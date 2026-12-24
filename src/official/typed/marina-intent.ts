import { loadLegacy } from './legacy-loader.js';

type UsedRange = { start: number; end: number };
interface IntentEntry { text: string; tail?: string; }
interface IntentSnapshot { readonly [key: string]: unknown; }
interface LegacyModule {
  tailSnapshot(entry: IntentEntry, goals: readonly unknown[]): IntentSnapshot;
  fullyConsumed(input: { text: string; used: readonly UsedRange[] }): boolean;
  intentSnapshot(utterances: readonly unknown[], goals: readonly unknown[], nextId: number, correction?: string, history?: readonly unknown[], taskGraph?: boolean): IntentSnapshot | undefined;
  parseIntent(snapshot: IntentSnapshot, reply: unknown, utterances?: ReadonlyMap<string, unknown>): readonly unknown[];
}
const legacy = await loadLegacy<LegacyModule>('../marina-intent.legacy.mjs');
export const tailSnapshot = legacy.tailSnapshot;
export const fullyConsumed = legacy.fullyConsumed;
export const intentSnapshot = legacy.intentSnapshot;
export const parseIntent = legacy.parseIntent;
export type { IntentEntry, IntentSnapshot, UsedRange };
