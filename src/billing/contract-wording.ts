import { unknownWordingField } from './wording-fields.ts';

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

/** The first `{name}` that is not a contract field, or undefined when every field is allowed. */
export function unknownContractField(text: string): string | undefined {
  return unknownWordingField(text, contractFields, 'contract_text_invalid')?.field;
}
