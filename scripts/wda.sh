#!/usr/bin/env bash
# Build, install and run WebDriverAgent — the half of mcp-ios-device that can see
# and touch the screen.
#
# WDA is an XCTest runner. Apple only lets XCTest drive another app's UI, which
# is why nothing else can do this, and why it has to be signed for your team and
# installed on the device once. Everything after that is plain HTTP on port 8100,
# reached over the tunnel CoreDevice already maintains — no iproxy, no usbmux, no
# Python, no Appium server.
#
#   scripts/wda.sh setup    clone + build + install the runner (once, ~5 minutes)
#   scripts/wda.sh run      start it and keep it running (leave this open)
#   scripts/wda.sh status   is it answering?
#
# Environment:
#   IOS_DEVICE_TEAM_ID   Apple Developer team, e.g. 75QE9PRT3V   (required for setup)
#   IOS_DEVICE_ID        CoreDevice identifier or UDID           (default: the only connected device)
#   NODE                 node binary to parse JSON with          (default: node off PATH)
#   WDA_DIR              checkout location                       (default: ~/.cache/mcp-ios-device/WebDriverAgent)
#   WDA_REF              git tag to pin                          (default: v16.15.3)
set -euo pipefail

WDA_DIR="${WDA_DIR:-$HOME/.cache/mcp-ios-device/WebDriverAgent}"
WDA_REF="${WDA_REF:-v16.15.3}"
DERIVED="${WDA_DIR}/.build"
PORT="${IOS_DEVICE_WDA_PORT:-8100}"
# Not always on PATH: a host that embeds its own runtime (Bastion runs the MCP
# server off the copy inside its bundle) leaves nothing called `node` to find,
# and every invocation below fails with "node: command not found".
NODE="${NODE:-node}"

die() { echo "error: $*" >&2; exit 1; }

# The device record, straight from devicectl's JSON — the same source the server
# uses, so the script and the server can never disagree about which device or
# which address they mean. That takes the server's rules too (`deviceFacts` and
# `listDevices` in src/client): `properties` before the deprecated `*Properties`
# blocks, and physical iOS devices only, since devicectl also lists a paired
# watch and, since Xcode 27, every simulator, a booted one as `connected`.
#
# A subshell body, so the trap that removes the temp directory is its own and
# fires on every way out, `die` and a failed devicectl included.
device_json() (
  local dir; dir="$(mktemp -d)"
  trap 'rm -rf "$dir"' EXIT
  local out="$dir/devices.json"
  xcrun devicectl list devices --quiet --json-output "$out" >/dev/null
  "$NODE" -e '
    const facts = (d) => {
      const p = d.properties ?? {};
      const hardware = { ...d.hardwareProperties, ...p.hardware };
      return {
        id: d.identifier,
        udid: hardware.udid,
        name: p.state?.name ?? d.deviceProperties?.name,
        platform: hardware.platform,
        reality: hardware.reality,
        tunnelState: p.connection?.state ?? d.connectionProperties?.tunnelState,
        address: p.connection?.tunnelIPAddressString ?? d.connectionProperties?.tunnelIPAddress,
      };
    };
    const devices = require(process.argv[1])
      .result.devices.map(facts)
      .filter((d) => d.platform === "iOS" && d.reality !== "simulated");
    const want = process.env.IOS_DEVICE_ID;
    const connected = devices.filter((d) => d.tunnelState === "connected");
    const match = want
      ? devices.find((d) => d.id === want || d.udid === want || d.name === want)
      : connected.length === 1 ? connected[0] : undefined;
    if (!match) {
      console.error(connected.length > 1
        ? "Several devices are connected. Set IOS_DEVICE_ID to one of: " + connected.map((d) => `${d.name} = ${d.id}`).join(", ")
        : "No connected device. Plug one in, unlock it, and trust this Mac.");
      process.exit(1);
    }
    console.log(JSON.stringify({ id: match.id, udid: match.udid, name: match.name, address: match.address }));
  ' "$out"
)

field() { "$NODE" -e 'const d=JSON.parse(process.argv[1]);process.stdout.write(String(d[process.argv[2]]??""))' "$1" "$2"; }

cmd_setup() {
  [ -n "${IOS_DEVICE_TEAM_ID:-}" ] || die "set IOS_DEVICE_TEAM_ID to your Apple Developer team id (e.g. 75QE9PRT3V)"
  local dev udid name
  dev="$(device_json)"; udid="$(field "$dev" udid)"; name="$(field "$dev" name)"
  echo "==> device: $name ($udid)"

  if [ ! -d "$WDA_DIR/.git" ]; then
    echo "==> cloning appium/WebDriverAgent $WDA_REF"
    mkdir -p "$(dirname "$WDA_DIR")"
    git clone --depth 1 --branch "$WDA_REF" https://github.com/appium/WebDriverAgent.git "$WDA_DIR"
  else
    echo "==> reusing $WDA_DIR"
    git -C "$WDA_DIR" fetch --depth 1 origin "refs/tags/$WDA_REF:refs/tags/$WDA_REF" 2>/dev/null || true
    git -C "$WDA_DIR" checkout -q "$WDA_REF"
  fi

  # A bundle id derived from the team keeps two developers' runners from
  # colliding on the same App ID, which is the usual cause of a provisioning
  # failure that reads like a signing bug.
  local bundle="com.${IOS_DEVICE_TEAM_ID}.WebDriverAgentRunner"
  echo "==> building and installing the runner (bundle $bundle)"
  xcodebuild build-for-testing \
    -project "$WDA_DIR/WebDriverAgent.xcodeproj" \
    -scheme WebDriverAgentRunner \
    -destination "id=$udid" \
    -derivedDataPath "$DERIVED" \
    -allowProvisioningUpdates \
    CODE_SIGN_STYLE=Automatic \
    DEVELOPMENT_TEAM="$IOS_DEVICE_TEAM_ID" \
    PRODUCT_BUNDLE_IDENTIFIER="$bundle"

  echo
  echo "Built. Now run: scripts/wda.sh run"
  echo "The first run puts an untrusted-developer prompt on the phone —"
  echo "  Settings > General > VPN & Device Management > trust your team, then run it again."
}

cmd_run() {
  local dev udid name xctestrun
  dev="$(device_json)"; udid="$(field "$dev" udid)"; name="$(field "$dev" name)"
  # Newest first: the name carries the SDK, so a rebuild under a new Xcode leaves
  # the old file beside it, where it sorts first by name.
  xctestrun="$(ls -t "$DERIVED"/Build/Products/WebDriverAgentRunner_iphoneos*.xctestrun 2>/dev/null | head -1 || true)"
  [ -n "$xctestrun" ] || die "no build found in $DERIVED — run \`scripts/wda.sh setup\` first"

  echo "==> starting WebDriverAgent on $name"
  echo "    it stays up for as long as this command runs; Ctrl-C stops it"
  # `test-without-building` is what keeps the runner alive: the XCTest session is
  # the process, so the HTTP server dies with it. There is no daemon mode.
  exec xcodebuild test-without-building \
    -xctestrun "$xctestrun" \
    -destination "id=$udid"
}

cmd_status() {
  local dev address name url
  dev="$(device_json)"; address="$(field "$dev" address)"; name="$(field "$dev" name)"
  [ -n "$address" ] || die "$name has no CoreDevice tunnel address — reconnect it, or open Xcode once"
  url="http://[${address}]:${PORT}/status"
  echo "==> $url"
  if curl -fsS --max-time 5 "$url"; then
    echo
  else
    echo "not answering — run \`scripts/wda.sh run\`" >&2
    exit 1
  fi
}

case "${1:-}" in
  setup) cmd_setup ;;
  run) cmd_run ;;
  status) cmd_status ;;
  *) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
