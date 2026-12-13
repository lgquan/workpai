import type { SessionControllerPort } from './host-types.js';

const OUTLINE_TIMEOUT_MS = 150;
const OUTLINE_TEXT_LENGTH = 120;
const RECENT_TURNS = 2;

interface OutlineEntry {
  turn: number;
  prompt: string;
  response: string;
}

interface BusyTaskContext {
  question?: string;
  recentTurns?: readonly { user: string; assistant: string }[];
}

export function cleanBusyContextText(value: unknown, limit = OUTLINE_TEXT_LENGTH): string {
  if (typeof value !== 'string') return '';
  return value
    // The host collapses newlines and may clip the closing marker from a preview.
    .replace(/(`+|~{3,})[\s\S]*?(?:\1|$)/gu, ' ')
    .replace(/<(pre|code)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, ' ')
    .replace(/!\[[^\]]*(?:\]|$)(?:\([^)]*(?:\)|$)|\[[^\]]*(?:\]|$))?/gu, ' ')
    .replace(/<img\b[^>]*(?:>|$)|data:image\/\S+/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/u, '')
    .trimEnd();
}

function isOutlineEntry(value: unknown): value is OutlineEntry {
  return value !== null && typeof value === 'object'
    && 'turn' in value && typeof value.turn === 'number' && Number.isSafeInteger(value.turn) && value.turn >= 0
    && 'prompt' in value && typeof value.prompt === 'string'
    && 'response' in value && typeof value.response === 'string';
}

export async function loadBusyTaskContext(
  controller: SessionControllerPort | null | undefined,
  sessionId: string,
  turn: number | undefined,
  signal: AbortSignal,
): Promise<BusyTaskContext | undefined> {
  if (!controller?.projections || turn === undefined || signal.aborted) return;

  const lookup = new AbortController();
  const cancel = () => lookup.abort(signal.reason);
  const stopped = new Promise<undefined>(resolve => {
    lookup.signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, OUTLINE_TIMEOUT_MS);
  try {
    const projection = await Promise.race([controller.projections({ sessionId }, lookup.signal), stopped]);
    if (lookup.signal.aborted || projection?.kind === 'migration-required') return;
    const outline: unknown = projection?.values?.turnOutline;
    if (!Array.isArray(outline)) return;
    const current: unknown = outline.at(-1);
    if (!isOutlineEntry(current) || current.turn !== turn || current.response.trim()) return;

    const question = cleanBusyContextText(current.prompt);
    const recentTurns: { user: string; assistant: string }[] = [];
    let beforeTurn = turn;
    for (let index = outline.length - 2; index >= 0 && recentTurns.length < RECENT_TURNS; index -= 1) {
      const entry: unknown = outline[index];
      if (!isOutlineEntry(entry) || entry.turn >= beforeTurn) continue;
      beforeTurn = entry.turn;
      const user = cleanBusyContextText(entry.prompt);
      const assistant = cleanBusyContextText(entry.response);
      if (user && assistant) recentTurns.push({ user, assistant });
    }
    if (!question && !recentTurns.length) return;
    return {
      ...(question ? { question } : {}),
      ...(recentTurns.length ? { recentTurns: recentTurns.reverse() } : {}),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}
