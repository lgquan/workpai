import { z } from 'zod';
import { connectorUrl } from './transport.mjs';

const label = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const ruleList = z.array(z.string().trim().min(1).max(128)).max(500);
const toolFilter = z.strictObject({ include: ruleList.optional(), exclude: ruleList.optional() }).optional();
const common = {
  name: label, description: z.string().trim().max(300).default(''),
  toolFilter, supportsParallelToolCalls: z.boolean().optional(),
};
const rows = (key, value, limit) => z.array(z.strictObject({ name: key, value: value.optional() })).max(limit).default([]);
const headers = rows(z.string().trim().regex(/^[\w!#$%&'*+.^`|~-]{1,100}$/u),
  z.string().max(4000).regex(/^[^\r\n\0]*$/u), 20);
const env = rows(z.string().trim().regex(/^[^=\u0000-\u0020]{1,128}$/u).refine(name => name.toUpperCase() !== 'NODE_OPTIONS'),
  z.string().max(16000).regex(/^[^\0]*$/u), 100);
const url = z.string().trim().max(2000).transform((input, ctx) => {
  try { return connectorUrl(input); }
  catch (error) { ctx.issues.push({ code: 'custom', message: error.message, input }); return z.NEVER; }
});
const schema = z.discriminatedUnion('transportType', [
  z.strictObject({ ...common, transportType: z.literal('stdio'),
    command: z.string().trim().min(1).max(2000).regex(/^[^\r\n\0]*$/u),
    args: z.array(z.string().max(16000).regex(/^[^\0]*$/u)).max(200).default([]), env }),
  z.strictObject({ ...common, transportType: z.enum(['http', 'sse']), url, headers, auth: z.enum(['none', 'oauth']).default('none') }),
]);
const connectorSchema = schema.refine(config => {
    const names = config.headers ? config.headers.map(row => row.name.toLowerCase()) : config.env.map(row => row.name);
    return new Set(names).size === names.length && (!config.headers || !names.some(name =>
      /^(?:host|connection|content-length|content-type|accept|cookie|proxy-.*|mcp-.*|sec-.*)$/u.test(name)
      || (name === 'authorization' && config.auth === 'oauth')));
  }, '键名重复或由 MCP 客户端管理。');

const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const scalar = value => ['string', 'number', 'boolean'].includes(typeof value);
const list = values => Array.isArray(values) ? values.filter(scalar).map(String).map(value => value.trim()).filter(Boolean) : [];
const rules = value => Array.isArray(value) && value.every(scalar) ? list(value) : value;
const keyValues = (value, editing) => isRecord(value) ? Object.entries(value).filter(([name]) => name.trim())
  .map(([name, value]) => ({ name, value: editing && value === null ? undefined : scalar(value) ? String(value) : value })) : [];

export function importConnectors(raw, editing = false) {
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error('JSON 格式无效。'); }
  if (!isRecord(parsed)) throw new Error('请输入以服务名称为键的 JSON 对象。');
  const map = isRecord(parsed.mcpServers) ? parsed.mcpServers : isRecord(parsed.servers) ? parsed.servers : parsed;
  if (map === parsed && ['command', 'url', 'serverUrl'].some(key => typeof parsed[key] === 'string')) {
    throw new Error('请输入以服务名称为键的 JSON 对象。');
  }
  const entries = Object.entries(map);
  if (!entries.length || entries.length > 50) throw new Error('每次可导入 1 到 50 个服务。');
  return entries.map(([name, input]) => {
    if (!isRecord(input)) return { name, error: '服务配置必须是对象。' };
    const command = typeof input.command === 'string' && input.command.trim();
    const url = typeof input.url === 'string' ? input.url : input.serverUrl;
    const type = String(input.type ?? input.transport ?? input.transportType ?? '').trim().toLowerCase();
    const transportType = type === 'sse' || (!type && /\/sse\/?(?:[?#]|$)/iu.test(url ?? '')) ? 'sse' : 'http';
    if (!command && type && !/^(?:sse|http|streamable[-_]?http)$/u.test(type)) {
      return { name, error: '请选择 stdio、SSE 或 HTTP。' };
    }
    if ((!command && input.headers !== undefined && !isRecord(input.headers))
      || (command && input.env !== undefined && !isRecord(input.env))) return { name, error: '请求头和环境变量须使用键值对象。' };
    if (input.toolFilter !== undefined && !isRecord(input.toolFilter)) return { name, error: 'toolFilter 必须是对象。' };
    const result = connectorSchema.safeParse({ name, description: input.description,
      toolFilter: { include: rules(input.toolFilter?.include ?? input.includeTools), exclude: rules(input.toolFilter?.exclude ?? input.excludeTools) },
      supportsParallelToolCalls: input.supportsParallelToolCalls ?? input.supports_parallel_tool_calls,
      ...(command ? { transportType: 'stdio', command, args: list(input.args), env: keyValues(input.env, editing) }
        : { transportType, url, headers: keyValues(input.headers, editing), auth: input.auth }) });
    if (result.success) return { name, config: result.data };
    const fields = [...new Set(result.error.issues.map(issue => issue.path.join('.')).filter(Boolean))];
    return { name, error: fields.length ? '请检查字段 ' + fields.join('、') + '。' : '请检查连接配置与键值对。' };
  });
}

export function toolAllowed(filter, name) {
  const matches = rules => rules?.some(rule => {
    const parts = rule.split('*');
    if (parts.length === 1) return rule === name;
    const first = parts.shift();
    const last = parts.pop();
    if (!name.startsWith(first) || !name.endsWith(last)) return false;
    let offset = first.length;
    const end = name.length - last.length;
    for (const part of parts) {
      const found = name.indexOf(part, offset);
      if (found === -1) return false;
      offset = found + part.length;
    }
    return offset <= end;
  });
  return (!filter?.include?.length || matches(filter.include)) && !matches(filter?.exclude);
}
