import type { CredentialCrypto, DesktopMessage, Frame, HostMessage, HostOptions, HostRuntime } from '../../typed/host-protocol.js';
import type { HostBindings } from '../../typed/host-services.js';
import type { DesktopBindings } from '../../typed/desktop-bindings.js';
import { bindDesktop } from '../../typed/desktop.js';
import { bindHost } from '../../typed/host.js';
import { runHostProcess } from '../../typed/host-process.js';
import { startHostProcess } from '../../typed/process-bridge.js';
import { superviseHost, watchHost } from '../../typed/host-health.js';
import { createDesktopIdleWatch } from '../../typed/desktop-idle.js';
import { createPersonalProfile } from '../../typed/personal-profile.js';
import { configureCredentialCrypto } from '../../typed/credentials.js';

declare const bindings: HostBindings;
declare const desktop: DesktopBindings;
declare const options: HostOptions;
declare const crypto: CredentialCrypto;
declare const output: (frame: Frame) => void;
declare function send(message: HostMessage): void;
declare function receive(message: DesktopMessage): void;

send({ type: 'stream', id: '1', endpoint: 'session/events', payload: {}, hasUplink: false });
send({ type: 'request-chunk', id: '2', bytes: 'YWJj' });
send({ type: 'host-ping', id: 1 });
// @ts-expect-error Polling IDs are integers, unlike request IDs.
send({ type: 'host-ping', id: '1' });
// @ts-expect-error Binary requests must be base64-encoded over the JSON channel.
send({ type: 'request-chunk', id: '2', bytes: new Uint8Array() });
// @ts-expect-error A stream opener must specify whether uplink is enabled.
send({ type: 'stream', id: '1', endpoint: 'session/events' });
receive({ type: 'browser-check-decision', id: '1', approvalId: '2', allowed: false });
// @ts-expect-error An unrelated decision cannot authorize a pending browser check.
receive({ type: 'browser-check-decision', id: '1', allowed: true });
output({ type: 'error', failure: { kind: 'remote', code: 'invalid', message: 'failed' } });
// @ts-expect-error Remote failures must carry a gateway error code.
output({ type: 'error', failure: { kind: 'remote', message: 'failed' } });

configureCredentialCrypto(crypto);
// @ts-expect-error Both directions of the desktop service must be present.
configureCredentialCrypto({ encrypt: crypto.encrypt });
const createHost = bindHost(bindings);
const host: Promise<HostRuntime> = createHost(options);
runHostProcess(createHost);
// @ts-expect-error Runtime close must be awaited before IPC disconnects.
runHostProcess(async opts => ({ ...await createHost(opts), close: () => {} }));
bindDesktop(desktop);
// @ts-expect-error Settings must expose both command and close.
bindDesktop({ ...desktop, desktopSettings: () => ({}) });
// @ts-expect-error Host boot needs a full set of voice and worker adapters.
bindHost({ runProfile: bindings.runProfile });
const profile = await createPersonalProfile(options.dataRoot);
await profile.handle(new Request('http://localhost'), '/api/personal-profile');
// @ts-expect-error The profile endpoint only accepts Fetch requests.
await profile.handle('GET', '/api/personal-profile');

const watch = createDesktopIdleWatch(undefined, options.watchIdle, () => () => {});
watch.start('opaque');
// @ts-expect-error Idle checks are keyed by a run ID.
watch.cancel(1);
const monitor = watchHost({ probe: id => send({ type: 'host-ping', id }), onChange() {} });
monitor.acknowledge(3);
// @ts-expect-error Health probes have numeric IDs.
monitor.acknowledge('3');
const service = superviseHost({
  start: onChange => startHostProcess(desktop.createDesktopIdleWatch, options.dataRoot, crypto, 'node',
    undefined, { notifyProject: options.notifyProject, notifyCompletion: options.notifyCompletion }, options.systemPaths, { onChange }),
  onChange() {}, canRestart: () => true, onRestart() {},
});
service.openStream('updates', {}, false, output);
// @ts-expect-error Missing event handlers cannot be replaced with a transport payload.
service.openStream('updates', {}, false, {});
// @ts-expect-error A session request must use Fetch to carry abort signals.
service.fetch({ method: 'GET', url: '/' });
