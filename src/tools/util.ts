import { createArgs } from "@mgcrea/mcp-ios-core";
import type { ScreenNaming, ScreenToolsConfig } from "@mgcrea/mcp-ios-core";

import type { DeviceClient } from "#/client/device";
import { EMPTY_SCREENSHOT_REMEDY } from "#/client/screenshot";
import type { DeviceSummary } from "#/client/shape";
import type { ToolContext } from "#/tools/index";

export {
  compact,
  fail,
  ok,
  okImage,
  okText,
  toFailure,
  wrap,
  wrapResult,
} from "@mgcrea/mcp-ios-core";
export type { ImageContent, TextContent, ToolResult } from "@mgcrea/mcp-ios-core";

/**
 * How the shared tools name themselves and each other in this server.
 *
 * `copy.target` is written out rather than derived: "CoreDevice identifier" and
 * "hardware UDID" are the two spellings `devicectl` actually accepts, and
 * "connected" is the state that matters here. None of the three means anything
 * to a simulator, which is why the field exists.
 */
export const DEVICE_NAMING: ScreenNaming = {
  prefix: "ios_device",
  title: "iOS Device",
  noun: "device",
  envPrefix: "IOS_DEVICE",
  copy: {
    target:
      "Which device: its CoreDevice identifier, hardware UDID, or name as shown by " +
      "ios_device_list_devices. Omit it when only one device is connected — that is the normal " +
      "case, and IOS_DEVICE_ID pins it when it is not.",
  },
};

const args = createArgs(DEVICE_NAMING);

export const { bundleIdArg, confirmArg, detailArg, screenshotArg, settleArg, xArg, yArg } = args;

/** The device server has always called this `deviceArg`. */
export const deviceArg = args.targetArg;

/**
 * The shared screen and input tools, set up for a phone. One object for both
 * halves, so the tools that read the screen and the ones that drive it cannot
 * disagree about the buttons, the tree cap or the blank-capture remedy.
 */
export const deviceScreenConfig = (
  client: DeviceClient,
  ctx: ToolContext,
): ScreenToolsConfig<DeviceSummary> => ({
  host: client,
  naming: DEVICE_NAMING,
  maxTreeBytes: ctx.config.maxTreeBytes,
  capHint: "raise IOS_DEVICE_MAX_TREE_BYTES",
  // A simulator has no volume rocker worth pressing; a phone does.
  buttons: ["home", "volumeUp", "volumeDown"],
  emptyScreenshotRemedy: EMPTY_SCREENSHOT_REMEDY,
});
