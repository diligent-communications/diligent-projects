/** Contract wording kept in Billing settings. The repository ships none. Nothing prints it yet. */
export type ContractWording = {
  text: string;
  signerName: string;
  signerTitle: string;
};

export const defaultContract: ContractWording = { text: '', signerName: '', signerTitle: '' };
export const contractTextLimit = 20_000;
export const contractSignerLimit = 200;
export const contractFields = ['business', 'customer', 'jobSite', 'contractAmount', 'contingency', 'estimateRevision', 'acceptedDate'] as const;

const placeholder = /\{([^{}\r\n]*)\}/g;

/** The first `{name}` that is not a contract field, or undefined when every field is allowed. */
export function unknownContractField(text: string): string | undefined {
  for (const [, field] of text.matchAll(placeholder)) {
    if (!contractFields.some((known) => known === field)) return field;
  }
}
