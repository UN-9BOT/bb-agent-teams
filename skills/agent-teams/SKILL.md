---
name: agent-teams
description: Use the bb-agent-teams interface for scoped team orchestration through the panel, JSON CLI, and captain/worker tools.
---

# bb-agent-teams interface

Use the canonical command schema through the panel RPC, CLI, or thread-scoped
agent tools. Never send an `actor`, `userId`, `canManage`, or permission field.
RPC and CLI grants supply an authenticated user principal. The current SDK agent
tool context supplies only `threadId`, `projectId`, and `signal`; it has no host
user principal. Create the first team through authenticated RPC or scoped CLI.
Until a separate owner-authenticated binding is approved, a zero-team thread
cannot bootstrap a captain tool. Existing agent roles are resolved per target
team from the verified SDK thread and server-owned team binding; conflicting
creator bindings fail closed.

## Panel RPC setup

The RPC contract and client are exported by `src/interfaces/index.ts`:

```ts
import { createCliGrantClient, createPanelClient, panelRpcContract } from '../interfaces/index.js';

const rpc = app.useRpc<typeof panelRpcContract>();
const grants = createCliGrantClient(rpc.call);
const panel = createPanelClient({
  call: rpc.call,
  subscribe: registerAgentTeamsSignalListener, // listen to channel 'agent-teams'
  connection: agentTeamsConnectionSource, // current() plus subscribe(listener)
  openThread: navigateToThread,
});
```

A realtime signal is only an invalidation hint: `{teamId,cursor}`. Fetch the
panel snapshot again after a signal and after reconnect; do not treat realtime
as durable event delivery. Mutations use `requestKey` and the latest
`expectedPlanVersion` returned by the service. When constructing `PanelClient`,
pass a `connection` source with `current()` and `subscribe(listener)`. Without a
source the client reports `unknown`; do not infer `connected`.

## Bounded panel reads and lazy history

`panel.snapshot(teamId)` returns a bounded initial projection: each included
summary page contains at most 10 items (`tasks`, `members`, `dependencyEdges`,
`gates`, `decisions`, and `events`). Use `counts` and `nextCursor`; the snapshot
is not the complete list or history. It does not embed raw attempts, rounds,
outbox records, or event history. `panel.getTask({teamId,taskId,version})` returns
task details and the current `PanelVersion`.

The panel requests `eventOrder: "newest"` for `team.get` and subsequent `events`
pages; retain that option with the cursor to load older events. Existing API
requests without the option keep their ascending event order.

For a complete task/member/dependency/gate/decision view, fetch
`panel.page(...)` until `nextCursor` is `null`. Events, attempts, outbox/proof
data, and detail fields are lazy: load only when selected or when the user asks
for more. Use the exact `teamId`, `version`, `resource`, parent ID, and `field`
for every page. Cursors are opaque and bound to that scope; do not decode or
reuse them across different queries. On `conflict(snapshot_changed)`, fetch a
fresh snapshot and restart only the affected paging sequence.

Summary pages default to 20 items and allow at most 50; detail lists allow at
most 20. The snapshot budget is 128 KiB and each resource page is 192 KiB; the
global 256 KiB output bound remains in force. Text fields return fixed UTF-8
chunks of at most 64 KiB with `offsetBytes` and `totalBytes`; follow the returned
cursor and do not treat byte offsets as character positions. Oversized responses
are rejected, not truncated.

```json agent-teams task.get
{
  "teamId": "TEAM_ID",
  "taskId": "TASK_ID",
  "version": { "planVersion": 7, "eventCursor": 44 }
}
```

```json agent-teams team.page
{
  "teamId": "TEAM_ID",
  "version": { "planVersion": 7, "eventCursor": 44 },
  "resource": "tasks",
  "limit": 20
}
```

```json agent-teams team.page
{
  "teamId": "TEAM_ID",
  "version": { "planVersion": 7, "eventCursor": 44 },
  "resource": "taskDetail",
  "taskId": "TASK_ID",
  "field": "acceptance",
  "limit": 20
}
```

`writeResource` is a lazy scalar detail; its page item is `{field:"writeResource",value:string|null}`. It is not part of the bounded snapshot summary.

```json agent-teams team.page
{
  "teamId": "TEAM_ID",
  "version": { "planVersion": 7, "eventCursor": 44 },
  "resource": "taskDetail",
  "taskId": "TASK_ID",
  "field": "writeResource"
}
```

## CLI capability setup

Issue a short-lived project-scoped capability through the authenticated panel
RPC. Default TTL is 15 minutes; the maximum is one hour. The bearer is returned
once. It is never stored plaintext by this plugin; only its SHA-256 key, expiry,
and frozen project/user/environment/resource scope are kept in KV.

```ts
const grant = await grants.grant(projectId); // display token once; don't persist it in app state
// Later, revoke from the authenticated panel RPC:
await grants.revoke(projectId, grant.token);
```

Avoid passing the token as a command-line argument: shell history and process
lists may expose it. Prefer stdin. The CLI ignores `PluginCliContext.cwd`,
`threadId`, and `projectId`; its authority comes only from the grant.

```sh
printf '%s' "$BB_AGENT_TEAMS_TOKEN" | bb agent-teams run team.list \
  --input '{"projectId":"PROJECT_ID"}' --token-stdin --json
```

All responses, including failures, are JSON on stdout. A cross-project,
expired, revoked, malformed, or missing token is denied. Use an authenticated
client RPC to issue/revoke grants; there is no unauthenticated CLI grant path.

## Create and start a team

Create a team with its BB project, origin thread, and environment IDs. Those IDs
are checked through the host SDK. Then start it using the returned plan version.

```json agent-teams team.create
{
  "requestKey": "create-fox-01",
  "name": "Fox delivery",
  "projectId": "PROJECT_ID",
  "originThreadId": "CAPTAIN_THREAD_ID",
  "environmentId": "ENVIRONMENT_ID"
}
```

```json agent-teams team.start
{
  "teamId": "TEAM_ID",
  "requestKey": "start-fox-01",
  "expectedPlanVersion": 1
}
```

## Apply a live plan

Use the latest plan version and IDs returned by the service. Resource paths must
stay within the project/environment roots captured for the actor.

```json agent-teams plan.apply
{
  "teamId": "TEAM_ID",
  "requestKey": "plan-fox-01",
  "expectedPlanVersion": 2,
  "add": [{
    "key": "implementation",
    "kind": "implementation",
    "name": "Implement the change",
    "description": "Make the requested change",
    "acceptance": ["Unit tests pass"],
    "memberId": "MEMBER_ID",
    "priority": 0,
    "dependencies": [],
    "writeResource": "/PROJECT_ROOT/src",
    "inputArtifacts": [{
      "kind": "sha",
      "value": "0123456789abcdef0123456789abcdef01234567",
      "resource": "/ENVIRONMENT_REPOSITORY_ROOT",
      "path": "src/contracts/model.ts"
    }]
  }],
  "update": []
}
```

Run the CLI by replacing the operation and JSON input in the stdin-safe example
above. Human/CLI actors cannot submit worker reports; report from the worker
thread tool instead.

## Worker report and reconciliation

Only the server-resolved worker thread can report its own current attempt.
Provide the canonical result fields; do not supply a thread ID or actor.

An accepted explicit report is the logical task outcome: success opens current
dependencies and the current approved review gate without waiting for a specific
SDK turn end. An identical report is idempotent; a conflicting or stale report
cannot replace an accepted result. A failed report permits an explicit task.retry
while the worker is still busy; the retry waits without dropping the old lock.
A blocked report remains a blocker, not an automatic retry.

Physical occupancy is separate. A report does not mean that the worker is idle.
The runtime releases reported occupancy only after a fresh current-session SDK
idle observation with a complete empty live queue, or a proven exact turn end.
Pending SDK delivery and unavailable queue/status inspection keep it held.
History occupancyReleased is not turnEnded and must never be treated as a
synthetic end event. Reports before the trusted member/attempt thread binding
remain forbidden; do not infer caller authority from a prompt marker or ID.
Unknown unreported delivery is not automatically retried or completed by idle.

For decision.answer, a matching Stop option stops the chain, ignoring case and
surrounding whitespace for option selection only. Other nonempty free text
continues and is delivered to the worker unchanged. The original accepted text
is preserved, and a different later answer conflicts. Decision grant, source,
current round, artifact, and owning-manager authorization remain mandatory.

```json agent-teams attempt.report
{
  "teamId": "TEAM_ID",
  "attemptId": "OWN_ATTEMPT_ID",
  "result": {
    "outcome": "succeeded",
    "summary": "Implementation complete after pinned-snapshot review",
    "evidence": ["Actual review findings and check outputs"],
    "checks": [{"command": "pnpm test", "status": "passed"}],
    "artifact": {
      "kind": "sha",
      "value": "0123456789abcdef0123456789abcdef01234567",
      "resource": "/ENVIRONMENT_REPOSITORY_ROOT",
      "path": "src/feature.ts"
    }
  }
}
```

The artifact values above are schema examples, not evidence of a real commit or
successful host read. Outcome, evidence, and check results are placeholders too;
copy only facts observed for the actual work. Use the actual full 40- or 64-hex
Git commit SHA, the exact repository root discovered for the member's BB
environment, and a concrete repo-relative file path with forward slashes. Reject
absolute, drive, UNC, backslash, NUL, and dot or parent segments. The W4 boundary
validates and preserves Artifact.path only. At runtime, the adapter must bind the
full SHA and exact environment root, then prove the pinned read through the SDK
files.read API; W4 does not perform that verification.

A missing path is accepted only for legacy JSON compatibility and is not proof;
the runtime must block review without verified immutable evidence. Opaque
kind immutable references are unsupported as proof. Do not infer identity,
provenance, or a passing review from artifact value, resource, or path; if the
runtime cannot verify the pin, report the work as blocked, not approved. No live
BB read or immutable proof was performed for these examples.

Call the worker tool with command attempt.report and the JSON above as input.
The worker may also use task.get, events.list, decision.request, and message.send.
Use team.page only for taskDetail, attempts, or attemptDetail of an assigned task;
team.list, full team.get, and team-wide pages are unavailable to workers. The
server rechecks task and attempt ownership on every page.

```json agent-teams message.send
{
  "teamId": "TEAM_ID",
  "to": "captain",
  "text": "Please review the status of TASK_ID.",
  "requestKey": "captain-note-01"
}
```

`to: "captain"` is a reserved destination. A successful send request does not
prove receipt; delivery status is tracked separately and may remain
`delivery_unknown`. Do not infer arrival or change an attempt state from sending
a message.

Reviewers return verdict 'needs_decision' through 'attempt.report'; they must not
open a duplicate 'decision.request'. Other workers may request a decision only
when their role allows it.

For an outbox whose delivery status is uncertain, use the explicit reconciliation
resolution; never infer that an unobservable request was absent.

```json agent-teams task.reconcile
{
  "teamId": "TEAM_ID",
  "taskId": "TASK_ID",
  "resolution": "retry_check"
}
```

## Security limitations

- Project existence and project/environment paths are resolved through the BB
  SDK. The inspected SDK does not expose a per-user project ACL; do not claim
  this boundary proves one. Team ownership and project scope are checked in the
  service, but a separate host ACL must be supplied by BB if required.
- This plugin does not log bearer values. Do not assume host HTTP diagnostics,
  browser history, or caller-side RPC caches omit request/response secrets
  unless independently verified. Treat grant output as a one-time secret.
- No live BB session, external worker, network, or deployment is required to
  validate the examples; unit tests parse them against the strict command schema.
