(() => {
  'use strict';

  const { createState, createRehearsal } = globalThis.BidRehearsal;
  const byId = (id) => document.getElementById(id);
  const element = (tag, text) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };

  async function browserStore() {
    const db = await new Promise((resolve, reject) => {
      const opening = indexedDB.open('projects-bid-request-rehearsal', 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore('runs');
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
      opening.onblocked = () => reject(new Error('Browser storage is blocked.'));
    });
    const key = new URL(location.href);
    key.hash = '';
    key.search = '';

    function access(mode, apply) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction('runs', mode);
        const records = tx.objectStore('runs');
        const read = records.get(key.href);
        let result;
        read.onsuccess = () => {
          try {
            const state = read.result ?? createState();
            result = apply(state);
            if (mode === 'readwrite') records.put(state, key.href);
          } catch (error) {
            reject(error);
            tx.abort();
          }
        };
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(tx.error ?? new Error('The rehearsal transaction was aborted.'));
      });
    }

    return { read: () => access('readonly', (state) => state), update: (edit) => access('readwrite', edit) };
  }

  function syncDraftControls({ senderId, subject, note, fileIds, contactIds }) {
    byId('sender').value = senderId;
    for (const [id, value] of [['subject', subject], ['note', note]]) {
      const input = byId(id);
      if (input.value !== value) input.value = value;
    }
    for (const select of byId('plans').querySelectorAll('select')) {
      select.value = Array.from(select.options).find(({ value }) => fileIds.includes(value))?.value ?? '';
    }
    for (const checkbox of byId('trades').querySelectorAll('input')) {
      checkbox.checked = contactIds.includes(checkbox.value);
      if (checkbox.checked) checkbox.closest('details').open = true;
    }
  }

  function renderDraft(state) {
    const { draft, files, senders, trades } = state;
    const sender = byId('sender');
    sender.replaceChildren(new Option('Choose a sender', ''));
    for (const { id, name, address } of senders) sender.add(new Option(`${name} · ${address}`, id));

    byId('plans').replaceChildren(...[...new Set(files.map(({ planId }) => planId))].map((planId) => {
      const group = element('div');
      const versions = files.filter((file) => file.planId === planId);
      const label = element('label', `Plan ${planId.split('-').at(-1)}`);
      const select = element('select');
      select.name = 'fileIds';
      select.dataset.planId = planId;
      select.id = `picker-${planId}`;
      label.htmlFor = select.id;
      select.add(new Option('Leave out of request', ''));
      for (const file of versions) {
        select.add(new Option(`${file.fileName}${file.version > 1 ? ' · updated version' : ''}`, file.fileId));
      }
      group.append(label, select);
      return group;
    }));

    byId('trades').replaceChildren(...trades.map(({ id, label, contacts }) => {
      const group = element('details');
      group.open = id === 'foundation' || id === 'excavation';
      group.append(element('summary', label));
      for (const contact of contacts) {
        const row = element('label');
        row.className = 'check';
        const checkbox = element('input');
        checkbox.type = 'checkbox';
        checkbox.name = 'contactIds';
        checkbox.value = contact.id;
        const name = element('span', `${contact.name} · ${contact.address ?? 'Missing address'}`);
        if (!contact.address) name.className = 'warning';
        row.append(checkbox, name);
        group.append(row);
      }
      return group;
    }));
    syncDraftControls(draft);
  }

  const fileSummary = (file) => `${file.fileName} · v${file.version} · ${file.fileId} · hex ${file.bytesHex ?? 'missing'}`;
  const contactSummary = ({ trade, name, address }) => `${trade} · ${name} · ${address ?? 'Missing address'}`;

  function renderPreview({ preview, resendOf }) {
    const { envelope, contacts } = preview;
    byId('preview-heading').textContent = resendOf ? 'Review a deliberate resend' : 'Review one fake envelope';
    const items = [
      ['Job', `${preview.workspaceId} · ${preview.jobId} · revision ${preview.revision}`],
      ['From', envelope.from],
      ['To / CC', 'Empty'],
      ['BCC', envelope.bcc],
      ['Subject', envelope.subject],
      ['Note', envelope.note],
      ['Plans', envelope.files.map(fileSummary)],
    ];
    byId('preview-evidence').replaceChildren(...items.flatMap(([label, value]) => {
      const description = element('dd');
      if (Array.isArray(value)) {
        const list = element('ul');
        list.append(...value.map((item) => element('li', item)));
        description.append(list);
      } else description.textContent = value;
      if (label === 'Note') description.id = 'preview-note';
      return [element('dt', label), description];
    }));
    byId('memberships').textContent = `${contacts.length} trade memberships · ${envelope.bcc.length} unique BCC addresses`;
    byId('preview').hidden = false;
    byId('drop-reply').checked = false;
  }

  function showNotice(message, extra = [], focus = false) {
    const notice = byId('notice');
    notice.replaceChildren(element('p', message));
    if (extra.length) {
      const details = element('ul');
      details.append(...extra.map((item) => element('li', item)));
      notice.append(details);
    }
    notice.hidden = false;
    if (focus) notice.focus();
  }

  function showRefusal(answer) {
    const labels = {
      workspaceId: 'Workspace', jobId: 'Job', revision: 'Saved revision', sender: 'Sender',
      contactIds: 'Selected contact IDs', contacts: 'Trade memberships and addresses',
      subject: 'Subject', note: 'Note', fileIds: 'Selected file IDs', files: 'File versions and bytes',
    };
    const format = (field, value) => {
      if (value == null) return 'Missing';
      if (field === 'files') return value.map(fileSummary).join(' | ') || 'None';
      if (field === 'contacts') return value.map(contactSummary).join(' | ') || 'None';
      if (field === 'sender') return `${value.name} · ${value.address ?? 'Missing address'}`;
      return String(value) || 'Empty';
    };
    const changes = (answer.changes ?? []).map(({ field, before, after }) =>
      `${labels[field]} changed from “${format(field, before)}” to “${format(field, after)}”.`);
    showNotice(answer.message, [...(answer.problems ?? []), ...changes], true);
  }

  function storageFailure() {
    byId('loading').textContent = 'Local rehearsal storage is unavailable. Open this file in a browser that allows local IndexedDB.';
    byId('loading').hidden = false;
    byId('rehearsal').hidden = true;
  }

  async function start() {
    const { call, editSelection } = createRehearsal(await browserStore());
    const confirmButton = byId('confirm');
    let queued = Promise.resolve();
    let client = location.hash === '#client-b' ? 'B' : 'A';
    let state;
    let review;
    let resendOf;
    let preparation;

    const enqueue = (work) => { queued = queued.then(work).catch(storageFailure); };
    const on = (id, work, before) => byId(id).addEventListener('click', () => {
      before?.();
      enqueue(work);
    });
    const closePrompt = () => { byId('prompt').hidden = true; };

    function invalidateReview() {
      preparation = null;
      review = null;
      confirmButton.disabled = true;
    }

    async function refresh() {
      state = await call('rehearsal.state');
      const { job, promptCount, submissions, requests, recorded } = state;
      const latest = requests.at(-1);
      byId('job-facts').textContent = `${job.id} · Saved revision ${job.revision} · Rough bid ${job.roughComplete ? 'complete' : 'open'}`;
      byId('client-facts').textContent = `Client ${client} · Completion prompts offered ${promptCount}`;
      byId('finish').disabled = job.roughComplete;
      byId('switch-client').textContent = `Switch to client ${client === 'A' ? 'B' : 'A'}`;
      const result = latest ? ` ${latest.requestId} · ${latest.status}. ${latest.reason}` : '';
      byId('result').textContent = `Simulated submissions ${submissions}.${result}`;
      byId('check-receipt').hidden = !latest;
      byId('review-resend').hidden = latest?.status !== 'verified';
      byId('recorded-details').hidden = !recorded.length;
      byId('recorded').textContent = JSON.stringify(recorded, null, 2);
    }

    async function openEditor(prior = null) {
      closePrompt();
      await refresh();
      invalidateReview();
      resendOf = prior;
      byId('preview').hidden = true;
      byId('notice').hidden = true;
      byId('intent').textContent = prior ? `Resend review for ${prior}.` : 'Select contacts and plan versions, then preview the exact request.';
      renderDraft(state);
      byId('editor').hidden = false;
      byId('editor-heading').focus();
    }

    function closeEditor() {
      invalidateReview();
      byId('editor').hidden = true;
    }

    byId('draft').addEventListener('submit', (event) => event.preventDefault());
    byId('draft').addEventListener('input', ({ target }) => {
      const { name: key, value, checked } = target;
      if (!key) return;
      const hadReview = review || preparation;
      invalidateReview();
      if (hadReview) showNotice('Draft edited. Preview again to review the update.');

      let edit = () => call('rehearsal.edit', { [key]: value });
      if (key === 'contactIds') {
        edit = () => editSelection({ contactId: value, checked });
      } else if (key === 'fileIds') {
        const { planId } = target.dataset;
        edit = () => editSelection({ planId, fileId: value });
      }
      enqueue(async () => {
        const answer = await edit();
        if (!answer.ok) showRefusal(answer);
      });
    });

    on('finish', async () => {
      const answer = await call('rehearsal.finish');
      await refresh();
      if (!answer.prompt) return;
      byId('prompt-heading').textContent = answer.prompt;
      byId('prompt').hidden = false;
      byId('prompt-heading').focus();
    });
    on('decline', async () => {
      await call('rehearsal.not_now');
      closePrompt();
      byId('open-review').focus();
    });
    on('open-review', () => openEditor(), invalidateReview);
    on('prompt-review', () => openEditor(), invalidateReview);
    on('review-resend', () => openEditor(state.requests.at(-1)?.requestId), invalidateReview);
    on('close-review', () => {
      closeEditor();
      byId('open-review').focus();
    }, invalidateReview);
    on('save', async () => {
      await call('rehearsal.save');
      closePrompt();
      await refresh();
    });
    async function checkReceipt() {
      const latest = (await call('rehearsal.state')).requests.at(-1);
      if (latest) await call('bid.result', { requestId: latest.requestId });
      await refresh();
    }
    on('check-receipt', checkReceipt);
    on('reopen', async () => {
      await call('rehearsal.reopen');
      closePrompt();
      closeEditor();
      await checkReceipt();
    }, invalidateReview);
    on('switch-client', async () => {
      client = client === 'A' ? 'B' : 'A';
      location.hash = client === 'B' ? 'client-b' : 'client-a';
      closePrompt();
      closeEditor();
      await refresh();
    }, invalidateReview);
    byId('prepare').addEventListener('click', () => {
      if (byId('editor').hidden) return;
      invalidateReview();
      const attempt = { resendOf };
      preparation = attempt;
      byId('preview').hidden = true;
      showNotice('Preparing preview…');
      enqueue(async () => {
        if (preparation !== attempt) return;
        const answer = await call('bid.prepare', attempt);
        if (preparation !== attempt) return;
        if (!answer.ok) {
          await refresh();
          if (preparation !== attempt) return;
          preparation = null;
          syncDraftControls(state.draft);
          showRefusal(answer);
          return;
        }
        preparation = null;
        const { sender, subject, note, fileIds, contactIds } = answer.preview;
        syncDraftControls({ senderId: sender.id, subject, note, fileIds, contactIds });
        if (answer.confirmationProblem) showNotice(answer.confirmationProblem);
        else byId('notice').hidden = true;
        renderPreview(answer);
        review = answer;
        confirmButton.disabled = false;
        byId('preview-heading').focus();
      });
    });
    confirmButton.addEventListener('click', () => {
      const approved = review;
      if (!approved || confirmButton.disabled || byId('editor').hidden || byId('preview').hidden) return;
      const approval = {
        reviewId: approved.reviewId,
        approve: true,
        dropReply: byId('drop-reply').checked,
      };
      enqueue(async () => {
        if (review !== approved) return;
        const answer = await call('bid.confirm', approval);
        await refresh();
        if (review !== approved) return;
        if (!answer.ok) {
          invalidateReview();
          showRefusal(answer);
        } else {
          showNotice(answer.replayed ? `Existing request ${answer.requestId}.` : answer.reason);
        }
      });
    });
    on('reset', async () => {
      await call('rehearsal.reset');
      closePrompt();
      closeEditor();
      await refresh();
      byId('finish').focus();
    }, invalidateReview);

    await refresh();
    byId('loading').hidden = true;
    byId('rehearsal').hidden = false;
  }

  start().catch(storageFailure);
})();
