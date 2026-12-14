import { readFileSync } from 'node:fs';

// A trial never changes the normal launch target until its window reports ready.
const current = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const trial = process.argv.find(arg => /^--workpai-trial=\d+\.\d+\.\d+$/.test(arg));
const version = trial ? trial.split('=')[1] : current.version;
await import('./v/' + version + '/src/main.mjs');
