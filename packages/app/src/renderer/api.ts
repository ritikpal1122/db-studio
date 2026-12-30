import type { Answer, Api, Failure } from '../shared/api.js';

declare global {
  interface Window { dbStudio: { call(method: string, ...args: unknown[]): Promise<Answer>; onCommand(f: (name: string) => void): void } }
}

export class ApiError extends Error {
  constructor(readonly failure: Failure) { super(failure.message); }
}

type Remote = { [K in keyof Api]: (...args: Parameters<Api[K]>) => Promise<Awaited<ReturnType<Api[K]>>> };
export const api = new Proxy({} as Remote, {
  get: (_t, method: string) => async (...args: unknown[]) => {
    const r = await window.dbStudio.call(method, ...args);
    if (r.ok) return r.value;
    throw new ApiError(r.error);
  },
});
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
