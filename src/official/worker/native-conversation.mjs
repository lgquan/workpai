import {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL, SESSION_LOG_EXPORT_PATH,
  serializeSessionLog, sessionLogExportDeps, sessionLogZipFilename, streamSessionLogZip,
} from '@deepseek-ai/dsh-session-log-export';
import { resolveFfmpeg } from 'voice/binaries';
import { captureScreen } from 'voice/capture';
import { prepareTransientSession } from './transient-session.mjs';
import { createNativeWorkerHistory } from './native-history.mjs';
import { appendConversationTitle, generateConversationTitle, initialConversationTitle } from './conversation-title.mjs';
import { readPrompt, fileChunks } from '../generated/worker/native-input.js';
import { workspaceWriteWaitEvent } from './workspace-writes.mjs';
import { isDirectProjectChat, publishProjectChat, worktreeProjectionEvent } from '../project-chat.mjs';
import { projectWorkerId } from './service.mjs';
import { projectClaudeSessionPrefix, workerSessionPrefix } from './native-composer.mjs';
import { listNativeSkills, readNativeSkill } from './native-skills.mjs';
import { createNativeWorkerConversations as createNativeWorkerConversationsTyped } from '../generated/worker/native-lifecycle.js';

export { healthEvent, runHealthProjection, modelRetryProjection } from '../generated/worker/native-input.js';
export { projectResumeProjection } from '../generated/worker/native-conversation.js';

export function createNativeWorkerConversations(ctx, workers, resolveModel, worktrees, organizerModel = () => null) {
  return createNativeWorkerConversationsTyped({
    ctx, workers, resolveModel, worktrees, organizerModel,
    projectClaudeSessionPrefix, workerSessionPrefix, projectWorkerId,
    worktreeProjectionEvent, workspaceWriteWaitEvent,
    readPrompt, fileChunks, prepareTransientSession, listNativeSkills, readNativeSkill, isDirectProjectChat,
    initialConversationTitle, appendConversationTitle, generateConversationTitle, publishProjectChat,
    createNativeWorkerHistory: options => createNativeWorkerHistory(options),
    sessionLogZipFilename,
    streamProjectLog: (session, id, signal) => streamSessionLogZip(sessionLogExportDeps(ctx),
      serializeSessionLog(session.header, session.snapshotEvents()), id, false, DEFAULT_SESSION_LOG_COMPRESSION_LEVEL, signal),
    captureVoiceScreen: async () => captureScreen(resolveFfmpeg().path, { maxWidth: null }),
  });
}
