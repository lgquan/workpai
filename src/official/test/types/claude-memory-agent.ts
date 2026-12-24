import { runClaudeMemoryAgent as run, type ClaudeMemoryOptions } from '../../typed/worker/claude-memory-agent.js';

const options: ClaudeMemoryOptions = {
  cwd: 'work', configDir: 'config', model: 'local', apiKey: 'fixture', signal: new AbortController().signal,
  persist: false, prompt: 'Summarize.', systemPrompt: 'Local test.',
};
const first = await run(options);
const resumed = await run({
  ...options, persist: true, resume: first.sessionId, contextWindow: 32_000, modelProvider: 'local',
  lookupMemory: input => input.source ? { original: null } : { records: [] },
  lookupTask: taskId => taskId.toUpperCase(),
  onUsage(sample) {
    const complete: boolean = sample.complete;
    const amount: number | undefined = sample.reportedPrice?.amount;
    void [complete, amount];
  },
});
const text: string = resumed.text;
const used: number | undefined = resumed.usedTokens;
void [text, used];

// @ts-expect-error The caller supplies a signal and retains its controller.
void run({ ...options, signal: new AbortController() });
// @ts-expect-error The SDK resumes a session by its string ID.
void run({ ...options, resume: true });
// @ts-expect-error Decision version history is outside the memory organizer's lookup contract.
void run({ ...options, lookupMemory: () => ({ versions: [] }) });
// @ts-expect-error Context sampling may be unavailable even for a persisted session.
const required: number = resumed.usedTokens;
