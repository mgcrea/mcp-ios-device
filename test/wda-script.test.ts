import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { connectedDevice, propertiesOnlyDevice } from "#test/helpers";

const SCRIPT = fileURLToPath(new URL("../scripts/wda.sh", import.meta.url));

/**
 * Run `scripts/wda.sh run` against a fake `xcrun` that answers
 * `devicectl list devices` with `devices`, and a fake `xcodebuild` that prints
 * its arguments. Unless a test points WDA_DIR at a runner build there is none,
 * so a script that resolved a device stops at "no build found", and one that did
 * not stops earlier with its own reason.
 */
const runScript = async (
  devices: unknown[],
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; tmp: string }> => {
  const root = await mkdtemp(join(tmpdir(), "wda-script-"));
  const bin = join(root, "bin");
  const tmp = join(root, "tmp");
  await mkdir(bin);
  await mkdir(tmp);
  const fixture = join(root, "devices.json");
  await writeFile(fixture, JSON.stringify({ info: {}, result: { devices } }));
  const xcrun = join(bin, "xcrun");
  await writeFile(
    xcrun,
    [
      "#!/usr/bin/env bash",
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--json-output" ]; then cp "$FIXTURE" "$2"; fi',
      "  shift",
      "done",
    ].join("\n"),
  );
  await chmod(xcrun, 0o755);
  const xcodebuild = join(bin, "xcodebuild");
  await writeFile(xcodebuild, '#!/usr/bin/env bash\necho "xcodebuild $*"\n');
  await chmod(xcodebuild, 0o755);

  return new Promise((resolve) => {
    execFile(
      "bash",
      [SCRIPT, "run"],
      {
        env: {
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          HOME: root,
          TMPDIR: tmp,
          FIXTURE: fixture,
          NODE: process.execPath,
          WDA_DIR: join(root, "wda"),
          ...env,
        },
      },
      (_err, stdout, stderr) => resolve({ stdout, stderr, tmp }),
    );
  });
};

const simulator = {
  identifier: "F2E9340E-1121-4BA5-978D-E227626A01B0",
  connectionProperties: { pairingState: "paired", tunnelState: "connected" },
  deviceProperties: { name: "iPhone 18 Pro" },
  hardwareProperties: { platform: "iOS", reality: "simulated", udid: "F2E9340E" },
};

const watch = {
  identifier: "WATCH",
  connectionProperties: { tunnelState: "connected" },
  deviceProperties: { name: "Olivier's Watch" },
  hardwareProperties: { platform: "watchOS" },
};

// The script's own promise is that it and the server "can never disagree about
// which device" they mean. The server leaves out simulators and other
// platforms, and reads devicectl's `properties` dictionary before the
// deprecated blocks; the script has to as well.
describe("wda.sh device resolution", () => {
  it("ignores a booted simulator and a watch beside the one phone", async () => {
    const { stderr } = await runScript([connectedDevice, simulator, watch]);
    expect(stderr).not.toContain("Several devices");
    expect(stderr).toContain("no build found");
  });

  it("finds a device that carries only the `properties` dictionary", async () => {
    const { stderr } = await runScript([propertiesOnlyDevice]);
    expect(stderr).not.toContain("No connected device");
    expect(stderr).toContain("no build found");
  });

  it("finds a properties-only device by the UDID restart_wda pins", async () => {
    const { stderr } = await runScript([propertiesOnlyDevice], {
      IOS_DEVICE_ID: "00008150-000A43CE1447801C",
    });
    expect(stderr).toContain("no build found");
  });

  it("does not let a named simulator stand in for a device", async () => {
    const { stderr } = await runScript([connectedDevice, simulator], {
      IOS_DEVICE_ID: "iPhone 18 Pro",
    });
    expect(stderr).not.toContain("no build found");
  });
});

describe("wda.sh runner build", () => {
  // The file name carries the SDK version, so a rebuild under a new Xcode does
  // not replace the old one, and by name the old one comes first.
  it("runs the newest build, not the first by name", async () => {
    const wda = await mkdtemp(join(tmpdir(), "wda-build-"));
    const products = join(wda, ".build", "Build", "Products");
    await mkdir(products, { recursive: true });
    const old = join(products, "WebDriverAgentRunner_iphoneos26.5-arm64.xctestrun");
    const rebuilt = join(products, "WebDriverAgentRunner_iphoneos27.3-arm64.xctestrun");
    await writeFile(old, "");
    await writeFile(rebuilt, "");
    await utimes(old, new Date("2026-09-04"), new Date("2026-09-04"));

    const { stdout } = await runScript([connectedDevice], { WDA_DIR: wda });
    expect(stdout).toContain(`-xctestrun ${rebuilt}`);
  });
});

describe("wda.sh temp files", () => {
  // The server's own devicectl calls remove their temp directory in a
  // `finally`; the script left one behind in $TMPDIR on every setup, run and
  // status, including the runs that failed.
  it("leaves nothing in TMPDIR, whether it resolved a device or not", async () => {
    const found = await runScript([connectedDevice]);
    expect(await readdir(found.tmp)).toEqual([]);
    const missing = await runScript([]);
    expect(missing.stderr).toContain("No connected device");
    expect(await readdir(missing.tmp)).toEqual([]);
  });
});
