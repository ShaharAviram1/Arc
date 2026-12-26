#!/usr/bin/env bash
# Self-test of ios/scripts/testflight.sh's refusals, without Xcode, signing or
# any account: the script runs inside a throwaway git repo (with a local bare
# "origin") and a stub `xcodebuild` first on PATH that only records that it was
# called. Each refusal case must exit 2 with its message and must NOT reach the
# stub; the last case (every value valid) must reach it, with the archive
# command line it expects, print none of the fake key values, and log them
# only redacted.
# Run with `make ios-testflight-selftest`; CI's ios job runs it too.
# `$()` in single quotes is the xcconfig's literal `/$()/`, not an expansion.
# shellcheck disable=SC2016
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
src_repo="$(cd "$here/../.." && pwd -P)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/arc-testflight-selftest.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# The production origin as Base.xcconfig writes it (`/$()/` stands for `//`).
prod_url="$(sed -n -E 's#^ARC_BASE_URL[[:space:]]*=[[:space:]]*##p' "$src_repo/ios/Config/Base.xcconfig" | sed 's#\$()##g' | tail -1)"

# Fake values in the right shapes; not real identifiers.
TEAM="SELFTEST01"
KEY_ID="KEYSELF001"
ISSUER="00000000-0000-4000-8000-000000000000"

mkdir -p "$tmp/bin" "$tmp/keys"
key="$tmp/keys/AuthKey_selftest.p8"
echo "not a key" > "$key"
cat > "$tmp/bin/xcodebuild" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$tmp/xcodebuild-called"
echo "Command line invocation: xcodebuild \$*"   # as the real one logs it
echo "xcodebuild stub: not building" >&2
exit 3
EOF
chmod +x "$tmp/bin/xcodebuild"

# A minimal copy of the repo: the script and the xcconfigs, pushed to origin.
git init --quiet --bare "$tmp/origin.git"
work="$tmp/repo"
mkdir -p "$work/ios/scripts" "$work/ios/Config"
cp "$src_repo/ios/scripts/testflight.sh" "$work/ios/scripts/"
cp "$src_repo/ios/Config/Base.xcconfig" "$work/ios/Config/"
printf 'ios/Config/Local.xcconfig\nios/.testflight.env\nios/build/\n' > "$work/.gitignore"
git -C "$work" init --quiet -b main
git -C "$work" -c user.name=selftest -c user.email=selftest@invalid add -A
git -C "$work" -c user.name=selftest -c user.email=selftest@invalid commit --quiet -m init
git -C "$work" remote add origin "$tmp/origin.git"
git -C "$work" push --quiet origin main

write_local_files() {
  printf 'DEVELOPMENT_TEAM = %s\n' "$TEAM" > "$work/ios/Config/Local.xcconfig"
  printf 'ARC_ASC_KEY_ID=%s\nARC_ASC_ISSUER_ID=%s\nARC_ASC_KEY_PATH=%s\n' "$KEY_ID" "$ISSUER" "$key" \
    > "$work/ios/.testflight.env"
}

failures=0
# run_case NAME EXPECTED_EXIT EXPECTED_TEXT [env assignments...] -- [script args...]
run_case() {
  local name="$1" want_exit="$2" want_text="$3"; shift 3
  local envs=() args=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  args=("$@")
  rm -f "$tmp/xcodebuild-called"
  local out code=0
  out="$(cd "$work" && env -u ARC_ASC_KEY_ID -u ARC_ASC_ISSUER_ID -u ARC_ASC_KEY_PATH -u ARC_BASE_URL \
    PATH="$tmp/bin:$PATH" ${envs[@]+"${envs[@]}"} \
    bash ios/scripts/testflight.sh ${args[@]+"${args[@]}"} 2>&1)" || code=$?
  local ok=1
  [ "$code" = "$want_exit" ] || ok=0
  [[ "$out" == *"$want_text"* ]] || ok=0
  if [ "$want_exit" = 2 ] && [ -e "$tmp/xcodebuild-called" ]; then ok=0; fi
  for secret in "$TEAM" "$KEY_ID" "$ISSUER" "$key"; do
    [[ "$out" == *"$secret"* ]] && ok=0
  done
  if [ "$ok" = 1 ]; then
    echo "ok   $name (exit $code)"
  else
    echo "FAIL $name: exit $code (want $want_exit), output:"; printf '%s\n' "$out" | sed 's/^/     /'
    failures=$((failures + 1))
  fi
}

# --- Refusals before xcodebuild -------------------------------------------------
run_case "no local files at all" 2 "missing: DEVELOPMENT_TEAM"
write_local_files
printf 'ARC_ASC_ISSUER_ID=%s\nARC_ASC_KEY_PATH=%s\n' "$ISSUER" "$key" > "$work/ios/.testflight.env"
run_case "missing key id" 2 "missing: ARC_ASC_KEY_ID"
write_local_files
printf 'DEVELOPMENT_TEAM =\n' > "$work/ios/Config/Local.xcconfig"
run_case "empty team id" 2 "missing: DEVELOPMENT_TEAM"
write_local_files
run_case "malformed issuer id" 2 "ARC_ASC_ISSUER_ID is not" ARC_ASC_ISSUER_ID=not-a-uuid --
run_case "key path does not exist" 2 "not a readable file" ARC_ASC_KEY_PATH="$tmp/keys/nope.p8" --
cp "$key" "$work/ios/AuthKey_inrepo.p8"
echo "ios/AuthKey_inrepo.p8" >> "$work/.git/info/exclude"
run_case ".p8 inside the repo" 2 "inside the repository" ARC_ASC_KEY_PATH="$work/ios/AuthKey_inrepo.p8" --
run_case "configuration Debug" 2 "Release only" -- --configuration Debug
run_case "--upload with --dry-run" 2 "together" -- --upload --dry-run
run_case "--upload with --allow-dirty" 2 "dry run only" -- --upload --allow-dirty
run_case "localhost base URL in the environment" 2 "in the environment" ARC_BASE_URL=http://localhost:8000 --
printf 'DEVELOPMENT_TEAM = %s\nARC_BASE_URL = http:/$()/127.0.0.1:8000\n' "$TEAM" > "$work/ios/Config/Local.xcconfig"
run_case "localhost base URL in Local.xcconfig" 2 "overrides ARC_BASE_URL"
write_local_files
cp "$work/ios/Config/Base.xcconfig" "$tmp/Base.xcconfig.orig"
sed -i '' -E 's#^ARC_BASE_URL = .*#ARC_BASE_URL = http:/$()/localhost:8000#' "$work/ios/Config/Base.xcconfig"
git -C "$work" -c user.name=selftest -c user.email=selftest@invalid commit --quiet -am "localhost base"
git -C "$work" push --quiet origin main
run_case "Base.xcconfig itself on localhost (committed, pushed)" 2 "not a production https origin"
cp "$tmp/Base.xcconfig.orig" "$work/ios/Config/Base.xcconfig"
git -C "$work" -c user.name=selftest -c user.email=selftest@invalid commit --quiet -am "production base"
git -C "$work" push --quiet origin main
echo "// local edit" >> "$work/ios/Config/Base.xcconfig"
run_case "dirty working tree" 2 "working tree is dirty"
git -C "$work" -c user.name=selftest -c user.email=selftest@invalid commit --quiet -am "unpushed"
run_case "HEAD not on origin/main" 2 "not on origin/main"
run_case "HEAD not on origin/main, --upload" 2 "not on origin/main" -- --upload

# --- Every value valid: reaches xcodebuild (the stub), with the expected command -
git -C "$work" push --quiet origin main
run_case "valid dry run reaches xcodebuild" 1 "archive failed"
if [ -e "$tmp/xcodebuild-called" ] \
  && grep -qx archive "$tmp/xcodebuild-called" \
  && grep -qx Release "$tmp/xcodebuild-called" \
  && grep -qx 'generic/platform=iOS' "$tmp/xcodebuild-called" \
  && grep -qE '^CURRENT_PROJECT_VERSION=[0-9]{12}$' "$tmp/xcodebuild-called" \
  && grep -qxF "ARC_BASE_URL=$prod_url" "$tmp/xcodebuild-called" \
  && grep -qx -- -allowProvisioningUpdates "$tmp/xcodebuild-called"; then
  echo "ok   archive command line (archive, Release, generic iOS, timestamp build number, production URL)"
else
  echo "FAIL archive command line:"; sed 's/^/     /' "$tmp/xcodebuild-called" 2>/dev/null || echo "     (xcodebuild not called)"
  failures=$((failures + 1))
fi
leaked=0
for secret in "$TEAM" "$KEY_ID" "$ISSUER" "$key"; do
  if grep -rqF -- "$secret" "$work/ios/build/testflight"; then leaked=1; fi
done
if [ "$leaked" = 0 ] && grep -rqF '<redacted>' "$work/ios/build/testflight"; then
  echo "ok   xcodebuild's log has the key values redacted"
else
  echo "FAIL xcodebuild's log leaks a key value or was not redacted"; failures=$((failures + 1))
fi
echo "// local edit" >> "$work/ios/Config/Base.xcconfig"
run_case "dirty tree allowed for --dry-run --allow-dirty" 1 "-dirty" -- --dry-run --allow-dirty

if [ "$failures" -gt 0 ]; then
  echo "testflight self-test: $failures failure(s)"; exit 1
fi
echo "testflight self-test: all cases passed"
