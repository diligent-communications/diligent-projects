/** The mailbox contract is shared by the browser, local API and catalog. Workflows supply their own snapshot data. */
export type DeviceOffer = { action: string; label: string };

export type DeviceSnapshot = {
  subject: string;
  version: string;
  value: Record<string, unknown>;
  actions: DeviceOffer[];
};

export type DeviceScan =
  | { status: 'ready'; subjects: DeviceSnapshot[] }
  | { status: 'unknown' };

export type DeviceSession = { profileId: string; sessionId: string };

export type DeviceCommand = {
  requestId: string;
  subject: string;
  version: string;
  action: string;
  token: string;
  expiresAt: number;
};

/** One committed write: the request ID that was sent and the revision the server wrote for it. */
export type DeviceSave = { requestId: string; revision: number };

/**
 * The writes a choice is answerable for, when the workflow names them. `saves` lists, in revision order, each write
 * the choice sent or settled that the server committed; it never lists another writer's save or an edit the choice
 * did not send. `settled` is the earlier unconfirmed send a Check now settled, with the revision it committed at.
 * Receipts recorded before these fields existed, and workflows that do not name their writes, simply omit them.
 */
export type DeviceSaves = { saves?: DeviceSave[]; settled?: DeviceSave };

export type DeviceOutcome =
  | ({ status: 'applied_on_device' } & DeviceSaves)
  | ({ status: 'saved'; revision: number } & DeviceSaves)
  | ({ status: 'refused'; cause: { code: string; message: string } } & DeviceSaves)
  | ({ status: 'outcome_unknown'; appliedOnDevice: boolean } & DeviceSaves);

export function deviceRefusal(code: string, message: string): DeviceOutcome {
  return { status: 'refused', cause: { code, message } };
}

/** Match the local API's literal loopback Origin. Viewport size and user agent play no part. */
export function isDevicePageOrigin(origin: string) {
  return /^http:\/\/127\.0\.0\.1:\d+$/.test(origin);
}
