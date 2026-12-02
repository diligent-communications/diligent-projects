/** `{name}` in wording. The name may be empty. A newline or a nested brace is not a token. */
export const wordingField = /\{([^{}\r\n]*)\}/g;
export const sampleWordingNotice = 'SAMPLE WORDING. NOT FOR USE.';

export type WordingFieldRefusal = { code: string; field: string };

/** The first `{name}` that is not allowed, named with the refusal code for that wording. */
export function unknownWordingField(text: string, allowed: readonly string[], code: string): WordingFieldRefusal | undefined {
  for (const match of text.matchAll(wordingField)) {
    const field = match[1];
    if (field !== undefined && !allowed.some((known) => known === field)) return { code, field };
  }
}
