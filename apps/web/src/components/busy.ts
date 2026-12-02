/**
 * Runs `work` with a busy flag up around it: the flag always comes down (`finally`), and a failure goes to `onError`
 * instead of being thrown. A component can't hold this itself: React Compiler skips any component with a `finally`.
 */
export async function whileBusy(
  setBusy: (busy: boolean) => void,
  work: () => Promise<unknown>,
  onError: (error: unknown) => void,
): Promise<void> {
  setBusy(true);
  try {
    await work();
  } catch (error) {
    onError(error);
  } finally {
    setBusy(false);
  }
}
