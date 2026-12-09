---
name: verify-hub-lifecycle
description: Model-check the cloud-agents hub run lifecycle (wake events, wake timers, run start and end, stop, replies, follow-up messages, restarts) with TLA+ and TLC. Use after any change to the wake, run start or finish, stop, reply, or message logic in plugins/cloud-agents-backend/src/agents.ts, store.ts, or follower.ts, to the startup hook in plugin.ts, or to the wake_events table, and when a hub sleeps forever, runs twice, or misses a child's result.
---

# Verify the hub lifecycle

`HubLifecycle.tla` is a small model of how a hub, its children, their runs, and the hub's wake events change state. TLC checks every order of those changes within the bounds below. A pass covers the model, not the code: the model is only as true as the coverage record below.

All paths are relative to the repository root. The skill folder is `plugins/.claude/skills/verify-hub-lifecycle/`.

## Run

```sh
plugins/.claude/skills/verify-hub-lifecycle/scripts/check.sh            # every property (the CI mode), about 25 s
plugins/.claude/skills/verify-hub-lifecycle/scripts/check.sh NoSelfWake # one property, known finding or not
plugins/.claude/skills/verify-hub-lifecycle/scripts/check.sh --list-mutants
plugins/.claude/skills/verify-hub-lifecycle/scripts/check.sh --mutant no-resume-hubs
```

It needs `java` 11 or later on `PATH`. On its first run it downloads `tla2tools.jar` 1.7.4 into `${XDG_CACHE_HOME:-$HOME/.cache}/tla` and checks its sha256. It prints one line per property: `holds`, or `BREAKS` with the path that breaks it, one step per line: the action, then the variables it changed. With property names or `--mutant`, it exits 0 when every named property holds, 1 when one breaks, and 2 on a tool or model error. CI runs it with no arguments in the `check` job of `.github/workflows/plugins.yml`; that mode reads `known-findings` (below).

Invariants run together with one TLC worker, so each broken invariant gets its shortest path. After a break the script runs again without that invariant, so every property gets a verdict. Liveness properties run one at a time on every core.

## What it checks

| Property               | Rule                                                                                                            | Harm when it breaks                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `OneActiveRun`         | An agent has at most one run with `runs.status = 'running'`.                                                    | Two pods push to one branch, or two hub runs act on the same children.                 |
| `RunMeansBusy`         | An agent with a running run is `queued` or `running`.                                                           | `message()` decides "busy" from the status, so it would start another run.             |
| `WaitingHubIsIdle`     | A `waiting` hub has no running run.                                                                             | The UI shows the hub asleep while its pod acts, and a message starts a second run.     |
| `WaitingHasReason`     | A `waiting` hub has a wake event queued or a child that is not terminal (the docs' meaning of `waiting`).       | Nothing will ever wake the hub; it sleeps until a person notices.                      |
| `QueuedHasRun`         | A `queued` agent has a running run, or the request that created it is about to start one.                       | The agent never starts, refuses messages as busy, and keeps its hub waiting.           |
| `NoSelfWake`           | A child stopped by its hub queues no wake event for it.                                                         | The hub wakes for its own stop: a wasted run, and a loop when it stops children again. |
| `WakeOnlyWaitingHub`   | A wake starts a hub run only while the hub is `waiting`.                                                        | A wake restarts a stopped or finished hub, or starts a second run.                     |
| `WakeRunCarriesEvents` | A hub run started by a wake carries at least one wake event.                                                    | An empty hub run: a pod and a model call for nothing.                                  |
| `HubEndsSettled`       | A hub run makes the hub `succeeded` or `failed` only with no wake event queued and every child terminal.        | The hub ends before it reads its last child's result; that work is never followed up.  |
| `WakeEventsDelivered`  | Every queued wake event is taken by a hub run, unless the hub is terminal or waits on its user (`needs_input`). | A child's result or question never reaches its hub.                                    |
| `WaitingEnds`          | A `waiting` hub eventually wakes or ends, unless a child waits on an answer.                                    | Same as `WaitingHasReason`, also through a child that never starts.                    |

The liveness properties assume weak fairness only for what the backend does on its own: a wake timer fires, a `wakeHub` call finishes, every run ends (its Job's `activeDeadlineSeconds`, and `Followers.resumeAll` after a restart), and `createAgent` reaches its second transaction unless the process restarts. People and hub runs are not assumed to act: messages, replies, stops, and new children may never come.

## Findings at the sync commit

These are bugs in the code at 4a57415, not in the model; each path below is in the code's words.

`known-findings` lists, one line each, the properties these bugs break. With no arguments, `check.sh` is a ratchet: each property in `known-findings` must still break, and it prints `known` with its path; every other property must hold. It exits 1 on a `BREAKS` line, which is a new bug or a model error, and on a `FIXED` line, a known finding that now holds. When a fix lands and its property holds, delete that line from `known-findings` so CI guards the property from then on, and update this section. Never add a line to make CI pass on a new break.

1. **A hub sleeps forever after it stops its last working child** (`WaitingHasReason`, `WaitingEnds`). A hub run creates child C and C's run starts. The hub run calls `stop_child(C)`: `stopAgent(C, true)` sets `stop_by_hub` and deletes C's Job, and C stays `running` until its follower sees the pod end. The hub run ends `succeeded`: `hubStatusAfterRun` finds no wake queued, but `hasActiveChild` sees C running, so the hub becomes `waiting`. C's run then ends `stopped`, and `setStatus` queues no wake because `stop_by_hub` is set. Nothing wakes the hub: no timer, and `resumeHubs` lists only hubs with wakes queued. The same happens when a user stops a hub whose run reports `run.finished` `succeeded` before the stop loop reaches C (the shortest path TLC prints). The test "stops hub and children without waking it" in `hubs.test.ts` waits for the child to be stopped before it releases the hub run, so it never tries the other order.
2. **A restart between a child's insert and its first run leaves it queued forever** (`QueuedHasRun`, also on the `WaitingEnds` path). `createAgent` commits the agent row, then calls `startRun(id, 'initial')` in a second transaction. A restart between them leaves an agent `queued` with no run: `Followers.resumeAll` follows only running runs, and `message()` refuses a `queued` agent as busy. A user stop recovers it. Top-level agents have the same gap.
3. **A delayed first run can start a second concurrent run** (`OneActiveRun`, and `RunMeansBusy` after it). A hub run creates C, and before `createAgent` reaches `startRun(C, 'initial')`, C is stopped by its hub (no run yet, so C becomes `stopped`) and a message to C starts a run, which resets `stop_requested`. The initial `startRun`'s decide then sees `queued` and not `stop_requested`, and starts a second run. It needs two requests inside the gap between two transactions of one request, so it is rare, but nothing prevents it: the decide does not check that C has no run yet.

## The model

- One action is one transaction under the agent row lock (`AgentService.mutate`), or one step of an actor outside a transaction: a wake timer, a follower, a request between two transactions, a restart.
- A child's wake event insert is atomic with every hub transaction: `wake_events.hub_id` references `agents.id`, so Postgres takes a key-share lock on the hub row for the insert, which the hub transaction's `SELECT ... FOR UPDATE` excludes. SQLite runs one transaction at a time. If that foreign key goes, a hub run's end can read the wake events and the children at two different moments, and the model no longer describes the code.
- `queued` stands for `queued` and `running`; `run.started` changes nothing the properties read. A run outcome of `failed` acts like `succeeded` in every branch, so the check uses `succeeded`, `needs_input`, and `stopped`.
- Pending wake events are a set of children: two events of one child before a hub run are one element, and a hub run takes them all.
- `HubStopsChild` covers both `stop_child` from an active hub run and the loop of `stopAgent(hub)`. The model lets that loop's stops come at any time after the hub's stop, which allows more orders than the code.
- Replies and messages from a person and from a hub run's `reply_child` and `message_child` are one action each, allowed at any time the code allows them.

Bounds in `HubLifecycle.cfg`: one hub, two children, one backend instance, one restart, at most 3 messages, replies, and stops in all (`MaxActs`), 135,334 distinct states. The hub starts with its initial run active. With two instances (`Instances = {b1, b2}`, `MaxRestarts = 2`, `MaxActs = 2`, 389,527 states) the properties that hold with one instance also hold; that run takes about 90 s, so CI does not run it.

## Not covered

- The event stream, `seq` numbering, SSE replay, questions beyond "the answer that completes them starts a run", hub state, tokens, and credentials other than the wake's `MissingCredentialError`.
- Job creation and deletion in Kubernetes: a run is running until its follower ends it with any outcome. A failed `cluster.launch` is one of those ends.
- More than one hub, hubs of hubs (the code refuses them), the 10 s batching delay as time, and the order of wake events within a run.
- A crash inside `stopAgent(hub)`'s loop that leaves children unstopped. The model's over-approximation allows those stops later but never checks that they happen.

## Coverage record

Sync commit: 4a57415. The model describes these functions as they are at that commit.

| Action in the model      | Code                                                                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ChildSetStatus`         | `agents.ts` `mutate`: `setStatus`, `WAKE_STATUSES`, `store.insertWakeEvent`, then `scheduleWake` after the commit                                           |
| `StartHubRun`            | `agents.ts` `startRun` on a hub: `listPendingWakes`, `assignWakes`, stop flags reset, `setStatus(runId, 'queued')`                                          |
| `StartChildRun`          | `agents.ts` `startRun` on a task                                                                                                                            |
| `WakeTimerFires`         | `agents.ts` `scheduleWake` timer callback and the unlocked read at the top of `wakeHub`                                                                     |
| `WakeStartsRun`          | `agents.ts` `wakeHub`: `startRun(hubId, 'child', ...)` and its decide                                                                                       |
| `WakeFindsNoCredential`  | `agents.ts` `wakeHub`: the `MissingCredentialError` branch                                                                                                  |
| `Restart`                | `agents.ts` `stopWakes`, `resumeHubs`; `store.ts` `listWaitingHubsWithWakes`; `plugin.ts` startup and shutdown hooks                                        |
| `RunEnds`, `HubRunEnds`  | `agents.ts` `ingest` (`run.finished`), `finishRun`, `applyOutcome`, `hubStatusAfterRun`; `store.ts` `hasActiveChild`; `follower.ts` `loop`, `finishWithout` |
| `HubCreatesChild`        | `agents.ts` `createAgent` with a parent: the insert under the hub lock, after `hubRunActor`                                                                 |
| `ChildFirstRun`          | `agents.ts` `createAgent`: `startRun(row.id, 'initial', ...)`                                                                                               |
| `SendMessage`            | `agents.ts` `message`                                                                                                                                       |
| `Reply`                  | `agents.ts` `reply`, `replyOnce`                                                                                                                            |
| `StopAgent`, `UserStops` | `agents.ts` `stop`, `stopAgent`; `router.ts` `POST /agents/:id/stop`; `actions.ts` `stop-agent`                                                             |
| `HubStopsChild`          | `actions.ts` `stop-agent` with `byHub: actor.type === 'hub'`; the child loop of `stopAgent`                                                                 |

To see whether a change touches the model, run `git log --oneline 4a57415..HEAD -- plugins/cloud-agents-backend/src/agents.ts plugins/cloud-agents-backend/src/store.ts plugins/cloud-agents-backend/src/follower.ts plugins/cloud-agents-backend/src/plugin.ts plugins/cloud-agents-backend/src/actions.ts plugins/cloud-agents-backend/migrations` and read the diffs of the functions above. Move the sync commit forward only after you confirm that every row still describes the code at the new commit.

## Mutants

Each mutant is a one-line edit of `HubLifecycle.tla` that mirrors one edit of the code. `check.sh --mutant ID` applies it to a copy and checks the property it must break. Each one broke its property at the sync commit:

| ID                     | Code edit it mirrors                                                | Breaks                 |
| ---------------------- | ------------------------------------------------------------------- | ---------------------- |
| `wake-without-waiting` | `wakeHub`: drop `m.agent.status === 'waiting' &&` from the decide   | `WakeOnlyWaitingHub`   |
| `wake-without-events`  | `wakeHub`: drop `listPendingWakes(...).length > 0` from the decide  | `WakeRunCarriesEvents` |
| `message-while-busy`   | `message`: drop the `busy(m.agent.status)` check under the lock     | `OneActiveRun`         |
| `no-queued-on-start`   | `startRun`: drop `await m.setStatus(runId, 'queued')`               | `WaitingHubIsIdle`     |
| `stop-by-hub-wakes`    | `setStatus`: drop `!(status === 'stopped' && agent.stop_by_hub)`    | `NoSelfWake`           |
| `end-ignores-wakes`    | `hubStatusAfterRun`: drop the `listPendingWakes(...).length` branch | `HubEndsSettled`       |
| `end-ignores-children` | `hubStatusAfterRun`: drop the `hasActiveChild` branch               | `HubEndsSettled`       |
| `no-resume-hubs`       | `plugin.ts` startup hook: drop `await agents.resumeHubs()`          | `WakeEventsDelivered`  |

The properties in `known-findings` break on the model itself. If a fix makes one hold, add a mutant that undoes the fix.

## A real bug or a modeling error

When a property breaks:

1. Read the path. For a readable version, use the `/statechart` skill on `HubLifecycle.tla`. Its chart budget is 500 states, so give it a config of its own with `Children = {c1}`, `MaxActs = 1`, `MaxRestarts = 0` (313 states), and write a view that labels the hub's state and whether a child can still wake it.
2. Map each step to its row in the coverage record and check that the code allows that step in that state, in that order. Each action is one transaction, so two steps may interleave only where the code commits between them.
3. If a step cannot happen in the code, the model is wrong: fix the action, not the property, and say why in the action's comment.
4. If every step can happen, it is a real bug. Replay it as a test in `plugins/cloud-agents-backend/src/hubs.test.ts`, which holds and releases each run's pod with `kube.script`, `held()`, and `kube.release()`, so you can force the order. Report it with the path in the code's words. Do not weaken the property or the bounds to make the check pass.

## When the code changes on purpose

Change the action that mirrors the changed code, keep every property, rerun `check.sh`, then run each mutant. A mutant whose edit no longer applies exits 2 with "no longer applies"; update its `sed` line in `check.sh` to the new text of the guard it removes. Update the coverage record and the findings, and move the sync commit.
