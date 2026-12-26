#!/usr/bin/env bash
# tmo and resource-lock behave: timeout kills the whole tree, locks are exclusive, expire, and are only released by their owner.
set -u
B="$(cd "$(dirname "$0")/../../lane-guard/bin" && pwd)"
export PI_LOCK_DIR="$(mktemp -d)"
pass=0; fail=0
ck() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got '$2' want '$3'"; fi; }
"$B/tmo" 1 sleep 5; ck "tmo timeout" $? 124
"$B/tmo" 5 sh -c 'exit 3'; ck "tmo exit code" $? 3
"$B/tmo" 5 true; ck "tmo ok" $? 0
"$B/tmo" 1 sh -c 'sleep 31 & sleep 31'; sleep 1.5; ck "tmo kills children" "$(pgrep -f 'sleep 31' | wc -l | tr -d ' ')" 0
"$B/tmo" x true 2>/dev/null; ck "tmo usage" $? 2
HERDR_PANE_ID=A "$B/resource-lock" acquire browser --ttl 30 >/dev/null; ck "acquire" $? 0
HERDR_PANE_ID=B "$B/resource-lock" acquire browser --wait 1 >/dev/null 2>&1; ck "busy for others" $? 75
HERDR_PANE_ID=B "$B/resource-lock" release browser >/dev/null; ck "others cannot release" $? 1
HERDR_PANE_ID=A "$B/resource-lock" release browser >/dev/null; ck "owner releases" $? 0
HERDR_PANE_ID=B "$B/resource-lock" acquire browser --wait 1 >/dev/null 2>&1; ck "free after release" $? 0
HERDR_PANE_ID=B "$B/resource-lock" release browser >/dev/null
HERDR_PANE_ID=A "$B/resource-lock" acquire short --ttl 1 >/dev/null; sleep 2
HERDR_PANE_ID=B "$B/resource-lock" acquire short --wait 1 >/dev/null 2>&1; ck "expired lock taken over" $? 0
HERDR_PANE_ID=A "$B/resource-lock" run r --ttl 30 -- sh -c 'exit 7' >/dev/null; ck "run passes exit code" $? 7
"$B/resource-lock" status r | grep -q free; ck "run releases" $? 0
"$B/resource-lock" acquire '../x' >/dev/null 2>&1; ck "bad name refused" $? 2
# many racers, exactly one wins
for i in 1 2 3 4 5 6; do ( HERDR_PANE_ID=R$i "$B/resource-lock" acquire race --wait 0 >/dev/null 2>&1 && echo w >>"$PI_LOCK_DIR/wins" ) & done; wait
ck "exactly one racer wins" "$(wc -l < "$PI_LOCK_DIR/wins" | tr -d ' ')" 1
# acquire must survive the calling shell exiting
( HERDR_PANE_ID=S "$B/resource-lock" acquire surv --ttl 30 >/dev/null ); HERDR_PANE_ID=T "$B/resource-lock" acquire surv --wait 0 >/dev/null 2>&1; ck "acquire outlives its shell" $? 75
rm -rf "$PI_LOCK_DIR"
echo "bin: $pass passed, $fail failed"; [ $fail -eq 0 ]
