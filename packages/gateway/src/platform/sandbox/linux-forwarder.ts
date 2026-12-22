/**
 * The Linux per-host network path: everything `linux.ts` needs to start a child behind the
 * forwarder, and the only place that builds the outer `bwrap`'s argv.
 *
 *   wrapper (startForwardHost) <- unix socket -> outer bwrap -> launcher -> inner bwrap -> child
 *                                                                  \-> forwarder
 *
 * The outer view is a security boundary. The forwarder runs as the owner's uid, and a read-only bind
 * does not stop `connect` on a unix socket, so anything this view shows it can reach: the gateway's
 * own socket, whose `vault.get` has no consent gate, among them. So it binds a fixed short list plus
 * the paths the inner `bwrap` binds, which the child could reach anyway, and {@link
 * forwarderPathRefusal} refuses a policy that would widen it.
 */

export { createForwarderDir, ForwarderSocketPathError } from "./linux-forwarder/forwarder-dir.ts";
export { HELPER_IN_SANDBOX } from "./linux-forwarder/layout.ts";
export {
  innerResolvBind,
  renderHostsFile,
  renderResolvConf,
  resolvConfTarget,
} from "./linux-forwarder/name-files.ts";
export {
  buildForwarderArgv,
  type ForwarderArgvOpts,
  type ForwarderPathContext,
  forwarderPathRefusal,
  type RootLookup,
  rootDirFlags,
} from "./linux-forwarder/outer-view.ts";
export {
  type ForwarderSession,
  type ForwarderSessionOpts,
  openForwarderSession,
} from "./linux-forwarder/session.ts";
export {
  runForwarderStartProbe,
  type StartProbeOpts,
  type StartProbeResult,
} from "./linux-forwarder/start-probe.ts";
