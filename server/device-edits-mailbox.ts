import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Actor } from '../src/jobs/revision.ts';
import type {
  DeviceCommand, DeviceOutcome, DeviceSave, DeviceSaves, DeviceScan, DeviceSession, DeviceSnapshot,
} from '../src/offline/device-edits.ts';
import { OperationFailure, invalid } from './catalog.ts';
import { isStorageId, type JobStore } from './job-store.ts';
import { stageDeviceMailbox } from './jobs-stage.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

const liveMs = 4_000;
const claimWindowMs = 10_000;
const resultWindowMs = 90_000;
/** A pairing handoff is good once, for this long, and only in this listener process. */
const handoffMs = 60_000;
const maxHandoffs = 8;

type Published = Omit<DeviceSnapshot, 'actions'> & {
  actions: (DeviceSnapshot['actions'][number] & { token: string })[];
  observedAt: number;
  owner: DeviceSession;
};
type Session = { profileId: string; until: number; scan: DeviceScan['status']; subjects: Set<string> };
type Receipt = {
  command: DeviceCommand;
  owner: DeviceSession;
  actor: Actor;
  claimedAt?: number;
  appliedOnDevice?: boolean;
  outcome?: DeviceOutcome;
};
/**
 * One browser profile enrolled by an explicit pairing handoff. The grant itself lives only in that profile's storage on
 * that origin; the mailbox keeps its SHA-256. A revoked profile stays listed so its ID is never handed out again.
 */
type PairedProfile = {
  profileId: string; grantHash: string; origin: string; pairedAt: string; revokedAt?: string;
  // An exchange carries no server-verified send time. Keep closed IDs across restarts for the life of this grant.
  closedSessions?: string[];
};
type Pairing = { installationId: string; profiles: PairedProfile[] };
/** Files written before pairing existed have no `pairing`: no profile is enrolled, so none of their mirrors show. */
type Mail = { published: Published[]; receipts: Receipt[]; pairing?: Pairing };
/** What every page callback carries: its per-tab session and the profile's grant for this installation and origin. */
export type DevicePageAuth = DeviceSession & { grant: string; installationId: string; origin: string };

function publicSubject(entry: Published) {
  return `${entry.owner.profileId}/${entry.subject}`;
}

function digest(secret: string) {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

function sameDigest(a: string, b: string) {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === 32 && right.length === 32 && timingSafeEqual(left, right);
}

function readMail(path: string): Mail {
  try {
    const mail = JSON.parse(readFileSync(path, 'utf8')) as Mail;
    if (!Array.isArray(mail?.published) || !Array.isArray(mail?.receipts)) throw new Error();
    if (mail.pairing !== undefined && (typeof mail.pairing?.installationId !== 'string' || !Array.isArray(mail.pairing.profiles))) throw new Error();
    return mail;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { published: [], receipts: [] };
    throw new Error('store_damaged');
  }
}

function openMailbox(store: JobStore) {
  const path = join(store.directory, 'device-edits.json');
  const sessions = new Map<string, Session>();
  // Profile-scoped fences survive failed writes in this listener. A process loss before commit loses these fences.
  const pendingCloses = new Map<string, Set<string>>();
  /** Handoff digests to their expiry. Held in memory only: a listener restart ends every unused handoff. */
  const handoffs = new Map<string, number>();

  /**
   * A claim is durable before the browser receives it. Mirrors and receipts are outside business history.
   * Each write stages under its own name, owned by a record (see jobs-stage), so a stage Windows still holds never blocks
   * the next write; the earlier fixed `device-edits.json.new` is never reused. A stage-write error, and any rename error
   * that `held` does not map, propagates unchanged. `held` sees only a sharing-class error from the final rename, which
   * the shared retry rethrows after its last attempt.
   */
  function persist(mail: Mail, held?: (error: unknown) => unknown) {
    // Mirrors from a profile that is not enrolled now (written before pairing existed, or revoked) are dropped with the
    // next write. They are never shown in the meantime either (see `paired`).
    mail.published = mail.published.filter((entry) => paired(mail, entry.owner.profileId));
    // The next ordinary write carries pending closes for still-enrolled profiles. Revocation retires their fences.
    for (const [profileId, closed] of pendingCloses) {
      const profile = paired(mail, profileId);
      if (profile) profile.closedSessions = [...new Set([...(profile.closedSessions ?? []), ...closed])];
    }
    const stage = stageDeviceMailbox(store.directory, JSON.stringify(mail));
    try {
      renameStoreFile(stage.path, path);
    } catch (error) {
      // Remove this write's stage while Windows allows it; a stage it still holds stays with its record for the
      // listener's startup and idle passes.
      stage.release();
      throw held && isSharingError(error) ? held(error) : error;
    }
    pendingCloses.clear();
    stage.published();
  }

  /**
   * The device page's refusal when Windows still holds the mailbox after the shared retry's last attempt: nothing this
   * write carried was recorded on disk. The rename error stays on the server as the cause; the answer names no path.
   * Accepting a choice keeps its own `device_choice_busy`.
   */
  const pageBusy = (error: unknown, message =
    'The device mailbox was not updated because Windows is still using its file. Nothing was recorded. Send the same request again shortly.') =>
    Object.assign(new OperationFailure('device_mailbox_busy', message), { cause: error });

  /** The enrolled, unrevoked profile with this ID, if any. */
  function paired(mail: Mail, profileId: string) {
    return mail.pairing?.profiles.find((profile) => profile.profileId === profileId && profile.revokedAt === undefined);
  }

  /**
   * Check a page callback against its enrollment: an unrevoked profile in this installation, the exact origin it was
   * paired on and the grant whose digest was kept. Viewport, user agent and the page's own claims play no part.
   */
  function holder(mail: Mail, auth: Omit<DevicePageAuth, 'sessionId'>) {
    const known = mail.pairing?.profiles.find((profile) => profile.profileId === auth.profileId);
    return known !== undefined && mail.pairing?.installationId === auth.installationId
      && known.origin === auth.origin && sameDigest(known.grantHash, digest(auth.grant)) ? known : undefined;
  }

  function authorize(mail: Mail, auth: DevicePageAuth) {
    const known = holder(mail, auth);
    if (!known) throw new OperationFailure('device_not_paired', 'This browser profile is not paired with this Projects installation. Pair it again from this computer.');
    if (known.revokedAt !== undefined) throw new OperationFailure('device_pairing_revoked', 'Agent access for this browser profile was turned off. Pair it again from this computer to turn it back on.');
    const session = sessions.get(auth.sessionId);
    if (session && session.profileId !== auth.profileId) throw new OperationFailure('wrong_session', 'This page session belongs to another profile.');
    return known;
  }

  function retireProfile(profile: PairedProfile, now: number) {
    profile.revokedAt ??= new Date(now).toISOString();
    delete profile.closedSessions;
  }

  /**
   * End a profile's agent access: its grant stops working, its page sessions end and its mirrors are removed, so no
   * earlier session, token or last-seen copy can be used. Its drafts stay in the browser, where editing continues.
   * Revoking again answers the same.
   */
  function endSessions(profileId: string) {
    for (const [sessionId, session] of sessions) if (session.profileId === profileId) sessions.delete(sessionId);
  }

  function revoke(profileId: string) {
    const mail = readMail(path);
    const profile = mail.pairing?.profiles.find((entry) => entry.profileId === profileId);
    if (!profile) throw new OperationFailure('unknown_pairing', 'No paired browser profile has this ID.');
    if (profile.revokedAt === undefined) {
      retireProfile(profile, Date.now());
      persist(mail, pageBusy);
    }
    endSessions(profileId);
    return { profileId, revokedAt: profile.revokedAt };
  }

  function activeSession(owner: DeviceSession, now: number) {
    const session = sessions.get(owner.sessionId);
    return session?.profileId === owner.profileId && session.until > now ? session : undefined;
  }

  function freshness(entry: Published, now: number) {
    const session = activeSession(entry.owner, now);
    if (session?.scan === 'unknown') return 'unknown';
    return session?.subjects.has(entry.subject) ? 'fresh' : 'last_seen';
  }

  function view(entry: Published, now: number) {
    const availability = freshness(entry, now);
    return {
      subject: publicSubject(entry), version: entry.version, availability,
      observedAt: new Date(entry.observedAt).toISOString(),
      actions: availability === 'fresh' ? entry.actions : [],
    };
  }

  function bySubject(mail: Mail, now: number) {
    const entries = new Map<string, Published>();
    for (const entry of mail.published) {
      if (!paired(mail, entry.owner.profileId)) continue;
      const subject = publicSubject(entry);
      const previous = entries.get(subject);
      if (!previous || (freshness(entry, now) === 'fresh' && freshness(previous, now) !== 'fresh')
        || (freshness(entry, now) === freshness(previous, now) && entry.observedAt >= previous.observedAt)) {
        entries.set(subject, entry);
      }
    }
    return entries;
  }

  function result(receipt: Receipt, now: number) {
    if (receipt.outcome) return receipt.outcome;
    if (receipt.claimedAt !== undefined) {
      if (now >= receipt.claimedAt + resultWindowMs || !activeSession(receipt.owner, now)) {
        return { status: 'outcome_unknown', appliedOnDevice: receipt.appliedOnDevice ?? false };
      }
      // Unfinished either way. Once the page has applied the choice it may still be sending its writes, so this never
      // reads as the final `applied_on_device`.
      return receipt.appliedOnDevice ? { status: 'claimed', appliedOnDevice: true } : { status: 'claimed' };
    }
    return { status: now >= receipt.command.expiresAt ? 'expired' : 'waiting' };
  }

  return {
    list() {
      const now = Date.now();
      const mail = readMail(path);
      const live = [...sessions.values()].filter((session) => session.until > now && paired(mail, session.profileId));
      const known = live.length > 0 && live.every((session) => session.scan === 'ready');
      return { status: known ? 'ready' : 'unknown', subjects: [...bySubject(mail, now).values()].map((entry) => view(entry, now)) };
    },
    read(subject: string) {
      const now = Date.now();
      const entry = bySubject(readMail(path), now).get(subject);
      return entry ? { ...view(entry, now), value: entry.value } : { subject, availability: 'unknown', actions: [] };
    },
    accept(input: Omit<DeviceCommand, 'expiresAt'>, actor: Actor) {
      const now = Date.now();
      const mail = readMail(path);
      const existing = mail.receipts.find((receipt) => receipt.command.requestId === input.requestId);
      if (existing) {
        if (existing.actor?.kind !== actor.kind || existing.actor?.label !== actor.label
          || (['subject', 'version', 'action', 'token'] as const).some((field) => existing.command[field] !== input[field])) {
          throw new OperationFailure('request_id_reused', 'This request ID already identifies a different choice.');
        }
        return { requestId: input.requestId, status: 'accepted', expiresAt: existing.command.expiresAt };
      }
      const sessionId = input.token.split('.')[0];
      const entry = mail.published.find((item) => publicSubject(item) === input.subject && item.owner.sessionId === sessionId
        && paired(mail, item.owner.profileId));
      if (!entry) throw new OperationFailure('wrong_session', 'This target belongs to a different page session. Read the subject again.');
      if (freshness(entry, now) !== 'fresh') throw new OperationFailure('device_not_live', 'The page holding this choice is no longer live. Read the subject again after it returns.');
      if (entry.version !== input.version) throw new OperationFailure('device_state_changed', 'The device draft changed. Read it again before choosing.');
      if (!entry.actions.some((offer) => offer.action === input.action && offer.token === input.token)) {
        throw new OperationFailure('action_unavailable', 'The named action is unavailable on this draft.');
      }
      const busy = mail.receipts.some((receipt) => receipt.command.subject === input.subject && !receipt.outcome
        && (receipt.claimedAt === undefined ? now < receipt.command.expiresAt : now < receipt.claimedAt + resultWindowMs));
      if (busy) throw new OperationFailure('action_unavailable', 'This device draft already has a choice in progress.');
      const command = { ...input, expiresAt: now + claimWindowMs };
      mail.receipts.push({ command, owner: entry.owner, actor });
      // Accepting a new choice answers a held final rename with its own retryable refusal. Nothing was accepted: no
      // receipt was recorded and the page cannot be handed this command, so the same request can be sent again while
      // the choice is still live. The cause stays on the server.
      persist(mail, (error) => Object.assign(new OperationFailure('device_choice_busy',
        'The device choice was not accepted because Windows is still using the device mailbox file. Nothing was sent to the device. Send the same choice again shortly.'),
      { cause: error }));
      return { requestId: input.requestId, status: 'accepted', expiresAt: command.expiresAt };
    },
    result(requestId: string) {
      const receipt = readMail(path).receipts.find((entry) => entry.command.requestId === requestId);
      if (!receipt) throw new OperationFailure('unknown_device_request', 'No device choice has this request ID.');
      return { requestId, requestedBy: receipt.actor, ...result(receipt, Date.now()) };
    },
    exchange(auth: DevicePageAuth, scan: DeviceScan) {
      const now = Date.now();
      const mail = readMail(path);
      const profile = authorize(mail, auth);
      if (pendingCloses.get(profile.profileId)?.has(auth.sessionId)
        || profile.closedSessions?.includes(auth.sessionId)) return { command: null };
      const owner = { profileId: auth.profileId, sessionId: auth.sessionId };
      let changed = false;
      const subjects = new Set<string>();
      if (scan.status === 'ready') {
        for (const snapshot of scan.subjects) {
          subjects.add(snapshot.subject);
          const index = mail.published.findIndex((entry) => entry.owner.profileId === owner.profileId
            && entry.owner.sessionId === owner.sessionId && entry.subject === snapshot.subject);
          const previous = mail.published[index];
          if (previous?.version === snapshot.version && previous.actions.length === snapshot.actions.length
            && snapshot.actions.every((offer, i) => offer.action === previous.actions[i]?.action && offer.label === previous.actions[i]?.label)) continue;
          const entry: Published = {
            ...snapshot, owner, observedAt: now,
            actions: snapshot.actions.map((offer) => ({ ...offer, token: `${owner.sessionId}.${randomUUID()}` })),
          };
          if (index === -1) mail.published.push(entry);
          else mail.published[index] = entry;
          changed = true;
        }
      }
      if (changed) persist(mail, pageBusy);
      sessions.set(owner.sessionId, { profileId: owner.profileId, until: now + liveMs, scan: scan.status, subjects });
      const next = mail.receipts.find((receipt) => receipt.owner.sessionId === owner.sessionId
        && receipt.owner.profileId === owner.profileId && receipt.claimedAt === undefined && !receipt.outcome
        && now < receipt.command.expiresAt);
      return { command: next?.command ?? null };
    },
    close(auth: DevicePageAuth) {
      const mail = readMail(path);
      const profile = authorize(mail, auth);
      sessions.delete(auth.sessionId);
      if (!profile.closedSessions?.includes(auth.sessionId)) {
        const closed = pendingCloses.get(profile.profileId) ?? new Set<string>();
        closed.add(auth.sessionId);
        pendingCloses.set(profile.profileId, closed);
        persist(mail, (error) => pageBusy(error,
          'This page session was closed in the running listener. Windows is still using the device mailbox file, so the close could not be saved.'));
      }
      return {};
    },
    claim(owner: DevicePageAuth, requestId: string) {
      const now = Date.now();
      const mail = readMail(path);
      authorize(mail, owner);
      const receipt = mail.receipts.find((entry) => entry.command.requestId === requestId);
      if (!receipt || receipt.owner.profileId !== owner.profileId || receipt.owner.sessionId !== owner.sessionId) {
        throw new OperationFailure('wrong_session', 'This choice belongs to another page session.');
      }
      if (receipt.claimedAt !== undefined || receipt.outcome || now >= receipt.command.expiresAt) return { claimed: false };
      const entry = mail.published.find((item) => publicSubject(item) === receipt.command.subject && item.owner.sessionId === owner.sessionId);
      if (!entry || !activeSession(owner, now)) throw new OperationFailure('device_not_live', 'The page holding this choice is no longer live.');
      receipt.claimedAt = now;
      persist(mail, pageBusy);
      return { claimed: true };
    },
    report(owner: DevicePageAuth, requestId: string, phase: 'applied' | 'finish', outcome?: DeviceOutcome) {
      const mail = readMail(path);
      // A closed page may still deliver the outcome of a choice it claimed while it was live.
      authorize(mail, owner);
      const receipt = mail.receipts.find((entry) => entry.command.requestId === requestId);
      if (!receipt || receipt.owner.profileId !== owner.profileId || receipt.owner.sessionId !== owner.sessionId) {
        throw new OperationFailure('wrong_session', 'This choice belongs to another page session.');
      }
      if (receipt.claimedAt === undefined || receipt.outcome) return {};
      if (phase === 'applied') receipt.appliedOnDevice = true;
      else {
        receipt.outcome = outcome;
        receipt.appliedOnDevice ||= outcome?.status === 'saved' || outcome?.status === 'applied_on_device';
      }
      persist(mail, pageBusy);
      if (phase === 'finish') {
        // Only once the outcome is recorded: require a new scan from this session before accepting a new choice on its
        // old mirror. A finish that was not recorded leaves the session's subjects as they were.
        const session = sessions.get(owner.sessionId);
        session?.subjects.delete(receipt.command.subject.slice(owner.profileId.length + 1));
      }
      return {};
    },
    /**
     * A single-use pairing handoff for the local launcher. Only its digest is kept, in this process, for one minute.
     * The answer is the only place the handoff appears.
     */
    handoff() {
      const now = Date.now();
      for (const [key, until] of handoffs) if (until <= now) handoffs.delete(key);
      if (handoffs.size >= maxHandoffs) {
        throw new OperationFailure('pairing_busy', 'Too many unused pairing links are open. Wait a minute, then pair again.');
      }
      const handoff = randomBytes(32).toString('base64url');
      const expiresAt = now + handoffMs;
      handoffs.set(digest(handoff), expiresAt);
      return { handoff, expiresAt };
    },
    /**
     * Exchange a handoff, on the page's own origin, for a new profile enrollment. The handoff is spent whether or not
     * the exchange succeeds. The grant is answered once and kept here only as its digest. A page pairing again sends
     * the enrollment it holds as `predecessor`: when that grant checks out for this installation and origin, it is
     * revoked in the same write, with its sessions and mirrors, so only one enrollment of the profile stays live and
     * Turn off reaches everything it published. A predecessor that does not check out revokes nothing.
     */
    enroll(origin: string, handoff: string, predecessor?: Omit<DevicePageAuth, 'sessionId' | 'origin'>) {
      const now = Date.now();
      const key = digest(handoff);
      const until = handoffs.get(key);
      handoffs.delete(key);
      if (until === undefined || until <= now) {
        throw new OperationFailure('pairing_handoff_invalid', 'This pairing link was already used or has expired. Run the pair command again on this computer.');
      }
      const mail = readMail(path);
      mail.pairing ??= { installationId: randomUUID(), profiles: [] };
      const replaced = predecessor ? holder(mail, { ...predecessor, origin }) : undefined;
      if (replaced) retireProfile(replaced, now);
      const grant = randomBytes(32).toString('base64url');
      const profile: PairedProfile = { profileId: `p-${randomUUID()}`, grantHash: digest(grant), origin, pairedAt: new Date(now).toISOString() };
      mail.pairing.profiles.push(profile);
      persist(mail, pageBusy);
      if (replaced) endSessions(replaced.profileId);
      return { profileId: profile.profileId, grant, installationId: mail.pairing.installationId, pairedAt: profile.pairedAt };
    },
    /** The enrolled profiles, without their grants, and how many page sessions of each are live now. */
    pairings() {
      const now = Date.now();
      const mail = readMail(path);
      return {
        profiles: (mail.pairing?.profiles ?? []).map(({ profileId, origin, pairedAt, revokedAt }) => ({
          profileId, origin, pairedAt, ...(revokedAt ? { revokedAt } : {}),
          liveSessions: [...sessions.values()].filter((session) => session.profileId === profileId && session.until > now).length,
        })),
      };
    },
    revoke,
    /** The paired page turning its own access off. */
    unpair(auth: DevicePageAuth) {
      return revoke(authorize(readMail(path), auth).profileId);
    },
  };
}

const mailboxes = new WeakMap<JobStore, ReturnType<typeof openMailbox>>();
export function deviceMailboxFor(store: JobStore) {
  let mailbox = mailboxes.get(store);
  if (!mailbox) {
    mailbox = openMailbox(store);
    mailboxes.set(store, mailbox);
  }
  return mailbox;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function id(value: unknown): value is string {
  return typeof value === 'string' && isStorageId(value);
}

function snapshot(value: unknown): value is DeviceSnapshot {
  return object(value) && typeof value.subject === 'string' && value.subject.split('/').length === 2
    && value.subject.split('/').every(id) && id(value.version) && object(value.value)
    && Array.isArray(value.actions) && value.actions.every((offer) => object(offer) && id(offer.action) && typeof offer.label === 'string');
}

function scan(value: unknown): DeviceScan {
  if (object(value) && value.status === 'unknown') return { status: 'unknown' };
  if (object(value) && value.status === 'ready' && Array.isArray(value.subjects) && value.subjects.every(snapshot)) {
    return { status: 'ready', subjects: value.subjects };
  }
  return invalid('scan', 'must be a device scan');
}

function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function save(value: unknown): value is DeviceSave {
  return object(value) && id(value.requestId) && revision(value.revision);
}

/** The optional named writes: absent, or a well-formed list in revision order with a settled send drawn from it. */
function saves(value: Record<string, unknown>): DeviceSaves | null {
  const named: DeviceSaves = {};
  if (value.saves !== undefined) {
    if (!Array.isArray(value.saves) || value.saves.length === 0 || !value.saves.every(save)) return null;
    const list = value.saves as DeviceSave[];
    if (list.some((entry, index) => index > 0 && entry.revision <= list[index - 1]!.revision)) return null;
    named.saves = list.map(({ requestId, revision: written }) => ({ requestId, revision: written }));
  }
  if (value.settled !== undefined) {
    const settled = value.settled;
    if (!save(settled) || !named.saves?.some((entry) => entry.requestId === settled.requestId && entry.revision === settled.revision)) return null;
    named.settled = { requestId: settled.requestId, revision: settled.revision };
  }
  return named;
}

function outcome(value: unknown): DeviceOutcome {
  const named = object(value) ? saves(value) : null;
  if (object(value) && named) {
    if (value.status === 'applied_on_device') return { status: value.status, ...named };
    if (value.status === 'saved' && revision(value.revision)
      && (named.saves === undefined || named.saves.at(-1)!.revision <= value.revision)) {
      return { status: value.status, revision: value.revision, ...named };
    }
    if (value.status === 'outcome_unknown' && typeof value.appliedOnDevice === 'boolean') return { status: value.status, appliedOnDevice: value.appliedOnDevice, ...named };
    if (value.status === 'refused' && object(value.cause) && typeof value.cause.code === 'string' && typeof value.cause.message === 'string') {
      return { status: value.status, cause: { code: value.cause.code, message: value.cause.message }, ...named };
    }
  }
  return invalid('outcome', 'must be a device outcome');
}

function secret(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/**
 * A device page request, after the listener's loopback Host, Origin and same-origin checks. `enroll` spends a pairing
 * handoff; every other route needs the profile's grant for this installation and the origin it was paired on.
 */
export function handleDevicePage(store: JobStore, route: string, body: Record<string, unknown>, origin: string) {
  const mailbox = deviceMailboxFor(store);
  if (route === 'enroll') {
    if (!secret(body.handoff)) throw new OperationFailure('pairing_handoff_invalid', 'This pairing link is not valid. Run the pair command again on this computer.');
    const held = body.predecessor as Record<string, unknown> | undefined;
    const predecessor = held && typeof held === 'object' && id(held.profileId) && secret(held.grant) && typeof held.installationId === 'string'
      ? { profileId: held.profileId, grant: held.grant, installationId: held.installationId } : undefined;
    return mailbox.enroll(origin, body.handoff, predecessor);
  }
  if (!id(body.profileId) || !id(body.sessionId)) return invalid('session', 'profileId and sessionId are required');
  if (!secret(body.grant) || typeof body.installationId !== 'string') {
    throw new OperationFailure('device_not_paired', 'This browser profile is not paired with this Projects installation. Pair it again from this computer.');
  }
  const owner: DevicePageAuth = { profileId: body.profileId, sessionId: body.sessionId, grant: body.grant, installationId: body.installationId, origin };
  if (route === 'exchange') return mailbox.exchange(owner, scan(body.scan));
  if (route === 'close') return mailbox.close(owner);
  if (route === 'unpair') return mailbox.unpair(owner);
  if (!id(body.requestId)) return invalid('requestId', 'must be a device request ID');
  if (route === 'claim') return mailbox.claim(owner, body.requestId);
  if (route === 'applied') return mailbox.report(owner, body.requestId, 'applied');
  if (route === 'finish') return mailbox.report(owner, body.requestId, 'finish', outcome(body.outcome));
  throw new OperationFailure('unknown_route', 'There is no such device page route.');
}
