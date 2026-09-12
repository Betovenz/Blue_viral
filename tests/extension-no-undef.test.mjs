import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const run = promisify(execFile);

// The Extension is a Chrome service worker: nothing here imports it, `node --check` only proves it
// PARSES, and the project's main eslint config runs through typescript-eslint, which disables
// `no-undef`. So a helper that was deleted while its callers stayed behind passed every check and
// failed only at runtime - inside a catch that reported a generic message, which hid it for two
// shipped builds (`reviveFlowTabIfNeeded is not defined`). This test closes that gap.
test("Extension source references no undefined identifier", async () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  let result;
  try {
    result = await run(process.execPath, [
      "node_modules/eslint/bin/eslint.js",
      "--no-config-lookup",
      "--config", "eslint.undef.config.mjs",
      "Main Extension/src",
    ], { cwd, windowsHide: true });
  } catch (error) {
    assert.fail(`no-undef violations in Extension source:\n${error.stdout || error.message}`);
  }
  assert.equal(result.stdout.trim(), "", result.stdout);
});
