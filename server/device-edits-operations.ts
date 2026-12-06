import { idPattern, requestIdField, type FieldSchema, type OperationDefinition, type Workflow } from './catalog.ts';
import { deviceMailboxFor } from './device-edits-mailbox.ts';

const subject: FieldSchema = {
  type: 'string',
  maxLength: 245,
  description: 'The exact profile/workflow/draft subject from device_edits.list.',
};

const read = {
  access: 'read', revisioned: false, idempotent: true, destructive: false,
  subject: 'device draft',
} as const;

const operations: OperationDefinition[] = [
  {
    ...read, appRoutes: [],
    name: 'device_edits.list', tool: 'device_edits_list', title: 'List device drafts',
    description: 'List device mirrors and whether they are fresh, last seen or unknown. Only a mounted desktop workspace publishes drafts.',
    app: 'The open desktop workspace and its device status',
    input: { properties: {}, required: [] },
    run: ({ store }) => deviceMailboxFor(store).list(),
  },
  {
    ...read, appRoutes: [],
    name: 'device_edits.read', tool: 'device_edits_read', title: 'Read a device draft',
    description: 'Read device and competing saved values, differences, the original refusal and any current actions with their target tokens.',
    app: 'Device draft, conflict panel and status footer',
    input: { properties: { subject }, required: ['subject'] },
    run: ({ store }, input) => deviceMailboxFor(store).read(input.subject as string),
  },
  {
    name: 'device_edits.act', tool: 'device_edits_act', title: 'Choose a live device action',
    description: 'Ask the open desktop workspace to run one named action. Keep my copy can undo changes in the latest saved copy. Use saved copy drops unsent device edits. Acceptance is a receipt, so read device_edits.result for the outcome.',
    access: 'write', revisioned: false, idempotent: true, destructive: true,
    subject: 'device draft', app: 'Keep my copy, Use saved copy, Send again and Check now', appRoutes: [],
    input: {
      properties: {
        subject, requestId: requestIdField,
        version: { type: 'string', pattern: idPattern, description: 'The exact version from device_edits.read.' },
        action: { type: 'string', pattern: idPattern, description: 'An offered action name.' },
        token: { type: 'string', maxLength: 163, description: 'The exact token from this action on the version you read.' },
      },
      required: ['subject', 'requestId', 'version', 'action', 'token'],
    },
    run: ({ store, actor }, input) => deviceMailboxFor(store).accept({
      requestId: input.requestId as string, subject: input.subject as string,
      version: input.version as string, action: input.action as string, token: input.token as string,
    }, actor),
  },
  {
    ...read, appRoutes: [],
    name: 'device_edits.result', tool: 'device_edits_result', title: 'Read a device action result',
    description: 'Read a device choice receipt by request ID. Waiting and claimed mean the device action is unfinished; claimed with appliedOnDevice true means the page applied it and is still finishing. Saved names a confirmed revision. A Draws receipt may name the writes the choice committed in saves (request ID and revision), and the unanswered request Check now settled in settled; applied_on_device without saves confirms no save.',
    app: 'The device action and status footer',
    input: {
      properties: { receiptId: { type: 'string', pattern: idPattern, description: 'The request ID returned by device_edits.act.' } },
      required: ['receiptId'],
    },
    run: ({ store }, input) => deviceMailboxFor(store).result(input.receiptId as string),
  },
];

export const deviceEditsWorkflow: Workflow = {
  name: 'device_edits', operations,
  refusals: {
    device_state_changed: 409, action_unavailable: 409, wrong_session: 409,
    device_not_live: 409, unknown_device_request: 404, device_choice_busy: 423, device_mailbox_busy: 423,
  },
};
