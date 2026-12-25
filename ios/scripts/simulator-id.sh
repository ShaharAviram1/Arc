#!/usr/bin/env bash
# Print the UDID of an available iPhone simulator on the newest installed iOS
# runtime, so `make ios-test` and CI never hard-code a device name that a
# given Xcode or runner image may not have. Falls back to any available iOS
# device. Exits non-zero (with a message) when there is none.
set -euo pipefail

xcrun simctl list devices available --json | python3 -c '
import json, re, sys

devices = json.load(sys.stdin)["devices"]
candidates = []
for runtime, entries in devices.items():
    m = re.search(r"SimRuntime\.iOS-(\d+)-(\d+)(?:-(\d+))?$", runtime)
    if not m:
        continue  # watchOS, tvOS, visionOS, or a device-specific runtime
    version = tuple(int(p or 0) for p in m.groups())
    for d in entries:
        if d.get("isAvailable", True):
            is_iphone = d["name"].startswith("iPhone")
            candidates.append((version, is_iphone, d["name"], d["udid"]))

if not candidates:
    sys.exit("no available iOS simulator; install one with: xcodebuild -downloadPlatform iOS")
candidates.sort(key=lambda c: (c[0], c[1], c[2]), reverse=True)
version, _, name, udid = candidates[0]
print(f"using {name} (iOS {version[0]}.{version[1]}) {udid}", file=sys.stderr)
print(udid)
'
