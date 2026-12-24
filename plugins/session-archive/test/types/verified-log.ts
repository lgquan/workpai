import type { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { createLogVerifier } from '../../typed/verified-log.js';
import type { ArchiveLogs } from '../../typed/verified-log.js';

declare const jsonl: JsonlSessionPersistence;
declare const id: SessionId;
const verify = createLogVerifier(jsonl, 'sessions', () => false, () => false);
const directory: Promise<string | undefined> = verify(id, { parentId: id, executor: true });
const missing: ArchiveLogs = { async stat() { return undefined; }, async hasStoredJsonl() { return false; } };
const unsupported: ArchiveLogs = { stat: missing.stat };
// @ts-expect-error The public capability must positively report a boolean.
const vague: ArchiveLogs = { stat: missing.stat, async hasStoredJsonl() { return undefined; } };
// @ts-expect-error The JSONL backend's lookup helper is private.
jsonl.findLog(id);
// @ts-expect-error A child without an owner must never enter verification.
verify(id, { executor: true });
// @ts-expect-error Use the validated session identity at the plugin boundary.
verify('unvalidated');
