import { runProfile } from '@deepseek-ai/dsh/profile-boot';
import { handleVoiceSettings, prepareBailianTranscription, webMessageRequestAllowed } from 'voice';
import { parseSpeechTags } from 'voice/call-text';
import * as workspaceMemoryPlugin from '../../plugins/memory/cordis.mjs';
import * as projectTasksPlugin from '../../plugins/project-tasks/cordis.mjs';
import { createArchiveDeletion } from '../../plugins/session-archive/delete.mjs';
import { createArchiveDiscovery } from '../../plugins/session-archive/discovery.mjs';
import { previewNoticeAdapter } from '../../plugins/brand/preview-notice.mjs';
import { sidebarGuideAdapter } from '../../plugins/brand/sidebar-guide.mjs';
import { memoryTabAdapter } from '../../plugins/ui/memory-tab.mjs';
import { modelSettingsAdapter } from '../../plugins/ui/model-settings.mjs';
import { withPinnedWorkspaceTree, withProjectDialog } from '../../plugins/brand/workspace-tree.mjs';
import { createGlobalRouter, globalRouterId, globalRouterIdPattern, globalRouterName, globalRouterRestriction, isGlobalRouter } from '../../plugins/global-router/index.mjs';
import { globalReplyText } from '../../plugins/global-router/read-aloud.mjs';
import { globalRouterClientAdapter } from '../../plugins/global-router/native-client.mjs';
import { trackArchiveAgentLifecycle } from './archive-agent-lifecycle.mjs';
import { generateTaskAnswer } from './worker/task-question.mjs';
import { handleWorkerRequest } from './worker/api.mjs';
import { createWorkerWorkspaceTools } from './worker/dsh-workspace-tools.mjs';
import { createExternalFileRecorder, serveFileChanges } from './file-changes.mjs';
import { adaptFileChangesClient } from './file-changes-client.mjs';
import { adaptModelProviderOrderClient, createModelProviderOrder } from './model-provider-order.mjs';
import { createWechatBridge } from './wechat.mjs';
import { createUnattendedReminders } from './unattended.mjs';
import { observeMarinaHealth } from './marina-health.mjs';
import { relayWorkerReport } from './marina-relay.mjs';
import { createWorkerModels } from './worker/models.mjs';
import { createNativeWorkerConversations, modelRetryProjection, projectResumeProjection, runHealthProjection } from './worker/native-conversation.mjs';
import { resolveOfficePython } from './worker/native-skills.mjs';
import { createProjectMemoryRunner } from './worker/memory-agent.mjs';
import { createNativeTaskQuestions } from './worker/native-task-question.mjs';
import { workerComposerAdapter } from './worker/native-composer.mjs';
import { workerPerformanceProjection } from './worker/performance.mjs';
import { workerContextProjection } from './worker/context-usage.mjs';
import { createWorkerService } from './worker/service.mjs';
import * as connectorsPlugin from '../../plugins/connectors/index.mjs';
import { createKnowledgeBase } from './knowledge.mjs';
import { prepareKnowledgeFolder } from './knowledge-folder.mjs';
import { enableProjectChat, isDirectProjectChat, projectWorktreeProjection, publishProjectChat, reconcileProjectChatActivity, rememberProjectModel } from './project-chat.mjs';
import { retireLegacyProjectChats } from './legacy-project-cleanup.mjs';
import { createProjectRouter } from './project-router.mjs';
import { marinaVoiceOperations, openVoiceStream } from './voice-host.mjs';
import { createProjectDelegation, requestUuid } from './project-delegation.mjs';
import { createWorkspaceProjects } from './workspace-projects.mjs';
import { createProjectWorktrees, worktreeFileSidebarAdapter } from './project-worktrees.mjs';
import { workspaceWriteWaitProjection } from './worker/workspace-writes.mjs';
import { bindHost } from './generated/host.js';

// JS plugins and optional voice workspace outputs are bound here so a clean
// checkout can typecheck and build the host before compiling the plugins.
export const createHost = bindHost({
  runProfile,
  handleVoiceSettings, prepareBailianTranscription, webMessageRequestAllowed, parseSpeechTags,
  workspaceMemoryPlugin,
  projectTasksPlugin,
  createArchiveDeletion,
  createArchiveDiscovery,
  previewNoticeAdapter,
  sidebarGuideAdapter,
  memoryTabAdapter,
  modelSettingsAdapter,
  withPinnedWorkspaceTree, withProjectDialog,
  createGlobalRouter, globalRouterId, globalRouterIdPattern, globalRouterName, globalRouterRestriction, isGlobalRouter,
  globalReplyText,
  globalRouterClientAdapter,
  trackArchiveAgentLifecycle,
  generateTaskAnswer,
  handleWorkerRequest,
  createWorkerWorkspaceTools,
  createExternalFileRecorder, serveFileChanges,
  adaptFileChangesClient,
  adaptModelProviderOrderClient, createModelProviderOrder,
  createWechatBridge,
  createUnattendedReminders,
  observeMarinaHealth,
  relayWorkerReport,
  createWorkerModels,
  createNativeWorkerConversations, modelRetryProjection, projectResumeProjection, runHealthProjection,
  resolveOfficePython,
  createProjectMemoryRunner,
  createNativeTaskQuestions,
  workerComposerAdapter,
  workerPerformanceProjection,
  workerContextProjection,
  createWorkerService,
  connectorsPlugin,
  createKnowledgeBase,
  prepareKnowledgeFolder,
  enableProjectChat, isDirectProjectChat, projectWorktreeProjection, publishProjectChat, reconcileProjectChatActivity, rememberProjectModel,
  retireLegacyProjectChats,
  createProjectRouter,
  marinaVoiceOperations, openVoiceStream,
  createProjectDelegation, requestUuid,
  createWorkspaceProjects,
  createProjectWorktrees, worktreeFileSidebarAdapter,
  workspaceWriteWaitProjection,
});
