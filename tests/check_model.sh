#!/usr/bin/env bash
# The model of fw launches that come to a world and go (tests/model/Launches.tla), checked with TLC in every order its
# messages can take; then once without each of the world's rules, where TLC must find what that rule is for.
# Needs Java or Docker; downloads TLC once (2 MB, to ~/.cache/fw_sim). A minute or two.
#   tests/check_model.sh          as CI does
#   tests/check_model.sh --long   more launches and resets at once too: half an hour, 10 GB of disk
set -euo pipefail
cd "$(dirname "$0")/model"

TLC_VERSION=1.7.4
TLC_SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
JAVA_IMAGE=eclipse-temurin:21-jre
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/fw_sim"
JAR="$CACHE/tla2tools-$TLC_VERSION.jar"
WORKERS="${WORKERS:-$(($(nproc) / 2 + 1))}"

if [ ! -f "$JAR" ]; then
  mkdir -p "$CACHE"
  curl -fsSL -o "$JAR.part" "https://github.com/tlaplus/tlaplus/releases/download/v$TLC_VERSION/tla2tools.jar"
  mv "$JAR.part" "$JAR"
fi
echo "$TLC_SHA256  $JAR" | sha256sum --check --quiet

WORK="$(mktemp -d)"
NAME="fw_sim_model_$$"
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
cp Launches.tla "$WORK"

tlc() {
  local options=(-XX:+UseParallelGC -Xmx4g -cp)
  if command -v java >/dev/null 2>&1; then
    (cd "$WORK" && java "${options[@]}" "$JAR" tlc2.TLC -workers "$WORKERS" MC.tla)
  else
    docker run --rm --name "$NAME" --network none --user "$(id -u):$(id -g)" -v "$JAR:/tlc.jar:ro" -v "$WORK:/work" \
      -w /work "$JAVA_IMAGE" java "${options[@]}" /tlc.jar tlc2.TLC -workers "$WORKERS" MC.tla
  fi
}

# check <ok|fails> <what> <the rules> <each launch's robot> <a launch's boxes> <a person's resets> [modes, default both]
failed=0
check() {
  local modes='{"realtime", "lockstep"}'
  cat >"$WORK/MC.tla" <<TLA
---- MODULE MC ----
EXTENDS Launches
TheRules == $3
TheRobots == $4
TheModes == ${7:-$modes}
Alike == Permutations(Boxes)
====
TLA
  cat >"$WORK/MC.cfg" <<CFG
SPECIFICATION Spec
CONSTANTS
  Boxes = $5
  Robot <- TheRobots
  Steps = 2
  Resets = $6
  Rules <- TheRules
  Modes <- TheModes
SYMMETRY Alike
INVARIANTS NoStepIsMissed NobodyWaits BackAsOpened
PROPERTIES StrangersChangeNothing
CHECK_DEADLOCK FALSE
CFG
  tlc >"$WORK/out.txt" 2>&1 || true
  local found states
  states="$(grep -oE '[0-9,]+ distinct states' "$WORK/out.txt" | tail -1 || true)"
  if grep -q "No error has been found" "$WORK/out.txt"; then found=ok; else found=fails; fi
  if [ "$1" = "$found" ] && { [ "$found" = ok ] || grep -q "is violated" "$WORK/out.txt"; }; then
    echo "ok    $2: $([ "$found" = ok ] && echo "holds" || echo "TLC finds what goes wrong"), $states"
  else
    echo "FAIL  $2: expected it $1"
    grep -v "^Progress" "$WORK/out.txt" | tail -150
    failed=1
  fi
}

check ok "one launch of two boxes, a person resets" AllRules "<<1>>" "{a, b}" 1
check ok "two launches of two boxes, one after the other" AllRules "<<1, 1>>" "{a, b}" 0
check ok "two launches of one box, a person resets twice" AllRules "<<1, 1>>" "{a}" 2
check ok "beside a launch for a robot that is not there, a person resets" AllRules "<<1, 0>>" "{a}" 1
if [ "${1:-}" = "--long" ]; then
  check ok "beside another robot's launch" AllRules "<<1, 1, 2>>" "{a}" 0
  check ok "two launches of two boxes, a person resets" AllRules "<<1, 1>>" "{a, b}" 1
  check ok "beside another robot's launch, a person resets" AllRules "<<1, 1, 2>>" "{a}" 1
fi

without() { check fails "without '$1'" "AllRules \\ {\"$1\"}" "${@:2}"; }
without "hold in a reset" "<<1>>" "{a}" 1
without "forget by node" "<<1, 1>>" "{a, b}" 0
without "hold behind another" "<<1, 1>>" "{a, b}" 0
without "tell who came early" "<<1, 1>>" "{a}" 0
without "tell who came late" "<<1>>" "{a}" 1
without "from step 0" "<<1, 1>>" "{a}" 0
without "stand for a hello" "<<1, 1>>" "{a, b}" 0 '{"lockstep"}'
without "refuse first" "<<0>>" "{a}" 0
exit "$failed"
