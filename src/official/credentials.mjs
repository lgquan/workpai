import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local';

const prefix = 'workpai:v1:';
const cryptoSlot = Symbol('credentialCrypto');
let hostCrypto;

export function configureCredentialCrypto(crypto) {
  if (typeof crypto?.encrypt !== 'function' || typeof crypto?.decrypt !== 'function') {
    throw new Error('Electron credential encryption is required.');
  }
  hostCrypto = crypto;
}

async function seal(crypto, address, value) {
  return prefix + await crypto.encrypt(JSON.stringify([address, value]));
}

async function unseal(crypto, address, envelope) {
  if (typeof envelope !== 'string' || !envelope.startsWith(prefix)) {
    throw new Error('Unsupported encrypted credential format.');
  }
  const data = JSON.parse(await crypto.decrypt(envelope.slice(prefix.length)));
  if (!Array.isArray(data) || data.length !== 2 || data[0] !== address) {
    throw new Error('Encrypted credential has the wrong address.');
  }
  return data[1];
}

async function openRecord(crypto, key, record) {
  if (record === undefined) return undefined;
  const envelope = record.kind === 'grant' ? record.payload : record.key;
  const value = await unseal(crypto, key, envelope);
  if (value?.kind !== record.kind) throw new Error('Encrypted credential has the wrong record kind.');
  return value;
}

// The official provider still owns persistence, locking, reloads and change events.
export default class SecureCredentialProvider extends LocalCredentialProvider {
  constructor(ctx, config) {
    super(ctx, config);
    // Cordis exposes service methods through a traceable Proxy.
    this[cryptoSlot] = hostCrypto;
  }

  async resolve(ref) {
    const credential = await super.resolve(ref);
    if (credential?.source !== 'file') return credential;
    return { ...credential, value: await unseal(this[cryptoSlot], ref, credential.value) };
  }

  async describe(ref) {
    const info = await super.describe(ref);
    return info.source === 'file' ? { ...info, masked: '••••••••' } : info;
  }

  async set(ref, value) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('A stored credential must contain a non-empty value.');
    }
    return super.set(ref, await seal(this[cryptoSlot], ref, value));
  }

  async readRecord(key) {
    return openRecord(this[cryptoSlot], key, await super.readRecord(key));
  }

  async modifyRecord(key, mutate) {
    const result = await super.modifyRecord(key, async record => {
      const value = await mutate(await openRecord(this[cryptoSlot], key, record));
      if (value === undefined) return undefined;
      const envelope = await seal(this[cryptoSlot], key, value);
      return value.kind === 'grant'
        ? { kind: value.kind, payload: envelope }
        : { kind: value.kind, key: envelope };
    });
    return openRecord(this[cryptoSlot], key, result);
  }
}
