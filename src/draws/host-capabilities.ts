/**
 * Shared client-side host capability discovery for Draws actions that remain local-only in the first
 * hosted slice (currently `draws.record_customer_draw` and `draws.reverse_customer_draw`).
 *
 * Uses the existing `GET /api/operations` catalog endpoint (authenticated on hosted, open on local
 * loopback) plus the existing hosted session mode so hosted screens avoid offering or enqueueing
 * unhosted customer Draw commands without adding new routes, authorization, or allowlist entries.
 */
import type { DrawCommand } from './commands.ts';
import {
  classifyHostedResponse,
  classifyHostedResponseWithBody,
  isHostedSessionSeen,
  readOptionalJsonBody,
  reportHostedSessionExpired,
  type HostedSessionMode,
} from '../ui/hosted-session.ts';

const capabilityCacheKey = 'projects.draws.customerDrawCapabilities.v1';
const capabilityTimeoutMs = 8_000;

export type CustomerDrawCapabilities = {
  canRecord: boolean;
  canReverse: boolean;
};

export const allCustomerDrawCapabilities: CustomerDrawCapabilities = {
  canRecord: true,
  canReverse: true,
};

export const unhostedCustomerDrawCapabilities: CustomerDrawCapabilities = {
  canRecord: false,
  canReverse: false,
};

export const customerDrawRecordUnavailableMessage =
  'Recording customer draws is not available in the hosted workspace yet.';
export const customerDrawReverseUnavailableMessage =
  'Reversing customer draws is not available in the hosted workspace yet.';
export const customerDrawBothUnavailableMessage =
  'Recording and reversing customer draws are not available in the hosted workspace yet.';

type StorageReadWrite = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): StorageReadWrite | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function parseOperationCatalog(body: unknown): ReadonlySet<string> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const operations = (body as { operations?: unknown }).operations;
  if (!Array.isArray(operations)) return null;
  const names = new Set<string>();
  for (const entry of operations) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const name = (entry as { name?: unknown }).name;
    if (typeof name !== 'string' || !name) return null;
    names.add(name);
  }
  return names;
}

export function customerDrawCapabilitiesFromOperations(operations: ReadonlySet<string>): CustomerDrawCapabilities {
  return {
    canRecord: operations.has('draws.record_customer_draw'),
    canReverse: operations.has('draws.reverse_customer_draw'),
  };
}

function readCachedCapabilities(storage: StorageReadWrite | null): CustomerDrawCapabilities | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(capabilityCacheKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CustomerDrawCapabilities>;
    if (typeof parsed.canRecord !== 'boolean' || typeof parsed.canReverse !== 'boolean') return null;
    return { canRecord: parsed.canRecord, canReverse: parsed.canReverse };
  } catch {
    return null;
  }
}

function writeCachedCapabilities(storage: StorageReadWrite | null, capabilities: CustomerDrawCapabilities): void {
  if (!storage) return;
  try {
    storage.setItem(capabilityCacheKey, JSON.stringify(capabilities));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function initialCustomerDrawCapabilities(
  sessionMode: HostedSessionMode,
  storage: StorageReadWrite | null = defaultStorage(),
): CustomerDrawCapabilities {
  if (sessionMode === 'cloudflare_access' || sessionMode === 'offline' || isHostedSessionSeen(storage)) {
    return readCachedCapabilities(storage) ?? unhostedCustomerDrawCapabilities;
  }
  return allCustomerDrawCapabilities;
}

export async function readCustomerDrawCapabilities(
  fetcher: typeof fetch = (...args) => fetch(...args),
  storage: StorageReadWrite | null = defaultStorage(),
): Promise<CustomerDrawCapabilities | null> {
  try {
    const response = await fetcher('/api/operations', {
      method: 'GET',
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(capabilityTimeoutMs),
    });
    const preBody = classifyHostedResponse(response);
    if (preBody) {
      if (preBody.kind === 'auth_required') {
        const body = await readOptionalJsonBody(response);
        const classified = classifyHostedResponseWithBody(response, body) ?? preBody;
        if (classified.kind === 'auth_required') reportHostedSessionExpired(classified);
      }
      return null;
    }
    if (!response.ok) return null;
    const operations = parseOperationCatalog(await response.json());
    if (!operations) return null;
    const capabilities = customerDrawCapabilitiesFromOperations(operations);
    writeCachedCapabilities(storage, capabilities);
    return capabilities;
  } catch {
    return null;
  }
}

export function customerDrawCommandBlockedMessage(
  command: Pick<DrawCommand, 'type'>,
  capabilities: CustomerDrawCapabilities,
): string | null {
  if (command.type === 'record_customer_draw' && !capabilities.canRecord) {
    return customerDrawRecordUnavailableMessage;
  }
  if (command.type === 'reverse_customer_draw' && !capabilities.canReverse) {
    return customerDrawReverseUnavailableMessage;
  }
  return null;
}
