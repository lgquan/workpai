import { maxKnowledgeText } from '../knowledge.mjs';
import { isDirectProjectChat } from '../project-chat.mjs';
import { bindWorkerApi } from '../generated/worker/api.js';

export const handleWorkerRequest = bindWorkerApi(isDirectProjectChat, maxKnowledgeText);
