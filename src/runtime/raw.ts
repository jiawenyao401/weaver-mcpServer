import { resolveRawRoute } from '../catalog/raw.js';
import type { ExecutionContext } from './execute.js';

export type RawExecutor = (operation: string, input: Record<string, unknown>, context: ExecutionContext) => Promise<unknown>;

/** A finite dispatcher into the same executor. It never constructs an HTTP request or accepts auth overrides. */
export async function runRawRequest(input: Record<string, unknown>, context: ExecutionContext, execute: RawExecutor): Promise<unknown> {
  const route = resolveRawRoute(input);
  return execute(route.operation, structuredClone(input.input) as Record<string, unknown>, context);
}
