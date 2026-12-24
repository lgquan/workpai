import { parseSpeechTags, SpeechTagParser } from 'voice/call-text';
import { createNativeWorkerHistory as createHistory } from '../generated/worker/native-history.js';
import { displayToolName } from './transcript.mjs';
import { appendFileChanges } from '../file-changes.mjs';

export { omitPresentedFileChanges } from '../generated/worker/native-history.js';

export function createNativeWorkerHistory(options) {
  return createHistory(options, { displayToolName, appendFileChanges, parseSpeechTags, SpeechTagParser });
}
