/**
 * Shared Business Settings and Logo catalog operations decoupled from `node:fs` via `BillingSettingsStorePort`.
 * Used by both local Node (`server/billing-operations.ts`) and Cloudflare Workers (`cloudflare/hosted-operations.ts`)
 * so field validation, revision checks, idempotent replay, moved-field refusals, and logo lifecycle rules stay identical.
 */
import {
  BillingError,
  billingMessage,
  defaultNextNumber,
  defaultPrefix,
  invoiceNumberText,
  limits,
  prefixPattern,
  type BillingSettings,
  type Business,
  type BusinessSigner,
} from '../src/billing/model.ts';
import { sampleWordingNotice, type PaperEntry } from '../src/documents/wording.ts';
import {
  OperationFailure,
  invalid,
  isCalendarDate,
  requestHash,
  requestIdField,
  type FieldSchema,
  type OperationContext,
  type OperationDefinition,
} from './catalog.ts';
import { createBillingGetSettingsOperation } from './hosted-reads.ts';
import type { JobStore } from './job-store-types.ts';
import type { BillingSettingsStorePort, StoredBillingSettings, WordingDatabaseView } from './runtime-ports.ts';

export type LegacyBillingSettings = Omit<StoredBillingSettings, 'business' | 'logo'> & {
  business: Partial<Business>;
  logo?: StoredBillingSettings['logo'];
  waivers?: Partial<BillingSettings['waivers']>;
  contract?: Partial<BillingSettings['contract']>;
};

const emptyBusiness: Business = { name: '', address: '', phone: '', email: '', website: '', signerName: '', signerTitle: '' };

export function defaultSettings(): StoredBillingSettings {
  return { revision: 1, prefix: defaultPrefix, nextNumber: defaultNextNumber, business: { ...emptyBusiness }, logo: null };
}

function legacySignerValue(
  waivers: Partial<BusinessSigner> | undefined,
  contract: Partial<BusinessSigner> | undefined,
  key: keyof BusinessSigner,
): string {
  const waiverValue = waivers?.[key];
  return waiverValue?.trim() ? waiverValue : contract?.[key] ?? '';
}

/** Select stored settings fields explicitly so old aliases never carry their wording into a new journal entry. */
export function storedSettings({ revision, prefix, nextNumber, business, logo, waivers, contract }: LegacyBillingSettings): StoredBillingSettings {
  return {
    revision,
    prefix,
    nextNumber,
    logo: logo ?? null,
    business: {
      ...emptyBusiness,
      ...business,
      signerName: business.signerName ?? legacySignerValue(waivers, contract, 'signerName'),
      signerTitle: business.signerTitle ?? legacySignerValue(waivers, contract, 'signerTitle'),
    },
  };
}

/** Wording comes from the workspace's document store. Keep the three old Billing read fields for existing readers. */
export function settingsWithWording(settings: StoredBillingSettings, wording: WordingDatabaseView): BillingSettings {
  const progress = wording.papers['waiver.conditional_progress'];
  const final = wording.papers['waiver.conditional_final'];
  const terms = wording.papers['contract.terms'];
  const preview = (entry?: PaperEntry) => (entry ? { title: entry.slots.title, sample: entry.sample } : undefined);
  const { signerName, signerTitle } = settings.business;
  return {
    ...settings,
    waivers: {
      signerName,
      signerTitle,
      progressText: progress?.slots.body ?? '',
      finalText: final?.slots.body ?? '',
      progress: preview(progress),
      final: preview(final),
      enabled: wording.waiverOnEveryDraw,
    },
    contract: {
      signerName,
      signerTitle,
      text: terms?.sample ? `${sampleWordingNotice}\n\n${terms.slots.body}` : terms?.slots.body ?? '',
    },
  };
}

export function settingsView(settings: BillingSettings) {
  return { ...settings, nextNumberText: invoiceNumberText(settings.prefix, settings.nextNumber) };
}

export const billingSettingsRefusals: Record<string, number> = {
  logo_not_set: 404,
  logo_digest_mismatch: 503,
  logo_unavailable: 503,
  billing_save_busy: 423,
  logo_save_busy: 423,
};

const logoSaveBusyMessage = 'The logo could not be saved because its file is in use by another program. Nothing was saved. Try again.';
const billingSaveBusyMessage = 'The change could not be saved because the Billing file is in use by another program. Nothing was saved. Try again.';

const businessFields = [
  'name', 'address', 'phone', 'email', 'website', 'signerName', 'signerTitle',
  'contractorRegistrationNumber', 'contractorRegistrationExpirationDate', 'contractorBondOrDepositCents',
] as const;

const settingsRevisionField: FieldSchema = {
  type: 'integer',
  minimum: 1,
  description: 'Saved revision of the Billing settings (from billing.get_settings) this change is based on. A write against an older revision is refused with stale_base_revision and changes nothing.',
};

function strictObject(value: unknown, field: string, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field, 'must be an object');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!allowed.includes(key)) invalid(`${field}.${key}`, 'is not a field of this object');
  return record;
}

function optionalText(record: Record<string, unknown>, field: string, key: string, maxLength: number): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${field}.${key}`, 'must be a string');
  if (value.length > maxLength) invalid(`${field}.${key}`, `must be at most ${maxLength} characters`);
  return value;
}

function checkBaseSettings(current: number, base: unknown) {
  if (base !== current) {
    throw new OperationFailure(
      'stale_base_revision',
      `This Billing settings is at saved revision ${current}, not ${String(base)}. Nothing was saved. Read it again and apply the change to the current revision.`,
      { baseRevision: base, serverRevision: current },
    );
  }
}

function billingRefusal(error: unknown): never {
  if (error instanceof BillingError) {
    throw new OperationFailure(
      error.code,
      billingMessage(error.code),
      Object.keys(error.details).length > 0 ? error.details : undefined,
    );
  }
  throw error;
}

function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    return billingRefusal(error);
  }
}

export function readBusinessPatch(value: unknown, current: Business): Business {
  const record = strictObject(value, 'business', businessFields);
  const business: Business = {
    ...current,
    name: optionalText(record, 'business', 'name', limits.businessName) ?? current.name,
    address: optionalText(record, 'business', 'address', limits.businessAddress) ?? current.address,
    phone: optionalText(record, 'business', 'phone', limits.phone) ?? current.phone,
    email: optionalText(record, 'business', 'email', limits.email) ?? current.email,
    website: optionalText(record, 'business', 'website', limits.businessWebsite) ?? current.website,
    signerName: optionalText(record, 'business', 'signerName', limits.businessSigner) ?? current.signerName,
    signerTitle: optionalText(record, 'business', 'signerTitle', limits.businessSigner) ?? current.signerTitle,
  };
  if (record.contractorRegistrationNumber === null) {
    business.contractorRegistrationNumber = null;
  } else {
    const number = optionalText(record, 'business', 'contractorRegistrationNumber', limits.contractorRegistrationNumber);
    if (number !== undefined) {
      if (!number.trim() || /[\u0000-\u001f\u007f]/.test(number)) {
        invalid('business.contractorRegistrationNumber', 'enter a registration number on one line, or use null to clear it');
      }
      business.contractorRegistrationNumber = number.trim();
    }
  }
  const expirationDate = record.contractorRegistrationExpirationDate;
  if (expirationDate !== undefined) {
    if (expirationDate !== null && (typeof expirationDate !== 'string' || !isCalendarDate(expirationDate))) {
      invalid('business.contractorRegistrationExpirationDate', 'enter a real date as YYYY-MM-DD, or use null to clear it');
    }
    business.contractorRegistrationExpirationDate = expirationDate;
  }
  const bondOrDepositCents = record.contractorBondOrDepositCents;
  if (bondOrDepositCents !== undefined) {
    if (bondOrDepositCents !== null && (typeof bondOrDepositCents !== 'number' || !Number.isSafeInteger(bondOrDepositCents) || bondOrDepositCents < 0)) {
      invalid('business.contractorBondOrDepositCents', 'enter a nonnegative whole amount in cents, or use null to clear it');
    }
    business.contractorBondOrDepositCents = bondOrDepositCents;
  }
  const signer = business.signerName.trim().toLowerCase();
  if ((Object.hasOwn(record, 'name') || Object.hasOwn(record, 'signerName')) && signer && signer === business.name.trim().toLowerCase()) {
    throw new BillingError('signer_must_be_person', { field: 'business.signerName' });
  }
  return business;
}

function rejectMovedFields(value: unknown, group: 'waivers' | 'contract', wording: string[]) {
  if (value === undefined) return;
  const record = strictObject(value, group, [...wording, 'signerName', 'signerTitle']);
  for (const key of wording) {
    if (Object.hasOwn(record, key)) {
      const field = `${group}.${key}`;
      throw new OperationFailure('wording_moved', `Use documents.load_wording to load ${field}.`, { field });
    }
  }
  for (const key of ['signerName', 'signerTitle']) {
    if (Object.hasOwn(record, key)) {
      throw new OperationFailure('signer_moved', 'Use business.signerName and business.signerTitle for the business signer.', { field: `${group}.${key}` });
    }
  }
}

export type BillingSettingsWorkflowPorts = {
  settingsFor: (store: JobStore) => BillingSettingsStorePort;
};

/**
 * Build the 5 shared Business Settings and Logo operations (`billing.get_settings`, `billing.update_settings`,
 * `billing.set_logo`, `billing.remove_logo`, `billing.read_logo`) over a concrete `BillingSettingsStorePort`.
 */
export function createBillingSettingsOperations(ports: BillingSettingsWorkflowPorts): readonly OperationDefinition[] {
  function runSettingsWrite(
    context: OperationContext,
    name: string,
    input: Record<string, unknown>,
    change: (current: StoredBillingSettings, port: BillingSettingsStorePort) => { settings: StoredBillingSettings; revision: number; data: unknown },
  ) {
    const port = ports.settingsFor(context.store);
    const request = {
      requestId: input.requestId as string,
      contentHash: requestHash(name, input, context.actor),
      meta: { actor: context.actor, operation: name, at: context.now() },
    };
    let applied;
    try {
      applied = port.writeSettings(request, (current) => guarded(() => change(current, port)));
    } catch (error) {
      if ((error as { billingSaveHeld?: unknown } | null)?.billingSaveHeld === true) {
        throw Object.assign(new OperationFailure('billing_save_busy', billingSaveBusyMessage), { cause: error });
      }
      throw error;
    }
    if (applied.status === 'rejected') {
      throw new OperationFailure('request_id_reused', 'This requestId was already used for a different request. Nothing was saved.', { requestId: input.requestId });
    }
    const entry = applied.entry;
    return {
      status: 'accepted',
      replayed: applied.replayed,
      requestId: applied.requestId,
      subject: applied.subject,
      revision: applied.revision,
      history: entry ? { revision: entry.revision, requestId: entry.requestId, actor: entry.actor, operation: entry.operation, at: entry.at } : null,
      data: name === 'billing.update_settings'
        ? settingsView(settingsWithWording(storedSettings(applied.data as LegacyBillingSettings), port.readWording(request.meta.at)))
        : applied.data,
    };
  }

  const getSettings = createBillingGetSettingsOperation({
    readSettings: (store, at) => ports.settingsFor(store).readSettings(at),
  });

  const updateSettings: OperationDefinition = {
    name: 'billing.update_settings',
    tool: 'billing_update_settings',
    title: 'Change Billing settings',
    description:
      'Change the invoice number prefix and next number, the business profile and signer, or the Washington Notice to Customer details. Use documents.load_wording for document text. Issued invoices keep what they printed.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'Billing settings',
    app: 'Settings: Save settings',
    appRoutes: [],
    input: {
      properties: {
        baseRevision: settingsRevisionField,
        requestId: requestIdField,
        prefix: { type: 'string', maxLength: 12, description: 'Invoice number prefix, such as INV-. Letters, digits and "-", up to 12 characters; may be empty.' },
        nextNumber: { type: 'integer', minimum: 1, description: 'The sequence the next issued invoice takes. It can only be raised, never lowered.' },
        business: {
          type: 'object',
          description: 'Business profile fields: name, address, phone, email, website, signerName, signerTitle. Washington notice fields: contractorRegistrationNumber (text), contractorRegistrationExpirationDate (YYYY-MM-DD), contractorBondOrDepositCents (nonnegative whole cents). Omitted fields keep their value. Send null to clear a notice field.',
        },
        waivers: { type: 'object', description: 'Legacy settings. Use business.signerName and business.signerTitle, or documents.load_wording for text.' },
        contract: { type: 'object', description: 'Legacy settings. Use business.signerName and business.signerTitle, or documents.load_wording for text.' },
      },
      required: ['baseRevision', 'requestId'],
    },
    run: (context, input) =>
      runSettingsWrite(context, 'billing.update_settings', input, (settings) => {
        checkBaseSettings(settings.revision, input.baseRevision);
        if (input.prefix !== undefined && !prefixPattern.test(input.prefix as string)) throw new BillingError('prefix_invalid', { prefix: input.prefix });
        if (input.nextNumber !== undefined && (input.nextNumber as number) < settings.nextNumber) {
          throw new BillingError('next_number_too_low', { nextNumber: input.nextNumber, currentNextNumber: settings.nextNumber });
        }
        rejectMovedFields(input.waivers, 'waivers', ['progressText', 'finalText']);
        rejectMovedFields(input.contract, 'contract', ['text']);
        const next: StoredBillingSettings = {
          ...settings,
          revision: settings.revision + 1,
          prefix: (input.prefix as string | undefined) ?? settings.prefix,
          nextNumber: (input.nextNumber as number | undefined) ?? settings.nextNumber,
          business: input.business === undefined ? settings.business : readBusinessPatch(input.business, settings.business),
        };
        return { settings: next, revision: next.revision, data: next };
      }),
  };

  const logoWriteFields = { baseRevision: settingsRevisionField, requestId: requestIdField };

  const setLogo: OperationDefinition = {
    name: 'billing.set_logo',
    tool: 'billing_set_logo',
    title: 'Set the business logo',
    description: 'Upload or replace the business logo (PNG or JPEG, 1 byte to 1 MB).',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'Billing settings',
    app: 'Settings → Business: Add… or Replace…',
    appRoutes: [],
    input: {
      properties: {
        ...logoWriteFields,
        documentBase64: { type: 'string', description: 'The PNG or JPEG bytes, encoded as base64.' },
        document: { type: 'object', description: 'Logo metadata: { fileName, mediaType }.' },
      },
      required: ['baseRevision', 'requestId', 'documentBase64', 'document'],
    },
    run: (context, input) =>
      runSettingsWrite(context, 'billing.set_logo', input, (settings, port) => {
        checkBaseSettings(settings.revision, input.baseRevision);
        let logo;
        try {
          logo = port.storeLogo(input.documentBase64 as string, input.document as Record<string, unknown>);
        } catch (error) {
          if ((error as { logoSaveHeld?: unknown } | null)?.logoSaveHeld === true) {
            throw Object.assign(new OperationFailure('logo_save_busy', logoSaveBusyMessage), { cause: error });
          }
          throw error;
        }
        const next: StoredBillingSettings = { ...settings, logo, revision: settings.revision + 1 };
        return { settings: next, revision: next.revision, data: { logo: next.logo } };
      }),
  };

  const removeLogo: OperationDefinition = {
    name: 'billing.remove_logo',
    tool: 'billing_remove_logo',
    title: 'Remove the business logo',
    description: 'Clear the current business logo and retain its stored bytes.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: true,
    subject: 'Billing settings',
    app: 'Settings → Business: Remove…',
    appRoutes: [],
    input: { properties: logoWriteFields, required: ['baseRevision', 'requestId'] },
    run: (context, input) =>
      runSettingsWrite(context, 'billing.remove_logo', input, (settings) => {
        checkBaseSettings(settings.revision, input.baseRevision);
        const next: StoredBillingSettings = { ...settings, logo: null, revision: settings.revision + 1 };
        return { settings: next, revision: next.revision, data: { logo: null } };
      }),
  };

  const readLogo: OperationDefinition = {
    name: 'billing.read_logo',
    tool: 'billing_read_logo',
    title: 'Read the current business logo',
    description: 'Read the logo facts and fingerprint-verified bytes as base64.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'Billing settings',
    app: 'Settings → Business: Logo thumbnail',
    appRoutes: [],
    input: { properties: {}, required: [] },
    run: (context) =>
      guarded(() => {
        const port = ports.settingsFor(context.store);
        const settings = port.readStoredSettings();
        if (!settings.logo) throw new OperationFailure('logo_not_set', 'No business logo is set.');
        return port.readLogo(settings.logo);
      }),
  };

  return [getSettings, updateSettings, setLogo, removeLogo, readLogo];
}
