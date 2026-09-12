import net from "node:net";

/**
 * Asks the OS for a port nothing is using, releases it, and returns the number.
 *
 * Every test that spawns the Bridge must use this rather than a hardcoded port. The Bridge scans
 * forward when its default port is busy, but that recovery is DISABLED as soon as
 * BLUE_VIRAL_BRIDGE_PORT is set (see listenBridge in bridge/server.mjs) - exactly what these tests
 * do. So a clash does not move the Bridge, it kills it, and the test then talks to whatever
 * unrelated server owns that port and reports its answer as a Bridge failure.
 *
 * That is not hypothetical: extension-lifecycle-soak sat on a fixed 18787 that another app on the
 * machine held, and its two tests failed with a stranger's "Unknown API route" for as long as that
 * app was running.
 *
 * There is a small race between releasing the port and the child binding it. In practice nothing
 * else claims an ephemeral port in that window, and it is far narrower than the certainty of a
 * fixed number colliding.
 */
export async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
