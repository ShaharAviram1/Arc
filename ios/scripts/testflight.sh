#!/usr/bin/env bash
# Build Arc for TestFlight on the build Mac, and upload it only when asked.
#
#   ios/scripts/testflight.sh                 # dry run: archive + export a local .ipa, upload nothing
#   ios/scripts/testflight.sh --dry-run --allow-dirty   # the same from a dirty tree / unpushed commit
#   ios/scripts/testflight.sh --upload        # archive, then upload to App Store Connect
#
# Run on the owner's word only (CLAUDE.md: TestFlight uploads run from the build
# Mac, never from CI). Nothing secret or personal comes from the repo:
#   ios/Config/Local.xcconfig  (gitignored)  DEVELOPMENT_TEAM = <team id>
#   ios/.testflight.env        (gitignored)  ARC_ASC_KEY_ID, ARC_ASC_ISSUER_ID,
#                                            ARC_ASC_KEY_PATH (a .p8 outside the repo)
# Each of the three ARC_ASC_* values may come from the environment instead;
# the environment wins. Copy the *.example files next to them to start.
#
# It refuses, before xcodebuild runs, when a value is missing or malformed, the
# .p8 is inside the repo, the tree is dirty or HEAD is not on origin/main
# (--allow-dirty lifts that for a dry run only), the base URL is not the
# production https origin of Base.xcconfig, or the configuration is not Release.
#
# Build number: CFBundleVersion = UTC YYYYMMDDHHMM, passed on the command line
# (CURRENT_PROJECT_VERSION=), so no tracked file changes. The marketing version
# is the project's. Output lands in ios/build/testflight/<build number>/
# (gitignored); xcodebuild's output goes to logs there with the key values
# redacted. The key id, issuer id, team id and key path are never printed.
set -euo pipefail

usage() {
  sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'
  echo "options: --dry-run (default) | --upload, --allow-dirty (dry run only), --configuration <name> (must be Release)"
}

refuse() {
  echo "testflight: refused: $*" >&2
  exit 2
}

say() { echo "testflight: $*"; }

# --- Arguments ---------------------------------------------------------------
mode=""
allow_dirty=0
configuration="Release"
while [ $# -gt 0 ]; do
  case "$1" in
    --upload) [ -z "$mode" ] || [ "$mode" = upload ] || refuse "--upload and --dry-run together"; mode=upload ;;
    --dry-run) [ -z "$mode" ] || [ "$mode" = dry-run ] || refuse "--upload and --dry-run together"; mode=dry-run ;;
    --allow-dirty) allow_dirty=1 ;;
    --configuration)
      [ $# -ge 2 ] || refuse "--configuration needs a value"
      configuration="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; refuse "unknown argument: $1" ;;
  esac
  shift
done
mode="${mode:-dry-run}"

[ "$configuration" = "Release" ] || refuse "configuration is '$configuration'; a TestFlight build is Release only"
if [ "$allow_dirty" = 1 ] && [ "$mode" = upload ]; then
  refuse "--allow-dirty is for a dry run only; an upload must be of a clean, pushed commit"
fi

# --- Paths ---------------------------------------------------------------------
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo="$(cd "$script_dir/../.." && pwd -P)"
ios="$repo/ios"
base_xcconfig="$ios/Config/Base.xcconfig"
local_xcconfig="$ios/Config/Local.xcconfig"
env_file="$ios/.testflight.env"

# Last `KEY = value` of an xcconfig, `//` comments dropped, `$()` (the project's
# trick for writing `//` in a URL) removed, whitespace trimmed.
xcconfig_value() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 0
  sed -n -E "s#^[[:space:]]*${key}[[:space:]]*=[[:space:]]*(.*)\$#\\1#p" "$file" \
    | sed -E 's#[[:space:]]+//.*$##; s#^//.*$##; s#\$\(\)##g; s#[[:space:]]+$##' \
    | tail -1
}

# --- Secrets: three API-key values from the environment or ios/.testflight.env --
read_env_file_value() {
  local key="$1" line k v
  [ -f "$env_file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"; v="${line#*=}"
    k="${k#export }"; k="${k//[[:space:]]/}"
    [ "$k" = "$key" ] || continue
    v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
    v="${v#\"}"; v="${v%\"}"; v="${v#\'}"; v="${v%\'}"
    printf '%s' "$v"
  done < "$env_file"
}

asc_key_id="${ARC_ASC_KEY_ID:-$(read_env_file_value ARC_ASC_KEY_ID)}"
asc_issuer_id="${ARC_ASC_ISSUER_ID:-$(read_env_file_value ARC_ASC_ISSUER_ID)}"
asc_key_path="${ARC_ASC_KEY_PATH:-$(read_env_file_value ARC_ASC_KEY_PATH)}"
case "$asc_key_path" in \~/*) asc_key_path="$HOME/${asc_key_path#\~/}" ;; esac
team_id="$(xcconfig_value "$local_xcconfig" DEVELOPMENT_TEAM)"

missing=()
[ -n "$team_id" ] || missing+=("DEVELOPMENT_TEAM (ios/Config/Local.xcconfig)")
[ -n "$asc_key_id" ] || missing+=("ARC_ASC_KEY_ID")
[ -n "$asc_issuer_id" ] || missing+=("ARC_ASC_ISSUER_ID")
[ -n "$asc_key_path" ] || missing+=("ARC_ASC_KEY_PATH")
if [ ${#missing[@]} -gt 0 ]; then
  refuse "missing: ${missing[*]} (see ios/Config/Local.xcconfig.example and ios/.testflight.env.example)"
fi
[[ "$team_id" =~ ^[A-Z0-9]{10}$ ]] || refuse "DEVELOPMENT_TEAM in ios/Config/Local.xcconfig is not a 10-character team id"
[[ "$asc_key_id" =~ ^[A-Z0-9]{10}$ ]] || refuse "ARC_ASC_KEY_ID is not a 10-character App Store Connect key id"
[[ "$asc_issuer_id" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] \
  || refuse "ARC_ASC_ISSUER_ID is not an issuer id (a UUID)"
[ -f "$asc_key_path" ] && [ -r "$asc_key_path" ] || refuse "ARC_ASC_KEY_PATH is not a readable file"
case "$asc_key_path" in *.p8) ;; *) refuse "ARC_ASC_KEY_PATH is not a .p8 file" ;; esac
key_real="$(cd "$(dirname "$asc_key_path")" && pwd -P)/$(basename "$asc_key_path")"
# This checkout, and the main checkout when this is a git worktree of it.
main_checkout="$(git -C "$repo" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')"
for root in "$repo" ${main_checkout:+"$(cd "$main_checkout" && pwd -P)"}; do
  case "$key_real" in
    "$root"/*) refuse "the .p8 key is inside the repository; keep it outside (e.g. ~/.appstoreconnect/private_keys/)" ;;
  esac
done

# --- Base URL: the production https origin from Base.xcconfig, nothing else ----
prod_url="$(xcconfig_value "$base_xcconfig" ARC_BASE_URL)"
is_production_origin() {
  local url="$1" host
  [[ "$url" =~ ^https://([A-Za-z0-9.-]+)/?$ ]] || return 1
  host="${BASH_REMATCH[1]}"
  case "$host" in
    localhost|*.localhost|*.local|127.*|0.0.0.0|10.*|192.168.*) return 1 ;;
  esac
  [[ "$host" == *.* ]]
}
is_production_origin "$prod_url" \
  || refuse "ARC_BASE_URL in ios/Config/Base.xcconfig ('$prod_url') is not a production https origin"
local_url="$(xcconfig_value "$local_xcconfig" ARC_BASE_URL)"
if [ -n "$local_url" ] && [ "$local_url" != "$prod_url" ]; then
  refuse "ios/Config/Local.xcconfig overrides ARC_BASE_URL ('$local_url'); a TestFlight build talks to $prod_url only"
fi
if [ -n "${ARC_BASE_URL:-}" ] && [ "$ARC_BASE_URL" != "$prod_url" ]; then
  refuse "ARC_BASE_URL is set to '$ARC_BASE_URL' in the environment; a TestFlight build talks to $prod_url only"
fi

# --- Git: a clean tree whose HEAD is on origin/main ----------------------------
cd "$repo"
commit="$(git rev-parse HEAD)"
if [ "$allow_dirty" = 1 ]; then
  if [ -n "$(git status --porcelain)" ]; then commit="$commit-dirty"; fi
else
  [ -z "$(git status --porcelain)" ] \
    || refuse "the working tree is dirty (git status); commit and push first, or --dry-run --allow-dirty"
  git fetch --quiet origin main || refuse "could not fetch origin/main to check HEAD is pushed"
  git merge-base --is-ancestor HEAD origin/main \
    || refuse "HEAD ($commit) is not on origin/main; an upload must be of a pushed, reviewed commit"
fi

# --- Build -----------------------------------------------------------------------
command -v xcodebuild >/dev/null || refuse "xcodebuild not found"
build_number="$(date -u +%Y%m%d%H%M)"
out="$ios/build/testflight/$build_number"
archive="$out/Arc.xcarchive"
mkdir -p "$out"

# xcodebuild echoes its own command line; keep the key values out of the logs.
redact() {
  ASC_A="$asc_key_id" ASC_B="$asc_issuer_id" ASC_C="$asc_key_path" ASC_D="$key_real" ASC_E="$team_id" \
    /usr/bin/perl -pe 'BEGIN { @s = sort { length($b) <=> length($a) } grep { length } @ENV{qw(ASC_A ASC_B ASC_C ASC_D ASC_E)} }
                      for my $s (@s) { s/\Q$s\E/<redacted>/g }'
}

auth=(-allowProvisioningUpdates
  -authenticationKeyPath "$key_real"
  -authenticationKeyID "$asc_key_id"
  -authenticationKeyIssuerID "$asc_issuer_id")

run_logged() {
  local name="$1"; shift
  local log="$out/$name.log"
  if ! "$@" 2>&1 | redact > "$log"; then
    echo "testflight: $name failed; errors (full log: $log):" >&2
    grep -E 'error:|\*\* .* FAILED \*\*' "$log" | head -40 >&2 || true
    exit 1
  fi
  grep -E '\*\* .* SUCCEEDED \*\*' "$log" | tail -1 || true
}

say "mode $mode, configuration $configuration, build $build_number, commit $commit"
say "archiving (log: $out/archive.log)"
run_logged archive xcodebuild -skipPackagePluginValidation archive \
  -project "$ios/Arc.xcodeproj" -scheme Arc -configuration "$configuration" \
  -destination 'generic/platform=iOS' \
  -archivePath "$archive" -derivedDataPath "$ios/build/DerivedData-TestFlight" \
  "${auth[@]}" \
  CODE_SIGN_STYLE=Automatic \
  CURRENT_PROJECT_VERSION="$build_number" \
  ARC_BASE_URL="$prod_url"

# --- Check what was built before anything leaves the Mac ------------------------
plist() { /usr/libexec/PlistBuddy -c "Print :$2" "$1" 2>/dev/null || true; }
app="$archive/Products/Applications/Arc.app"
widget="$app/PlugIns/ArcWidget.appex"
[ -d "$app" ] || refuse "the archive holds no Arc.app"
[ -d "$widget" ] || refuse "the archive's app holds no ArcWidget.appex"
bundle_id="$(plist "$app/Info.plist" CFBundleIdentifier)"
marketing="$(plist "$app/Info.plist" CFBundleShortVersionString)"
for bundle in "$app" "$widget"; do
  [ "$(plist "$bundle/Info.plist" CFBundleVersion)" = "$build_number" ] \
    || refuse "$(basename "$bundle") does not carry build number $build_number"
  [ "$(plist "$bundle/Info.plist" ArcBaseURL)" = "$prod_url" ] \
    || refuse "$(basename "$bundle") does not point at $prod_url"
  [ "$(plist "$bundle/Info.plist" CFBundleShortVersionString)" = "$marketing" ] \
    || refuse "$(basename "$bundle") has a different marketing version from the app"
done

cat > "$out/build-info.txt" <<EOF
commit=$commit
build_number=$build_number
marketing_version=$marketing
bundle_id=$bundle_id
base_url=$prod_url
configuration=$configuration
mode=$mode
built_at_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF

# --- Export: a local .ipa (dry run) or an upload --------------------------------
destination="export"
[ "$mode" = upload ] && destination=upload
export_options="$out/ExportOptions.plist"
cat > "$export_options" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>method</key>
	<string>app-store-connect</string>
	<key>destination</key>
	<string>$destination</string>
	<key>signingStyle</key>
	<string>automatic</string>
	<key>manageAppVersionAndBuildNumber</key>
	<false/>
	<key>uploadSymbols</key>
	<true/>
	<key>testFlightInternalTestingOnly</key>
	<true/>
</dict>
</plist>
EOF

say "exporting ($destination; log: $out/export.log)"
run_logged export xcodebuild -exportArchive \
  -archivePath "$archive" -exportPath "$out/export" \
  -exportOptionsPlist "$export_options" \
  "${auth[@]}"

echo
if [ "$mode" = upload ]; then
  say "UPLOADED to App Store Connect (internal TestFlight testing only):"
else
  ipa="$(find "$out/export" -maxdepth 1 -name '*.ipa' | head -1)"
  say "dry run: nothing uploaded. Local package: ${ipa:-<no .ipa found in $out/export>}"
  say "an upload (--upload) WOULD send:"
fi
say "  bundle id          $bundle_id"
say "  marketing version  $marketing"
say "  build number       $build_number"
say "  commit             $commit"
say "  server             $prod_url"
say "build info: $out/build-info.txt"
