import type { Spec } from "./spec";

/** Embeds the spec as a `spec` constant around already-normalised arrow-function source. */
export function wrapSearchCode(normalizedCode: string, spec: Spec): string {
  const json = JSON.stringify(spec).replace(/</g, "\\u003c");
  return `async () => {\nconst spec = ${json};\nreturn await (${normalizedCode})();\n}`;
}
