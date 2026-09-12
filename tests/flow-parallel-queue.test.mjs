import assert from "node:assert/strict";
import test from "node:test";
import { createSerializedFlowExtensionCommand, SERIAL_FLOW_EXTENSION_ACTIONS } from "../bridge/flow-extension-command-queue.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("only the navigating captcha command is serialized per Extension profile", async () => {
  // refreshCaptcha NAVIGATES the shared Flow tab, so two at once would corrupt its state.
  assert.deepEqual(SERIAL_FLOW_EXTENSION_ACTIONS, ["refreshCaptcha"]);
  const firstDone = deferred();
  const started = [];
  const dispatch = async (_action, data) => {
    started.push(data.id);
    if (data.id === 1) await firstDone.promise;
    return { ok: true, id: data.id };
  };
  const command = createSerializedFlowExtensionCommand(dispatch);
  const first = command("refreshCaptcha", { id: 1 }, 1_000, "profile-a");
  const second = command("refreshCaptcha", { id: 2 }, 1_000, "profile-a");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [1]);
  firstDone.resolve();
  assert.deepEqual(await Promise.all([first, second]), [{ ok: true, id: 1 }, { ok: true, id: 2 }]);
  assert.deepEqual(started, [1, 2]);
});

test("minting and tab checks run in parallel across Flow runners", async () => {
  // This is the throughput fix: these two used to hold the same lock, so N concurrent
  // generations paid N x (tab work + mint) in series before any of them could submit.
  const gate = deferred();
  const started = [];
  const command = createSerializedFlowExtensionCommand(async (_action, data) => {
    started.push(data.id);
    await gate.promise;
    return data.id;
  });
  const jobs = [
    command("ensureFlowTab", { id: 1 }, 1_000, "profile-a"),
    command("mintCaptcha", { id: 2 }, 1_000, "profile-a"),
    command("mintCaptcha", { id: 3 }, 1_000, "profile-a"),
  ];
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [1, 2, 3], "all three must be in flight together");
  gate.resolve();
  assert.deepEqual(await Promise.all(jobs), [1, 2, 3]);
});

test("an aborted waiter does not break serialization for the next Flow runner", async () => {
  const firstDone = deferred();
  const started = [];
  const command = createSerializedFlowExtensionCommand(async (_action, data) => {
    started.push(data.id);
    if (data.id === 1) await firstDone.promise;
    return data.id;
  });
  const controller = new AbortController();
  const first = command("refreshCaptcha", { id: 1 }, 1_000, "profile-a");
  const cancelled = command("refreshCaptcha", { id: 2 }, 1_000, "profile-a", { signal: controller.signal });
  const third = command("refreshCaptcha", { id: 3 }, 1_000, "profile-a");
  controller.abort();
  await assert.rejects(cancelled, /Queue runner stopped/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [1]);
  firstDone.resolve();
  assert.equal(await first, 1);
  assert.equal(await third, 3);
  assert.deepEqual(started, [1, 3]);
});

test("non-tab Extension commands are not serialized", async () => {
  const gate = deferred();
  const started = [];
  const command = createSerializedFlowExtensionCommand(async (_action, data) => {
    started.push(data.id);
    await gate.promise;
    return data.id;
  });
  const first = command("status", { id: 1 }, 1_000, "profile-a");
  const second = command("status", { id: 2 }, 1_000, "profile-a");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [1, 2]);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
});
