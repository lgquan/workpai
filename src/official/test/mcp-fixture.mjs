import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

export async function connectMcp(t, server) {
  const [direct, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'workpai-worker-test', version: '1' });
  await server.instance.connect(peer);
  await client.connect(direct);
  t.after(() => client.close());
  return client;
}
