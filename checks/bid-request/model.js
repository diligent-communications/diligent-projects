(() => {
  'use strict';

  const prompt = 'Send plans to bid group?';
  const subject = 'Estimate request for SYN-ROUGH-07 | Plan A revised';
  const revisedPlanInstruction = 'Please use Plan A v2 in place of v1.';
  const note = `We are planning project SYN-ROUGH-07. ${revisedPlanInstruction} Plan B v1 is unchanged. Please reply with your estimate for your trade as soon as possible. If you have questions, reply to this email.`;
  const revisedPlanProblem = 'The note asks for Plan A v2. Select Plan A v2 or edit the note to match the selected plans, then preview again.';
  const trade = (id, label, contacts) => ({
    id,
    label,
    contacts: contacts.map(([key, name, address]) => ({ id: `${id}-${key}`, name, address })),
  });
  const plan = (letter, version, bytesHex) => ({
    planId: `SYN-PLAN-${letter}`,
    fileId: `SYN-PLAN-${letter}-V${version}`,
    fileName: `Plan ${letter} v${version}.txt`,
    version,
    bytesHex,
  });

  function createState() {
    return {
      runId: crypto.randomUUID(),
      workspaceId: 'SYN-WORKSPACE',
      job: { id: 'SYN-ROUGH-07', revision: 7, roughComplete: false },
      offeredPrompts: [],
      senders: [
        { id: 'contractor', name: 'Synthetic contractor', address: 'contractor@example.invalid' },
        { id: 'alternate', name: 'Alternate synthetic contractor', address: 'alternate-contractor@example.invalid' },
      ],
      trades: [
        trade('foundation', 'Foundation', [
          ['shop-a', 'Shop A', 'shop-a@example.invalid'],
          ['shared', 'Shared', 'shared@example.invalid'],
          ['missing', 'Foundation contact without an address', null],
        ]),
        trade('excavation', 'Excavation', [
          ['shared', 'Shared', 'shared@example.invalid'],
          ['shop-b', 'Shop B', 'shop-b@example.invalid'],
        ]),
        ...[
          ['materials', 'Building materials'],
          ['openings', 'Windows and doors'],
          ['electrical', 'Electrical'],
          ['plumbing', 'Plumbing'],
          ['hvac', 'HVAC'],
          ['interior-trim', 'Interior trim'],
          ['cabinets', 'Cabinets'],
        ].map(([id, label]) => trade(id, label, [
          ['a', `${label} A`, `${id}-a@example.invalid`],
          ['b', `${label} B`, `${id}-b@example.invalid`],
        ])),
      ],
      files: [plan('A', 1, '61310a'), plan('A', 2, '61320a'), plan('B', 1, '62310a')],
      draft: {
        senderId: 'contractor',
        contactIds: ['foundation-shop-a', 'foundation-shared', 'excavation-shared', 'excavation-shop-b'],
        fileIds: ['SYN-PLAN-A-V1', 'SYN-PLAN-B-V1'],
        subject,
        note,
      },
      reviews: [],
      requests: [],
      recorded: [],
    };
  }

  function memoryStore() {
    let state = createState();
    return {
      async read() {
        return structuredClone(state);
      },
      async update(edit) {
        const next = structuredClone(state);
        const result = edit(next);
        state = next;
        return structuredClone(result);
      },
    };
  }

  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const invalid = (code, message, details = {}) => ({ ok: false, code, message, ...details });
  const testAddress = (address) => typeof address === 'string' && /^[a-z0-9._+-]+@example\.invalid$/.test(address);

  // Resolve from the live synthetic directory and files every time. Version labels are not byte evidence.
  function materialize(state) {
    const { draft, job } = state;
    const sender = state.senders.find(({ id }) => id === draft.senderId) ?? null;
    const contacts = state.trades.flatMap(({ id, label, contacts }) => contacts
      .filter((contact) => draft.contactIds.includes(contact.id))
      .map((contact) => ({ tradeId: id, trade: label, ...contact })));
    const files = state.files.filter(({ fileId }) => draft.fileIds.includes(fileId));
    const problems = [];
    if (!state.workspaceId || !job.id || !Number.isSafeInteger(job.revision) || job.revision < 1) {
      problems.push('A workspace, Job and saved revision are required.');
    }
    if (!testAddress(sender?.address)) problems.push('Choose a synthetic sender with an address.');
    if (!contacts.length) problems.push('Select at least one trade contact.');
    if (contacts.length !== draft.contactIds.length) problems.push('A selected trade contact is unavailable.');
    for (const contact of contacts) {
      if (!testAddress(contact.address)) problems.push(`${contact.trade} · ${contact.name} is missing a synthetic address.`);
    }
    if (!draft.subject.trim()) problems.push('Enter a subject.');
    if (!draft.note.trim()) problems.push('Enter a note.');
    if (!files.length || files.length !== draft.fileIds.length) problems.push('Select available synthetic plan files.');
    if (new Set(files.map(({ planId }) => planId)).size !== files.length) {
      problems.push('Choose one version per plan.');
    }
    for (const file of files) {
      if (!file.planId || !file.fileId || !file.fileName || !Number.isSafeInteger(file.version) ||
          file.version < 1 || typeof file.bytesHex !== 'string' || !/^(?:[a-f0-9]{2})+$/.test(file.bytesHex)) {
        problems.push(`A selected plan (${file.fileName || file.fileId}) is missing file evidence.`);
      }
    }
    return {
      problems,
      evidence: {
        workspaceId: state.workspaceId,
        jobId: job.id,
        revision: job.revision,
        sender,
        contactIds: [...draft.contactIds].sort(),
        contacts,
        subject: draft.subject,
        note: draft.note,
        fileIds: [...draft.fileIds].sort(),
        files,
      },
    };
  }

  function envelopeFor(evidence) {
    return {
      from: evidence.sender.address,
      to: [],
      cc: [],
      bcc: [...new Set(evidence.contacts.map(({ address }) => address))],
      subject: evidence.subject,
      note: evidence.note,
      files: evidence.files,
    };
  }

  function hasRevisedPlanMismatch({ note, files }) {
    return note.includes(revisedPlanInstruction) &&
      !files.some(({ planId, version }) => planId === 'SYN-PLAN-A' && version === 2);
  }

  async function previewFor(evidence) {
    const envelope = envelopeFor(evidence);
    const files = await Promise.all(envelope.files.map(async (file) => {
      const bytes = Uint8Array.from(file.bytesHex.match(/../g), (byte) => parseInt(byte, 16));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
      return { ...file, sha256 };
    }));
    return { ...evidence, envelope: { ...envelope, files } };
  }

  function changesBetween(before, after) {
    return Object.keys(before).filter((field) => !same(before[field], after[field]))
      .map((field) => ({ field, before: before[field], after: after[field] }));
  }

  function createFakeMail(store, { beforeRecord = () => {}, readReceipt = (receipt) => receipt } = {}) {
    return {
      async record(runId, requestId, envelope, dropReply) {
        await beforeRecord();
        const receipt = await store.update((state) => {
          if (state.runId !== runId) return null;
          const record = { requestId, envelope: structuredClone(envelope) };
          state.recorded.push(record);
          return record;
        });
        return dropReply ? null : receipt;
      },
      lookup(state, requestId) {
        return readReceipt(structuredClone(state.recorded.find((record) => record.requestId === requestId) ?? null));
      },
    };
  }

  function requestView({ id, status, reason, resendOf }) {
    return { requestId: id, status, reason, resendOf };
  }

  function view(state) {
    return {
      workspaceId: state.workspaceId,
      job: state.job,
      promptCount: state.offeredPrompts.length,
      senders: state.senders,
      trades: state.trades,
      files: state.files,
      draft: state.draft,
      requests: state.requests.map(requestView),
      recorded: state.recorded,
      submissions: state.recorded.length,
    };
  }

  function matchesReceipt(request, receipt) {
    return receipt?.requestId === request.id && same(receipt.envelope, request.envelope);
  }

  function resolveReceipt(request, receipt) {
    if (matchesReceipt(request, receipt)) {
      request.status = 'verified';
      request.reason = 'Recorded by the fake adapter.';
    } else if (receipt) {
      request.status = 'unresolved';
      request.reason = 'Fake receipt does not match this reservation.';
    } else if (request.status !== 'pending') {
      request.status = 'unresolved';
      request.reason = 'Fake receipt is missing. Check this request before resending.';
    }
  }

  function editDraft(state, patch) {
    const fields = Object.entries(patch);
    if (fields.some(([key, value]) => {
      if (['senderId', 'subject', 'note'].includes(key)) return typeof value !== 'string';
      if (['contactIds', 'fileIds'].includes(key)) {
        return !Array.isArray(value) || value.some((id) => typeof id !== 'string') ||
          new Set(value).size !== value.length;
      }
      return true;
    })) return invalid('invalid_input', 'Use synthetic draft fields and unique selection IDs.');
    state.draft = { ...state.draft, ...structuredClone(patch) };
    return { ok: true, draft: state.draft };
  }

  function createRehearsal(store = memoryStore(), mail = createFakeMail(store)) {
    function editSelection({ contactId, checked, planId, fileId }) {
      return store.update((state) => {
        // Apply just the changed control to the shared draft in this transaction.
        if (contactId !== undefined) {
          const contactIds = new Set(state.draft.contactIds);
          if (checked) contactIds.add(contactId);
          else contactIds.delete(contactId);
          return editDraft(state, { contactIds: [...contactIds] });
        }
        const versions = state.files.filter((file) => file.planId === planId);
        const fileIds = state.draft.fileIds.filter((id) => !versions.some((file) => file.fileId === id));
        if (fileId) fileIds.push(fileId);
        return editDraft(state, { fileIds });
      });
    }

    function resendGate(state, resendOf, recheck = false) {
      const latest = state.requests.at(-1);
      if (resendOf === null) {
        if (!latest) return null;
        return latest.status === 'verified'
          ? invalid('resend_review_required', 'Open a separate resend review.', requestView(latest))
          : invalid('receipt_unresolved', 'Check the existing fake receipt before resending.', requestView(latest));
      }
      if (!latest || latest.id !== resendOf) {
        return invalid('resend_review_required', 'Review a resend of the latest verified request.');
      }
      if (latest.status === 'verified' && recheck) {
        resolveReceipt(latest, mail.lookup(state, latest.id));
      }
      if (latest.status === 'verified') return null;
      return invalid('receipt_unresolved', 'Check the existing fake receipt before resending.', requestView(latest));
    }

    async function prepare({ resendOf = null }) {
      if (resendOf !== null && typeof resendOf !== 'string') return invalid('invalid_input', 'Use a request ID.');
      const prepared = await store.update((state) => {
        const { evidence, problems } = materialize(state);
        if (problems.length) return invalid('incomplete_review', 'Complete the review evidence.', { problems });
        if (resendOf !== null) {
          const blocked = resendGate(state, resendOf);
          if (blocked) return blocked;
        }
        const reviewId = crypto.randomUUID();
        const review = { reviewId, evidence: structuredClone(evidence), resendOf, stale: false };
        state.reviews.push(review);
        return { ok: true, ...review };
      });
      if (!prepared.ok) return prepared;
      const { reviewId, evidence, resendOf: prior } = prepared;
      const answer = { ok: true, reviewId, resendOf: prior, preview: await previewFor(evidence) };
      if (hasRevisedPlanMismatch(evidence)) answer.confirmationProblem = revisedPlanProblem;
      return answer;
    }

    async function confirm({ reviewId, approve, dropReply = false }) {
      if (approve !== true || typeof dropReply !== 'boolean') {
        return invalid('approval_required', 'Confirm deliberately from a prepared review.');
      }
      const reserved = await store.update((state) => {
        const review = state.reviews.find((item) => item.reviewId === reviewId);
        if (!review || review.stale) return invalid('fresh_review_required', 'Prepare a fresh review.');
        const { evidence, problems } = materialize(state);
        const changes = changesBetween(review.evidence, evidence);
        if (problems.length || changes.length) {
          review.stale = true;
          return invalid('stale_review', 'The evidence changed. Prepare a fresh review.', { problems, changes });
        }
        if (hasRevisedPlanMismatch(evidence)) {
          review.stale = true;
          return invalid('revised_plan_mismatch', revisedPlanProblem);
        }

        const { resendOf } = review;
        const existing = state.requests.find((request) => request.resendOf === resendOf && same(request.evidence, evidence));
        if (existing) return { ok: true, ...requestView(existing), replayed: true };
        const blocked = resendGate(state, resendOf, true);
        if (blocked) {
          if (resendOf !== null) review.stale = true;
          return blocked;
        }

        const sequence = state.requests.length + 1;
        const id = `SYN-REQUEST-R${evidence.revision}${sequence === 1 ? '' : `-${sequence}`}`;
        const request = {
          id, resendOf, evidence: review.evidence, envelope: envelopeFor(review.evidence),
          status: 'pending', reason: 'Awaiting the fake adapter receipt.',
        };
        state.requests.push(request);
        return { ok: true, request, runId: state.runId };
      });
      if (!reserved.request) return reserved;

      const { request, runId } = reserved;
      let receipt;
      try {
        receipt = await mail.record(runId, request.id, request.envelope, dropReply);
      } catch {
        // A failed response does not establish whether the fake adapter recorded the envelope.
      }
      return store.update((state) => {
        if (state.runId !== runId) return invalid('rehearsal_reset', 'This rehearsal was reset.');
        const current = state.requests.find(({ id }) => id === request.id);
        if (receipt) resolveReceipt(current, receipt);
        else if (current.status === 'pending') {
          current.status = 'unresolved';
          current.reason = 'Fake adapter response lost. Check this request’s receipt.';
        }
        return { ok: true, ...requestView(current), replayed: false };
      });
    }

    const operations = {
      'bid.prepare': prepare,
      'bid.confirm': confirm,
      'bid.result': ({ requestId }) => store.update((state) => {
        const request = state.requests.find(({ id }) => id === requestId);
        if (!request) return invalid('request_missing', 'No reservation for this request. Receipt remains unresolved.');
        resolveReceipt(request, mail.lookup(state, requestId));
        return { ok: true, ...requestView(request) };
      }),
      'rehearsal.state': async () => ({ ok: true, ...view(await store.read()) }),
      'rehearsal.reopen': async () => ({ ok: true, prompt: null, ...view(await store.read()) }),
      'rehearsal.finish': () => store.update((state) => {
        const key = [state.workspaceId, state.job.id, state.job.revision];
        const offer = !state.job.roughComplete && !state.offeredPrompts.some((prior) => same(prior, key));
        state.job.roughComplete = true;
        if (offer) state.offeredPrompts.push(key);
        return { ok: true, prompt: offer ? prompt : null };
      }),
      'rehearsal.not_now': () => ({ ok: true, prompt: null }),
      'rehearsal.save': () => store.update((state) => {
        state.job.revision += 1;
        return { ok: true, prompt: null, revision: state.job.revision };
      }),
      'rehearsal.edit': (patch) => store.update((state) => editDraft(state, patch)),
      'rehearsal.reset': () => store.update((state) => {
        Object.assign(state, createState());
        return { ok: true };
      }),
    };

    return {
      names: Object.keys(operations),
      editSelection,
      async call(name, args = {}) {
        if (!Object.hasOwn(operations, name)) return invalid('unknown_operation', 'Unknown rehearsal operation.');
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          return invalid('invalid_input', 'Send an argument object.');
        }
        return operations[name](args);
      },
    };
  }

  globalThis.BidRehearsal = { createState, memoryStore, createFakeMail, createRehearsal };
})();
