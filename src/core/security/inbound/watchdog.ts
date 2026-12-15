import { Script, createContext } from 'node:vm';

// A synchronous regexp cannot be interrupted by a Promise timeout. Only
// this fixed trampoline is compiled. Evidence is always data, never code.
const watchdog = new Script('run()');
const context = createContext();

export function runInspection(run: () => void, timeout: number): void {
  try {
    context.run = run;
    watchdog.runInContext(context, { timeout });
  } finally {
    delete context.run;
  }
}
