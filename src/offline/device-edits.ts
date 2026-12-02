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

export type DeviceOutcome =
  | { status: 'applied_on_device' }
  | { status: 'saved'; revision: number }
  | { status: 'refused'; cause: { code: string; message: string } }
  | { status: 'outcome_unknown'; appliedOnDevice: boolean };

export function deviceRefusal(code: string, message: string): DeviceOutcome {
  return { status: 'refused', cause: { code, message } };
}

/** Match the local API's literal loopback Origin. Viewport size and user agent play no part. */
export function isDevicePageOrigin(origin: string) {
  return /^http:\/\/127\.0\.0\.1:\d+$/.test(origin);
}
