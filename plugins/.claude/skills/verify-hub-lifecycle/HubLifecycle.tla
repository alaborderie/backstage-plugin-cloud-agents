---------------------------- MODULE HubLifecycle ----------------------------
(***************************************************************************)
(* The run lifecycle of a cloud-agents hub and its children, as            *)
(* plugins/cloud-agents-backend/src/agents.ts implements it.               *)
(*                                                                         *)
(* One action is one database transaction that holds the agent row lock    *)
(* (AgentService.mutate), or one step of an actor that runs outside a      *)
(* transaction: a wake timer, a follower, a request between two            *)
(* transactions, a backend restart. A child's wake event insert is atomic  *)
(* with every hub transaction because wake_events.hub_id references        *)
(* agents.id: Postgres takes a key-share lock on the hub row for it, which *)
(* the hub's SELECT ... FOR UPDATE excludes. SQLite runs one transaction   *)
(* at a time. The SKILL.md next to this file maps each action to its code. *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
  Hub,          \* the hub agent
  Children,     \* the task agents the hub may create
  Instances,    \* Backstage backend processes, each with its own wakeTimers
  RunOutcomes,  \* how a run can end (RUN_STATUS_OF_FINISH, outcomeOfExitCode)
  MaxRestarts,  \* bound on backend restarts
  MaxActs       \* bound on messages, replies and stops, from people or hub runs

Agents == {Hub} \cup Children
Terminal == {"succeeded", "failed", "stopped"}
WAKE_STATUSES == {"needs_input", "succeeded", "failed", "stopped"}
None == "none"

VARIABLES
  status,     \* agents.status; "queued" stands for queued and running, "absent" for a child not created yet
  active,     \* how many of the agent's runs have runs.status = 'running'
  stopReq,    \* agents.stop_requested
  stopByHub,  \* agents.stop_by_hub, for children
  pending,    \* children with a wake_events row for the hub whose run_id is null
  timer,      \* per instance: AgentService.wakeTimers holds a timer for the hub
  waking,     \* per instance: a wakeHub call passed its unlocked `status === 'waiting'` read
  creating,   \* per child: the instance whose createAgent inserted it and has not yet called startRun
  restarts,
  acts,       \* messages, replies and stops so far, to bound the model
  \* History variables, read only by the invariants below.
  selfWake,        \* a child stopped by its hub queued a wake event
  wokeNotWaiting,  \* a wake started a hub run while the hub was not waiting
  emptyWake,       \* a wake started a hub run that carries no wake event
  endedUnsettled   \* a hub run made the hub succeeded or failed with a wake queued or a child active

vars == <<status, active, stopReq, stopByHub, pending, timer, waking, creating,
          restarts, acts, selfWake, wokeNotWaiting, emptyWake, endedUnsettled>>

ActiveChild == \E c \in Children : status[c] \notin Terminal \cup {"absent"}

Init ==
  /\ status = [a \in Agents |-> IF a = Hub THEN "queued" ELSE "absent"]
  /\ active = [a \in Agents |-> IF a = Hub THEN 1 ELSE 0]   \* the hub's initial run
  /\ stopReq = [a \in Agents |-> FALSE]
  /\ stopByHub = [c \in Children |-> FALSE]
  /\ pending = {}
  /\ timer = [i \in Instances |-> FALSE]
  /\ waking = [i \in Instances |-> FALSE]
  /\ creating = [c \in Children |-> None]
  /\ restarts = 0
  /\ acts = 0
  /\ selfWake = FALSE /\ wokeNotWaiting = FALSE /\ emptyWake = FALSE /\ endedUnsettled = FALSE

---------------------------------------------------------------------------
(* Building blocks, each part of a transaction.                            *)

\* mutate's setStatus on a child: inserts a wake event, unless the status is
\* unchanged or it is a stop the hub requested.
WakeGuard(c, s, byHub) ==
  /\ s \in WAKE_STATUSES
  /\ s # status[c]
  /\ ~(s = "stopped" /\ byHub)

\* setStatus on a child, then scheduleWake(hub, hubWakeDelayMs) on instance i after the commit.
ChildSetStatus(c, s, byHub, i) ==
  /\ status' = [status EXCEPT ![c] = s]
  /\ IF WakeGuard(c, s, byHub)
       THEN /\ pending' = pending \cup {c}
            /\ timer' = [timer EXCEPT ![i] = TRUE]
       ELSE UNCHANGED <<pending, timer>>
  /\ selfWake' = (selfWake \/ (WakeGuard(c, s, byHub) /\ s = "stopped" /\ byHub))

\* startRun on the hub once decide allowed it: assignWakes takes every
\* pending wake, the stop flags reset, setStatus(runId, 'queued').
StartHubRun ==
  /\ active' = [active EXCEPT ![Hub] = @ + 1]
  /\ pending' = {}
  /\ stopReq' = [stopReq EXCEPT ![Hub] = FALSE]
  /\ status' = [status EXCEPT ![Hub] = "queued"]

\* startRun on a child once decide allowed it.
StartChildRun(c) ==
  /\ active' = [active EXCEPT ![c] = @ + 1]
  /\ stopReq' = [stopReq EXCEPT ![c] = FALSE]
  /\ stopByHub' = [stopByHub EXCEPT ![c] = FALSE]
  /\ status' = [status EXCEPT ![c] = "queued"]

\* hubStatusAfterRun.
HubWakesNow(o) == o \notin {"needs_input", "stopped"} /\ pending # {}
HubAfterRun(o) ==
  IF o \in {"needs_input", "stopped"} THEN o
  ELSE IF pending # {} THEN "waiting"
  ELSE IF ActiveChild THEN "waiting"
  ELSE o

---------------------------------------------------------------------------
(* Wakes: scheduleWake's timer, wakeHub, resumeHubs.                       *)

\* The setTimeout callback of scheduleWake calls wakeHub, which reads the hub
\* without a lock and returns unless it is waiting.
WakeTimerFires(i) ==
  /\ timer[i]
  /\ timer' = [timer EXCEPT ![i] = FALSE]
  /\ waking' = [waking EXCEPT ![i] = @ \/ status[Hub] = "waiting"]
  /\ UNCHANGED <<status, active, stopReq, stopByHub, pending, creating, 
                 restarts, acts, selfWake, wokeNotWaiting, emptyWake, endedUnsettled>>

\* wakeHub's startRun(hubId, 'child'): decide runs under the hub row lock.
WakeDecide == status[Hub] = "waiting" /\ pending # {}
WakeStartsRun(i) ==
  /\ waking[i]
  /\ waking' = [waking EXCEPT ![i] = FALSE]
  /\ IF WakeDecide
       THEN /\ StartHubRun
            /\ wokeNotWaiting' = (wokeNotWaiting \/ status[Hub] # "waiting")
            /\ emptyWake' = (emptyWake \/ pending = {})
       ELSE UNCHANGED <<status, active, stopReq, pending, wokeNotWaiting, emptyWake>>
  /\ UNCHANGED <<stopByHub, timer, creating, restarts, acts, selfWake, endedUnsettled>>

\* wakeHub: credentials.forRun throws MissingCredentialError, so a waiting hub fails.
WakeFindsNoCredential(i) ==
  /\ waking[i]
  /\ waking' = [waking EXCEPT ![i] = FALSE]
  /\ status' = IF status[Hub] = "waiting" THEN [status EXCEPT ![Hub] = "failed"] ELSE status
  /\ UNCHANGED <<active, stopReq, stopByHub, pending, timer, creating,
                 restarts, acts, selfWake, wokeNotWaiting, emptyWake, endedUnsettled>>

\* The process restarts: stopWakes and the lost in-flight requests drop every
\* in-memory timer and call; the startup hook then runs Followers.resumeAll
\* and resumeHubs, which schedules a wake for a waiting hub with wakes queued.
ResumeHubs == status[Hub] = "waiting" /\ pending # {}
Restart(i) ==
  /\ restarts < MaxRestarts
  /\ restarts' = restarts + 1
  /\ timer' = [timer EXCEPT ![i] = ResumeHubs]
  /\ waking' = [waking EXCEPT ![i] = FALSE]
  /\ creating' = [c \in Children |-> IF creating[c] = i THEN None ELSE creating[c]]
  /\ UNCHANGED <<status, active, stopReq, stopByHub, pending, acts,
                 selfWake, wokeNotWaiting, emptyWake, endedUnsettled>>

---------------------------------------------------------------------------
(* Runs end: the follower calls ingest (run.finished) or finishRun, then   *)
(* applyOutcome under the agent's lock. Any outcome can race a stop.       *)

HubRunEnds(o, i) ==
  /\ status' = [status EXCEPT ![Hub] = HubAfterRun(o)]
  /\ timer' = IF HubWakesNow(o) THEN [timer EXCEPT ![i] = TRUE] ELSE timer
  /\ endedUnsettled' = (endedUnsettled \/
       (HubAfterRun(o) \in {"succeeded", "failed"} /\ (pending # {} \/ ActiveChild)))
  /\ UNCHANGED <<pending, selfWake>>

RunEnds(a, o, i) ==
  /\ active[a] > 0
  /\ active' = [active EXCEPT ![a] = @ - 1]
  /\ IF a = Hub
       THEN HubRunEnds(o, i)
       ELSE /\ ChildSetStatus(a, o, stopByHub[a], i)
            /\ UNCHANGED endedUnsettled
  /\ UNCHANGED <<stopReq, stopByHub, waking, creating, restarts, acts,
                 wokeNotWaiting, emptyWake>>

---------------------------------------------------------------------------
(* Children: createAgent with a parent, from a hub run.                    *)

\* The insert, under the hub row lock; hubRunActor needs the hub run active.
HubCreatesChild(c, i) ==
  /\ status[c] = "absent"
  /\ active[Hub] > 0
  /\ ~stopReq[Hub] /\ status[Hub] \notin Terminal
  /\ status' = [status EXCEPT ![c] = "queued"]
  /\ creating' = [creating EXCEPT ![c] = i]
  /\ UNCHANGED <<active, stopReq, stopByHub, pending, timer, waking,
                 restarts, acts, selfWake, wokeNotWaiting, emptyWake, endedUnsettled>>

\* createAgent then calls startRun(child, 'initial'), a second transaction.
ChildFirstRun(c) ==
  /\ creating[c] # None
  /\ creating' = [creating EXCEPT ![c] = None]
  /\ IF status[c] = "queued" /\ ~stopReq[c]
       THEN StartChildRun(c)
       ELSE UNCHANGED <<status, active, stopReq, stopByHub>>
  /\ UNCHANGED <<pending, timer, waking, restarts, acts,
                 selfWake, wokeNotWaiting, emptyWake, endedUnsettled>>

---------------------------------------------------------------------------
(* Follow-up messages and replies: message() and replyOnce(), from the     *)
(* user or from the hub run's message_child and reply_child.               *)

Busy == {"queued", "absent"}   \* message(): queued or running is busy; "absent" has no row

StartRunOf(a) ==
  /\ acts < MaxActs
  /\ acts' = acts + 1
  /\ IF a = Hub
       THEN /\ StartHubRun /\ UNCHANGED stopByHub
       ELSE /\ StartChildRun(a) /\ UNCHANGED pending
  /\ UNCHANGED <<timer, waking, creating, restarts,
                 selfWake, wokeNotWaiting, emptyWake, endedUnsettled>>

SendMessage(a) ==
  /\ status[a] \notin Busy
  /\ StartRunOf(a)

\* The answer that completes the blocking questions of the last run.
Reply(a) ==
  /\ status[a] = "needs_input"
  /\ StartRunOf(a)

---------------------------------------------------------------------------
(* Stops: stopAgent.                                                       *)

\* The transaction under the agent's lock. A running run keeps its status
\* until the follower sees its Job deleted.
StopAgent(a, byHub, i) ==
  /\ status[a] \notin Terminal \cup {"absent"}
  /\ stopReq' = [stopReq EXCEPT ![a] = TRUE]
  /\ stopByHub' = IF a = Hub THEN stopByHub ELSE [stopByHub EXCEPT ![a] = byHub]
  /\ IF active[a] > 0
       THEN UNCHANGED <<status, pending, timer, selfWake>>
       ELSE IF a = Hub
         THEN /\ status' = [status EXCEPT ![Hub] = "stopped"]
              /\ UNCHANGED <<pending, timer, selfWake>>
         ELSE ChildSetStatus(a, "stopped", byHub, i)

\* POST /agents/:id/stop, or the stop-agent action, from the user.
UserStops(a, i) ==
  /\ acts < MaxActs
  /\ acts' = acts + 1
  /\ StopAgent(a, FALSE, i)
  /\ UNCHANGED <<active, waking, creating, restarts, wokeNotWaiting, emptyWake, endedUnsettled>>

\* stopAgent(child, true): stop_child from an active hub run, or the loop of
\* stopAgent(hub) after a stop of the hub (which runs on a terminal hub too).
\* The model lets the loop's stops come at any time after the hub's stop,
\* which allows more orders than the code.
HubStopsChild(c, i) ==
  /\ acts < MaxActs
  /\ acts' = acts + 1
  /\ active[Hub] > 0 \/ stopReq[Hub] \/ status[Hub] \in Terminal
  /\ StopAgent(c, TRUE, i)
  /\ UNCHANGED <<active, waking, creating, restarts,
                 wokeNotWaiting, emptyWake, endedUnsettled>>

\* The model's bound on messages, replies and stops is reached; with none
\* left, the backend can run out of steps, which is not a deadlock of the code.
BudgetSpent == acts = MaxActs /\ UNCHANGED vars

---------------------------------------------------------------------------

Next ==
  \/ \E i \in Instances :
       \/ WakeTimerFires(i) \/ WakeStartsRun(i) \/ WakeFindsNoCredential(i) \/ Restart(i)
  \/ \E a \in Agents, o \in RunOutcomes, i \in Instances : RunEnds(a, o, i)
  \/ \E c \in Children, i \in Instances :
       \/ HubCreatesChild(c, i) \/ HubStopsChild(c, i)
  \/ \E c \in Children : ChildFirstRun(c)
  \/ \E a \in Agents : SendMessage(a) \/ Reply(a)
  \/ \E a \in Agents, i \in Instances : UserStops(a, i)
  \/ BudgetSpent

\* Weak fairness only for what the backend does on its own: timers fire,
\* wakeHub finishes, every run ends (activeDeadlineSeconds and the follower,
\* which resumeAll restarts), and a request finishes its next transaction.
\* People and hub runs (messages, replies, stops, new children) are not fair.
Fairness ==
  /\ \A i \in Instances : WF_vars(WakeTimerFires(i)) /\ WF_vars(WakeStartsRun(i))
  /\ \A a \in Agents : WF_vars(\E o \in RunOutcomes, i \in Instances : RunEnds(a, o, i))
  /\ \A c \in Children : WF_vars(ChildFirstRun(c))

Spec == Init /\ [][Next]_vars /\ Fairness

\* Mutants can start a second run; keep the state space finite for them.
Bounded == \A a \in Agents : active[a] <= 2

---------------------------------------------------------------------------
(* Properties. SKILL.md states each in one sentence with its harm.         *)

OneActiveRun == \A a \in Agents : active[a] <= 1
RunMeansBusy == \A a \in Agents : active[a] > 0 => status[a] = "queued"
WaitingHubIsIdle == status[Hub] = "waiting" => active[Hub] = 0
WaitingHasReason == status[Hub] = "waiting" => (pending # {} \/ ActiveChild)
QueuedHasRun ==
  \A a \in Agents : status[a] = "queued" => (active[a] > 0 \/ (a \in Children /\ creating[a] # None))
NoSelfWake == ~selfWake
WakeOnlyWaitingHub == ~wokeNotWaiting
WakeRunCarriesEvents == ~emptyWake
HubEndsSettled == ~endedUnsettled

WakeEventsDelivered ==
  \A c \in Children :
    (c \in pending) ~> (c \notin pending \/ status[Hub] \in Terminal \cup {"needs_input"})
WaitingEnds ==
  (status[Hub] = "waiting") ~>
    (status[Hub] # "waiting" \/ \E c \in Children : status[c] = "needs_input")

=============================================================================
