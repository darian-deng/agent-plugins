/**
 * omp's OpenAI strict mode (`strict: true` on registerTool) rewrites the wire JSON
 * schema so that every property is required and every formerly optional one is
 * `anyOf: [T, { type: "null" }]`, at every nesting level. Models answer with `null`
 * for unused fields, and omp passes tool args through to `execute` unvalidated, so
 * intake here — not the zod schema — decides what a null means:
 *
 *   - null on an OPTIONAL field means "unused": drop the key so downstream zod
 *     schemas see it as absent (`.optional()` / `.default()` semantics apply again).
 *   - null on a REQUIRED-nullable field is a real value and must survive.
 *     Today the only one in the feat_flow_request schema is
 *     `checkpoint.activeSliceId` (null = "no active slice"); if the schema grows
 *     another required-nullable field, add its key to NULL_IS_A_VALUE.
 */
const NULL_IS_A_VALUE: Record<string, true> = {
	activeSliceId: true,
};

export function stripStrictNulls(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripStrictNulls);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.flatMap((entry): [string, unknown][] =>
					entry[1] === null && !NULL_IS_A_VALUE[entry[0]] ? [] : [[entry[0], stripStrictNulls(entry[1])]]),
		);
	}
	return value;
}
