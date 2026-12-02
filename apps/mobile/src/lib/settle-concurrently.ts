/** Run independent jobs with bounded concurrency and return their results in input order. */
export async function settleConcurrently<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const jobs = items.entries();
  const results: PromiseSettledResult<R>[] = [];
  const worker = async () => {
    for (const [index, item] of jobs) {
      try {
        results[index] = { status: "fulfilled", value: await run(item) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}
