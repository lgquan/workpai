/**
 * define-tool.js — 工具定义入口：优先用宿主的 `defineTool`，取不到时用本地兜底。
 */

import type { ToolRun } from './host-types.js';

export interface ToolOptions<Args = Record<string, unknown>, Value = unknown> {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  output: { schema?: Record<string, unknown>; render(args: Args, value: Value): unknown; presentationMeta?: (...args: unknown[]) => unknown };
  execute(args: Args, run: ToolRun): Value | Promise<Value>;
  timeoutMs?: number;
  deferLoading?: boolean;
  projectContent?: (...args: unknown[]) => unknown;
  finalizeContent?: (...args: unknown[]) => unknown;
  presentCall?: (...args: unknown[]) => unknown;
  presentResult?: (...args: unknown[]) => unknown;
  isConcurrencySafe?: () => boolean;
}
export interface JsonSchema extends Record<string, unknown> { properties?: Record<string, JsonSchema>; required?: string[] }
export type ToolDefinition<Args = Record<string, unknown>, Value = unknown> = Omit<ToolOptions<Args, Value>, 'parameters' | 'output'> & {
  parameters: JsonSchema;
  output: Omit<ToolOptions<Args, Value>['output'], 'schema'> & { schema: JsonSchema };
};

export async function loadDefineTool(): Promise<typeof defineToolCompat> {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (mod?.defineTool) return mod.defineTool as unknown as typeof defineToolCompat;
  } catch { /* 宿主没有这个模块，走兜底 */ }
  try {
    const { pathToFileURL } = await import('node:url');
    const path = process.env.DSH_TOOLS_PATH;
    if (path) {
      const mod = await import(pathToFileURL(path).href);
      if (mod?.defineTool) return mod.defineTool;
    }
  } catch { /* 继续兜底 */ }
  return defineToolCompat;
}

function compilePropertyMap(map: unknown, path: string): { properties: Record<string, JsonSchema>; required?: string[] } {
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new Error(`${path} 必须是对象`);
  }
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, spec] of Object.entries(map as Record<string, unknown>)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`${path}.${key} 必须是值 schema 对象`);
    }
    const { required: mark, ...rest } = spec as Record<string, unknown>;
    if (mark !== undefined && mark !== true) {
      throw new Error(`${path}.${key}.required 写了就只能是 true`);
    }
    if (mark === true) required.push(key);
    properties[key] = compileValue(rest, `${path}.${key}`);
  }
  return required.length > 0 ? { properties, required } : { properties };
}

function compileValue(spec: unknown, path: string): JsonSchema {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`${path} 必须是值 schema 对象`);
  }
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(spec as Record<string, unknown>)) {
    if (key === 'required') continue;
    if (key === 'properties') {
      const compiled = compilePropertyMap(value, `${path}.properties`);
      out.properties = compiled.properties;
      if (compiled.required) out.required = compiled.required;
      continue;
    }
    if (key === 'items') {
      out.items = compileValue(value, `${path}.items`);
      continue;
    }
    if (key === 'type' && value === 'json') continue;
    out[key] = value;
  }
  return out;
}

export function parametersToJsonSchema(spec: unknown): JsonSchema {
  const { properties, required } = compilePropertyMap(spec, 'parameters');
  return { type: 'object', properties, ...(required ? { required } : {}) };
}

export function outputSchemaToJsonSchema(spec: unknown): JsonSchema {
  return compileValue(spec, 'schema');
}

/** 兜底实现：签名与宿主一致，只省略运行时参数校验。 */
export function defineToolCompat<Args, Value>(options: ToolOptions<Args, Value>): ToolDefinition<Args, Value> {
  if (!options || typeof options !== 'object') throw new Error('defineTool: options 必须是对象');
  const { name, description, parameters, output, execute } = options;
  if (typeof name !== 'string' || !name) throw new Error('defineTool: name 必须是非空字符串');
  if (!output || typeof output !== 'object') throw new Error(`defineTool(${name}): 缺 output`);
  if (typeof output.render !== 'function') throw new Error(`defineTool(${name}): output.render 必须是函数`);
  if (typeof execute !== 'function') throw new Error(`defineTool(${name}): execute 必须是函数`);
  if (options.timeoutMs !== undefined
    && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error(`defineTool(${name}): timeoutMs 必须是正数`);
  }

  const tool: ToolDefinition<Args, Value> = {
    name,
    description,
    parameters: parametersToJsonSchema(parameters ?? {}),
    output: {
      schema: outputSchemaToJsonSchema(output.schema ?? {}),
      render: output.render,
      ...(typeof output.presentationMeta === 'function' ? { presentationMeta: output.presentationMeta } : {}),
    },
    ...(options.deferLoading === true ? { deferLoading: true } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    async execute(args, run) {
      return execute(args, run);
    },
  };
  if (typeof options.projectContent === 'function') tool.projectContent = options.projectContent;
  if (typeof options.finalizeContent === 'function') tool.finalizeContent = options.finalizeContent;
  if (typeof options.presentCall === 'function') tool.presentCall = options.presentCall;
  if (typeof options.presentResult === 'function') tool.presentResult = options.presentResult;
  if (typeof options.isConcurrencySafe === 'function') tool.isConcurrencySafe = options.isConcurrencySafe;
  return tool;
}
