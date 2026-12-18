/**
 * Runs `work`, then `done` whether it returned or threw: a `try/finally` for a component's handlers, which the React
 * Compiler cannot compile when it sits inside the component itself.
 */
export async function finallyDo<T>(work: () => T | Promise<T>, done: () => void): Promise<T> {
  try {
    return await work();
  } finally {
    done();
  }
}
