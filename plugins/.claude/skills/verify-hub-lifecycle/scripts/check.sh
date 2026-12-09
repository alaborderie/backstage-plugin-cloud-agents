#!/usr/bin/env bash
# Model-checks HubLifecycle.tla with TLC and exits 1 when any property breaks.
#   check.sh                      every property in HubLifecycle.cfg; those in
#                                 known-findings must still break, the rest hold
#   check.sh NAME...              only these properties
#   check.sh --mutant ID [NAME]   the model with one code mutation (see SKILL.md)
#   check.sh --list-mutants
# Needs java (11 or later) on PATH. Downloads a pinned tla2tools.jar once.
# Exit codes: 0 every property holds, 1 a property breaks, 2 a tool or model error.
set -euo pipefail

TLA_VERSION=1.7.4
TLA_SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
TLA_URL=https://github.com/tlaplus/tlaplus/releases/download/v$TLA_VERSION/tla2tools.jar

skill=$(cd "$(dirname "$0")/.." && pwd)
model=$skill/HubLifecycle.tla
config=$skill/HubLifecycle.cfg
# Set only with no arguments: the properties known-findings expects to break.
known=
is_known() { [ -n "$known" ] && grep -qx "$1" <<<"$known"; }

# One mutant per line: ID|property it must break|sed edit of HubLifecycle.tla|the code edit it mirrors.
MUTANTS=$(
  cat <<'EOF'
wake-without-waiting|WakeOnlyWaitingHub|s/^WakeDecide == status\[Hub\] = "waiting" \/\\ pending # {}$/WakeDecide == pending # {}/|agents.ts wakeHub: drop `m.agent.status === 'waiting' &&` from the startRun decide
wake-without-events|WakeRunCarriesEvents|s/^WakeDecide == status\[Hub\] = "waiting" \/\\ pending # {}$/WakeDecide == status[Hub] = "waiting"/|agents.ts wakeHub: drop `(await this.store.listPendingWakes(m.tx, hubId)).length > 0` from the decide
message-while-busy|OneActiveRun|s/^Busy == {"queued", "absent"}/Busy == {"absent"}/|agents.ts message: drop the `busy(m.agent.status)` check under the lock
no-queued-on-start|WaitingHubIsIdle|s/^  \/\\ status' = \[status EXCEPT !\[Hub\] = "queued"\]$/  \/\\ UNCHANGED status/|agents.ts startRun: drop `await m.setStatus(runId, 'queued')` (hub runs)
stop-by-hub-wakes|NoSelfWake|s/^  \/\\ ~(s = "stopped" \/\\ byHub)$/  \/\\ TRUE/|agents.ts setStatus: drop `!(status === 'stopped' \&\& agent.stop_by_hub)` from the wake condition
end-ignores-wakes|HubEndsSettled|s/^  ELSE IF pending # {} THEN "waiting"$/  ELSE IF FALSE THEN "waiting"/|agents.ts hubStatusAfterRun: drop the `listPendingWakes(...).length` branch
end-ignores-children|HubEndsSettled|s/^  ELSE IF ActiveChild THEN "waiting"$/  ELSE IF FALSE THEN "waiting"/|agents.ts hubStatusAfterRun: drop the `hasActiveChild` branch
no-resume-hubs|WakeEventsDelivered|s/^  \/\\ timer' = \[timer EXCEPT !\[i\] = ResumeHubs\]$/  \/\\ timer' = [timer EXCEPT ![i] = FALSE]/|plugin.ts startup hook: drop `await agents.resumeHubs()`
EOF
)

die() {
  echo "check.sh: $*" >&2
  exit 2
}

ensure_jar() {
  command -v java >/dev/null || die "needs java (11 or later) on PATH"
  local dir=${XDG_CACHE_HOME:-$HOME/.cache}/tla
  jar=$dir/tla2tools-$TLA_VERSION.jar
  if [ -f "$jar" ] && echo "$TLA_SHA256  $jar" | sha256sum -c --quiet - >/dev/null 2>&1; then return; fi
  mkdir -p "$dir"
  curl -fsSL --retry 3 -o "$jar.part" "$TLA_URL" || die "could not download $TLA_URL"
  if ! echo "$TLA_SHA256  $jar.part" | sha256sum -c --quiet - >/dev/null 2>&1; then
    rm -f "$jar.part"
    die "the sha256 of the downloaded tla2tools.jar does not match"
  fi
  mv "$jar.part" "$jar"
}

# The names listed under INVARIANTS or PROPERTIES in HubLifecycle.cfg.
section() { awk -v s="$1" '$1 == s { on = 1; next } /^[A-Z_]+$/ { on = 0 } on && NF { print $1 }' "$config"; }

# TLC's trace, one line per step: the action, then the variables it changed.
summarize() {
  awk '
    function tidy(s) { gsub(/"/, "", s); gsub(/ :> /, "=", s); gsub(/ @@ /, ", ", s); return s }
    /^State [0-9]+: Stuttering/ { print "      then nothing more happens, forever"; next }
    /^Back to state [0-9]+/ { print "      then back to step " $4 ", forever"; next }
    /^State [0-9]+: / {
      n = $2; sub(":", "", n)
      action = $0; sub(/^State [0-9]+: </, "", action); sub(/ line .*$/, "", action); sub(/>$/, "", action)
      if (action == "Initial predicate") action = "start"
      changed = ""; inState = 1; next
    }
    inState && /^\/\\ / {
      line = $0; sub(/^\/\\ /, "", line)
      name = line; sub(/ = .*/, "", name)
      shown = n > 1 || name == "status" || name == "active"
      if (shown && prev[name] != line) changed = changed (changed ? "; " : "") tidy(line)
      prev[name] = line; next
    }
    inState && /^$/ { printf "  %2d. %-21s %s\n", n, action, changed; inState = 0 }
  '
}

# Runs TLC on the given properties of one kind until each one holds or broke.
# A broken property is reported, then left out of the next run, so a run that
# breaks one property still gives a verdict on all the others.
check_kind() {
  local spec=$1 kind=$2
  shift 2
  local left=("$@") verdict=0
  while [ ${#left[@]} -gt 0 ]; do
    local work
    work=$(mktemp -d)
    cp "$spec" "$work/HubLifecycle.tla"
    {
      sed -n '/^CONSTANTS/,/^$/p' "$config"
      echo "SPECIFICATION Spec"
      if [ "$kind" = INVARIANT ]; then echo "CONSTRAINT Bounded"; fi
      printf "$kind %s\n" "${left[@]}"
    } >"$work/check.cfg"
    # One worker gives each broken invariant its shortest path. Liveness
    # paths are not shortest anyway, so those runs use every core.
    local flags=(-workers 1)
    if [ "$kind" = PROPERTY ]; then flags=(-workers auto -lncheck final); fi
    local code=0
    (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC "${flags[@]}" -nowarning \
      -metadir "$work/states" -config check.cfg HubLifecycle.tla >"$work/tlc.out" 2>&1) || code=$?
    local broke
    broke=$(sed -n 's/^Error: Invariant \(.*\) is violated\.$/\1/p' "$work/tlc.out" | head -1)
    # TLC does not name the temporal property it found broken, so those run one at a time.
    if [ -z "$broke" ] && grep -q '^Error: Temporal properties were violated' "$work/tlc.out"; then
      broke=${left[0]}
    fi
    if [ "$code" -eq 0 ]; then
      local states
      states=$(grep -Eo '[0-9,]+ distinct states found' "$work/tlc.out" | tail -1 | cut -d' ' -f1)
      for p in "${left[@]}"; do
        if is_known "$p"; then
          echo "FIXED    $p now holds. If a fix landed, delete its line from known-findings so CI guards it."
          verdict=1
        else
          printf 'holds    %-21s (%s distinct states)\n' "$p" "$states"
        fi
      done
      rm -rf "$work"
      return "$verdict"
    fi
    if [ -z "$broke" ]; then
      printf 'ERROR    TLC exited %s on %s:\n' "$code" "${left[*]}"
      tail -20 "$work/tlc.out" | sed 's/^/  /'
      rm -rf "$work/states"
      return 2
    fi
    if is_known "$broke"; then
      printf 'known    %s (still breaks; see known-findings), path:\n' "$broke"
    else
      printf 'BREAKS   %s, path:\n' "$broke"
      verdict=1
    fi
    summarize <"$work/tlc.out"
    rm -rf "$work/states"
    echo "  TLC output: $work/tlc.out"
    local next=()
    for p in "${left[@]}"; do [ "$p" = "$broke" ] || next+=("$p"); done
    left=("${next[@]+"${next[@]}"}")
  done
  return "$verdict"
}

# Checks the named properties (all of HubLifecycle.cfg by default) on a spec.
check() {
  local spec=$1
  shift
  local invariants=() properties=() name
  local all_inv all_prop
  all_inv=$(section INVARIANTS)
  all_prop=$(section PROPERTIES)
  if [ $# -eq 0 ]; then
    local names
    mapfile -t names <<<"$all_inv"$'\n'"$all_prop"
    set -- "${names[@]}"
  fi
  for name in "$@"; do
    if grep -qx "$name" <<<"$all_inv"; then
      invariants+=("$name")
    elif grep -qx "$name" <<<"$all_prop"; then
      properties+=("$name")
    else
      die "no property $name in HubLifecycle.cfg"
    fi
  done
  local verdict=0 code
  if [ ${#invariants[@]} -gt 0 ]; then
    code=0
    check_kind "$spec" INVARIANT "${invariants[@]}" || code=$?
    [ "$code" -gt "$verdict" ] && verdict=$code
  fi
  for name in "${properties[@]+"${properties[@]}"}"; do
    code=0
    check_kind "$spec" PROPERTY "$name" || code=$?
    [ "$code" -gt "$verdict" ] && verdict=$code
  done
  return "$verdict"
}

case ${1:-} in
--list-mutants)
  awk -F'|' '{ printf "%-21s breaks %-20s %s\n", $1, $2, $4 }' <<<"$MUTANTS"
  ;;
--mutant)
  [ $# -ge 2 ] || die "--mutant needs an ID; see --list-mutants"
  entry=$(awk -F'|' -v id="$2" '$1 == id' <<<"$MUTANTS")
  [ -n "$entry" ] || die "no mutant $2; see --list-mutants"
  ensure_jar
  mutant=$(mktemp -d)/HubLifecycle.tla
  sed "$(cut -d'|' -f3 <<<"$entry")" "$model" >"$mutant"
  ! cmp -s "$model" "$mutant" || die "mutant $2 no longer applies: its edit matches nothing in HubLifecycle.tla"
  echo "mutant $2: $(cut -d'|' -f4 <<<"$entry")"
  target=$(cut -d'|' -f2 <<<"$entry")
  shift 2
  if [ $# -eq 0 ]; then set -- "$target"; fi
  check "$mutant" "$@"
  ;;
*)
  ensure_jar
  if [ $# -eq 0 ]; then
    known=$(awk '!/^#/ && NF { print $1 }' "$skill/known-findings")
    checked=$(section INVARIANTS; section PROPERTIES)
    for name in $known; do
      grep -qx "$name" <<<"$checked" || die "known-findings names $name, which HubLifecycle.cfg does not check"
    done
  fi
  check "$model" "$@"
  ;;
esac
