import { z } from 'zod';

const id = z.string();
const result = z.object({ type: z.literal('result'), id, answer: z.string() });
export const toRouter = z.discriminatedUnion('type', [
  z.object({ type: z.literal('answer'), id, evidence: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('cancel'), id }),
  result,
]);
export const fromRouter = z.discriminatedUnion('type', [
  z.object({ type: z.literal('generate'), id, system: z.string(), prompt: z.string() }),
  result,
]);
export type ToRouter = z.infer<typeof toRouter>;
export type FromRouter = z.infer<typeof fromRouter>;
