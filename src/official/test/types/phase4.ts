import { fullyConsumed } from '../../typed/marina-intent.js';
import { isKnowledgeLibraryRequest } from '../../typed/knowledge-tools.js';
fullyConsumed({ text: '打开计算器', used: [] });
isKnowledgeLibraryRequest('列出知识库');
// @ts-expect-error ranges require numeric offsets
fullyConsumed({ text: 'x', used: [{ start: '0', end: 1 }] });
// @ts-expect-error knowledge request text must be a string
isKnowledgeLibraryRequest(42);
