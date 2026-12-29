# Offline bid request rehearsal

Open [index.html](index.html) from disk in Chromium or Edge. The rehearsal uses built-in synthetic plans, trade contacts and a fake mail adapter. A verified receipt means the fake adapter recorded the exact reserved envelope.

## Run the exercise

| Action | Cumulative fake submissions |
| --- | ---: |
| Complete the rough bid, choose **Not now**, then **Reopen Job**. The prompt count stays at one. | 0 |
| In client A, choose **Request bids** and **Preview request** with A v1 and B v1 selected. The preview warns that the supplied note asks for A v2. Open the same file in a second tab with `#client-b`, choose **Request bids**, select A v2, and preview there. In client A, try **Confirm fake submission** on the old preview and review the reported change. | 0 |
| Preview again. Check A v2, B v1, four trade memberships, three BCC addresses and empty To / CC. Select **Simulate a lost confirmation response** and confirm twice. | 1 |
| In client B, **Reopen Job** checks the existing receipt. **Check receipt** repeats that lookup. | 1 |
| Choose **Review resend**, preview and deliberately confirm again. | 2 |

The supplied instruction to use Plan A v2 requires that attachment. Select A v2 or edit the note to describe the selected plans, then preview again before confirming. To request A v1, select it and write a subject and note for that version. Draft edits and a new preview pause confirmation until a fresh review is visible.

Try selecting the foundation contact marked **Missing address** to see why review is blocked. Use **Start over** → **Reset rehearsal** for a fresh run. The simulated **Save** advances the revision, so testing it before confirmation requires a fresh review.

## Terminal and automated checks

Run from the repository root with Node 24.

```text
node checks/bid-request/rehearse.mjs cli
node checks/bid-request/rehearse.mjs mcp
node checks/bid-request/rehearse.mjs mixed
node --test checks/bid-request/rehearsal.test.mjs
```

The page tests use the actual event handlers with a shared in-memory rehearsal. To run them with an existing Happy DOM installation, set its local entry file in PowerShell.

```powershell
$env:BID_REHEARSAL_HAPPY_DOM_ENTRY = '<local Happy DOM package>/lib/index.js'
node --test checks/bid-request/rehearsal.test.mjs checks/bid-request/ui.test.mjs
```

Run the two-tab exercise from disk to check shared browser IndexedDB and receipt lookup.

Each terminal reads one operation per line until EOF. In CLI mode, enter an operation followed by an optional JSON object. For example, after reset:

```text
rehearsal.finish
rehearsal.not_now
rehearsal.reopen
bid.prepare
rehearsal.edit {"fileIds":["SYN-PLAN-A-V2","SYN-PLAN-B-V1"]}
bid.confirm {"reviewId":"REPLACE_WITH_FIRST_REVIEW_ID","approve":true}
bid.prepare
bid.confirm {"reviewId":"REPLACE_WITH_UPDATED_REVIEW_ID","approve":true,"dropReply":true}
bid.confirm {"reviewId":"REPLACE_WITH_UPDATED_REVIEW_ID","approve":true}
rehearsal.reopen
bid.result {"requestId":"SYN-REQUEST-R7"}
bid.prepare {"resendOf":"SYN-REQUEST-R7"}
bid.confirm {"reviewId":"REPLACE_WITH_RESEND_REVIEW_ID","approve":true}
rehearsal.state
```

In MCP-style mode, send JSON-RPC `tools/list` or `tools/call` lines. Mixed mode accepts both formats against the same terminal session. For example, prepare using a CLI line and use a tool call to check the resulting reservation after confirmation.

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bid_result","arguments":{"requestId":"SYN-REQUEST-R7"}}}
```

## Local state

The browser keeps the mock Job, draft, reviews, reservations and fake receipts in IndexedDB for the file URL in the current profile. Both browser clients share that record. The terminal keeps an independent in-memory state per process, and tests can give both terminal clients one shared session.

An interrupted request with missing or mismatched evidence stays unresolved until a matching fake receipt can be checked. Reset, cleared browser data, a different file URL or profile, and exiting the terminal can all end access to a prior rehearsal. This storage is for exercising the workflow on one device.
