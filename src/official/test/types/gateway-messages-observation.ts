import {
  messageOutputKind, observeMessagesJson, observeMessagesStream,
  type MessagesOutputKind,
} from '../../typed/worker/gateway-messages.js';

const source: AsyncIterable<Uint8Array> = (async function* () { yield new Uint8Array(); }());
const output: MessagesOutputKind | undefined = messageOutputKind({
  type: 'content_block_delta', delta: { type: 'text_delta', text: 'visible' },
});
const observedStream: AsyncIterable<Uint8Array> = observeMessagesStream(source, (_event, arrivedAt) => {
  const timestamp: number = arrivedAt;
  void timestamp;
});
const observedJson: AsyncIterable<Uint8Array> = observeMessagesJson(source, message => { void message; });
void [output, observedStream, observedJson];

// @ts-expect-error The wire observer only accepts byte streams.
observeMessagesStream((async function* () { yield 'event: message_stop'; }()), () => {});
// @ts-expect-error Message output kinds are a closed set.
const invalidOutput: MessagesOutputKind = 'thinking';
void invalidOutput;
