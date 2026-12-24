import type { BrowserCommand } from '../../typed/client.js';

declare function dispatch(command: BrowserCommand): void;
const envelope = { id: 'command', sessionId: 'session' };

dispatch({ ...envelope, kind: 'capture' });
dispatch({ ...envelope, kind: 'close', target: { kind: 'matching', query: 'page' }, protectedLeases: [] });
dispatch({ ...envelope, kind: 'open', url: 'https://example.org' });
// @ts-expect-error Closing a tab must carry the list of busy leases.
dispatch({ ...envelope, kind: 'close', target: { kind: 'all' } });
// @ts-expect-error A title/URL target needs a query.
dispatch({ ...envelope, kind: 'close', target: { kind: 'matching' }, protectedLeases: [] });
// @ts-expect-error Revealing a guest requires its lease.
dispatch({ ...envelope, kind: 'reveal' });

window.officialDesktop?.browserControlResult('command', { status: 'not_found', closed: 0 });
// @ts-expect-error An ambiguous close may never report a changed tab count.
window.officialDesktop?.browserControlResult('command', { status: 'ambiguous', closed: 1, matches: [] });
