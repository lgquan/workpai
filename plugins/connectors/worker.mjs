import { createHash } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export function connectorWorker(entries, invoke, acceptsImages) {
  const tools = new Map();
  const servers = Object.fromEntries(entries.map(entry => {
    const name = 'workpai_connector_' + entry.id.replaceAll('-', '').slice(0, 16);
    const instance = new Server({ name, version: '1' }, { capabilities: { tools: {} } });
    const names = new Map(entry.tools.map(tool => {
      const suffix = createHash('sha256').update(tool.name).digest('hex').slice(0, 12);
      const id = tool.name.replace(/[^a-zA-Z0-9_]/gu, '_').slice(0, 11) + '_' + suffix;
      tools.set(`mcp__${name}__${id}`, { entry, tool });
      return [id, tool];
    }));
    instance.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [...names].map(([name, tool]) => ({ name, description: `${entry.name} · ${tool.name}\n${tool.description}`,
        inputSchema: tool.schema, _meta: { 'anthropic/alwaysLoad': true } })),
    }));
    instance.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      const tool = names.get(params.name);
      try {
        if (!tool) throw new Error('找不到连接器工具。');
        const result = await invoke(entry, tool.name, params.arguments ?? {}, signal);
        const content = (result.content ?? []).flatMap(item => {
          if (item.type === 'text') return [{ type: 'text', text: item.text.slice(0, 80_000) }];
          if (acceptsImages && item.type === 'image' && /^image\/(png|jpeg|webp|gif)$/u.test(item.mimeType) && item.data.length < 5_000_000) {
            return [{ type: 'image', data: item.data, mimeType: item.mimeType }];
          }
          return [];
        }).slice(0, 8);
        if (!content.length) content.push({ type: 'text', text: result.structuredContent
          ? JSON.stringify(result.structuredContent).slice(0, 80_000) : '服务未返回可显示的内容。' });
        return { content, isError: result.isError === true };
      } catch (error) {
        return { content: [{ type: 'text', text: error.message }], isError: true };
      }
    });
    // The SDK accepts the SDK's low-level server here, with its own tool-list schema.
    return [name, { type: 'sdk', name, instance }];
  }));
  return { tools, servers };
}
