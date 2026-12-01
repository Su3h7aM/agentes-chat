/** The reasoning efforts a model may take, weakest first (ADR 0146): the one scale every comparison reads. */
export const EFFORT_SCALE = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof EFFORT_SCALE)[number];

/** The levels the apps offer and an admin picks by hand, weakest first: never `none` or `minimal`. */
export const ENDPOINT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly Exclude<
  ReasoningEffort,
  "none" | "minimal"
>[];
export type EndpointEffortLevel = (typeof ENDPOINT_EFFORT_LEVELS)[number];

const rank = (value: string) => (EFFORT_SCALE as readonly string[]).indexOf(value);

/**
 * A list of efforts from outside (an endpoint's model list, stored discovery): the scale's own, in lowercase, each
 * once, in the order listed. Undefined when none is left, since an empty list says nothing about the model.
 */
export function listedEffortTokens(values: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const known = new Set<ReasoningEffort>();
  for (const value of values) {
    const token = typeof value === "string" ? value.toLowerCase() : "";
    if (rank(token) >= 0) known.add(token as ReasoningEffort);
  }
  return known.size > 0 ? [...known] : undefined;
}

/**
 * The value nearest `wanted` among `supported`, the stronger one on a tie: never less thinking than was asked.
 * `none` is only itself: asking for no reasoning never turns it on (undefined when the model doesn't list `none`),
 * and asking for some never turns it off while the model lists a level that thinks.
 */
export function nearestEffort(wanted: string, supported: readonly string[]): string | undefined {
  if (wanted === "none") return supported.includes("none") ? "none" : undefined;
  const known = supported.filter((value) => rank(value) >= 0);
  const thinking = known.filter((value) => value !== "none");
  const wantedAt = rank(wanted);
  let best: string | undefined;
  for (const value of thinking.length > 0 ? thinking : known) {
    if (best === undefined) {
      best = value;
      continue;
    }
    if (wantedAt < 0) break;
    const distance = Math.abs(rank(value) - wantedAt);
    const bestDistance = Math.abs(rank(best) - wantedAt);
    if (distance < bestDistance || (distance === bestDistance && rank(value) > rank(best))) best = value;
  }
  return best;
}
