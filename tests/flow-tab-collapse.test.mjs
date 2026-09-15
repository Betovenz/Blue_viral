import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const background = await readFile(new URL("../Main Extension/src/background.js", import.meta.url), "utf8");
const popupHtml = await readFile(new URL("../Main Extension/src/popup/popup.html", import.meta.url), "utf8");
const popupJs = await readFile(new URL("../Main Extension/src/popup/popup.js", import.meta.url), "utf8");

// The function runs against chrome.tabs, so it is lifted out of the service worker and given a
// fake one. That keeps the keep-vs-close decision under test without needing a browser.
function loadCollapse(tabs, removed) {
  const collapse = background.match(/async function collapseFlowTabsToNewest\(\)[\s\S]*?\n}/);
  const matcher = background.match(/function isFlowTabUrl\(url\)[\s\S]*?\n}/);
  assert.ok(collapse && matcher, "collapseFlowTabsToNewest and isFlowTabUrl must exist");
  const chrome = {
    tabs: {
      query: async () => tabs,
      remove: async (id) => { removed.push(id); },
    },
  };
  return new Function("chrome", `${matcher[0]}\nlet characterFlowTabId = null;\n${collapse[0]}\nreturn collapseFlowTabsToNewest;`)(chrome);
}

test("collapsing keeps the most recently used Flow tab and closes the rest", async () => {
  const removed = [];
  const collapse = loadCollapse([
    { id: 1, url: "https://flow.google.com/project/aaa", lastAccessed: 100 },
    { id: 2, url: "https://flow.google.com/", lastAccessed: 900 },
    { id: 3, url: "https://labs.google/fx/tools/flow", lastAccessed: 300 },
    // Not Flow tabs - these must be left alone.
    { id: 4, url: "https://grok.com/imagine", lastAccessed: 999 },
    { id: 5, url: "https://accounts.google.com/signin", lastAccessed: 950 },
    { id: 6, url: "https://www.tiktok.com/", lastAccessed: 800 },
  ], removed);
  const result = await collapse();
  assert.equal(result.found, 3);
  assert.equal(result.closed, 2);
  assert.equal(result.keptTabId, 2, "the newest Flow tab survives, not the first one found");
  assert.deepEqual([...removed].sort(), [1, 3]);
});

test("collapsing is a no-op with one Flow tab and with none", async () => {
  const single = [];
  assert.deepEqual(
    await loadCollapse([{ id: 9, url: "https://flow.google.com/", lastAccessed: 1 }], single)(),
    { found: 1, closed: 0, keptTabId: 9, keptUrl: "https://flow.google.com/" },
  );
  assert.deepEqual(single, []);

  const none = [];
  assert.deepEqual(await loadCollapse([{ id: 4, url: "https://grok.com/imagine", lastAccessed: 9 }], none)(),
    { found: 0, closed: 0, keptTabId: null });
  assert.deepEqual(none, []);
});

test("a tab that refuses to close is not counted as closed", async () => {
  // chrome.tabs.remove rejects for a tab that is already gone; the count has to stay honest
  // because the popup reports it straight to the operator.
  const collapse = background.match(/async function collapseFlowTabsToNewest\(\)[\s\S]*?\n}/)[0];
  const matcher = background.match(/function isFlowTabUrl\(url\)[\s\S]*?\n}/)[0];
  const chrome = {
    tabs: {
      query: async () => [
        { id: 1, url: "https://flow.google.com/", lastAccessed: 500 },
        { id: 2, url: "https://flow.google.com/project/x", lastAccessed: 100 },
        { id: 3, url: "https://labs.google/fx", lastAccessed: 50 },
      ],
      remove: async (id) => { if (id === 3) throw new Error("No tab with id: 3"); },
    },
  };
  const run = new Function("chrome", `${matcher}\nlet characterFlowTabId = null;\n${collapse}\nreturn collapseFlowTabsToNewest;`)(chrome);
  const result = await run();
  assert.equal(result.found, 3);
  assert.equal(result.closed, 1, "only the tab that actually closed counts");
});

test("the popup exposes the button and reports the outcome", () => {
  assert.match(popupHtml, /id="closeFlowTabs"/);
  assert.match(popupHtml, /id="closeFlowTabsResult"/);
  assert.match(popupJs, /blueviral\.popup\.closeStaleFlowTabs/);
  assert.match(background, /message\?\.type === POPUP_CLOSE_STALE_FLOW_TABS/);
  assert.match(background, /const POPUP_CLOSE_STALE_FLOW_TABS = "blueviral\.popup\.closeStaleFlowTabs";/);
});

test("every Flow tab resolve keeps exactly one Flow tab open, the Automate Tik way", async () => {
  const background = await readFile(new URL("../Main Extension/src/background.js", import.meta.url), "utf8");
  const ensure = background.slice(background.indexOf("async function ensureCharacterFlowTab("));
  const body = ensure.slice(0, ensure.indexOf("\nasync function focusTab"));
  // The tab already being driven wins and the rest close; with none, the newest survives.
  assert.ok(body.includes("await closeOtherFlowTabs(current.id);"));
  assert.ok(body.includes("const collapsed = await collapseFlowTabsToNewest();"));
  // A tab created for the job also closes any duplicate that appeared while it loaded.
  assert.ok(body.indexOf("const created = await creating;") < body.indexOf("await closeOtherFlowTabs(created.tabId);"));
  // The old "leave every Flow tab open" policy and its discovery helper are gone.
  assert.ok(!background.includes("deliberately LEFT OPEN"));
  assert.ok(!background.includes("async function findCharacterFlowTab("));
});

test("a signed-out profile is sent to labs.google/fx to sign in, and the Bridge waits for it", async () => {
  const background = await readFile(new URL("../Main Extension/src/background.js", import.meta.url), "utf8");
  const characterFlow = await readFile(new URL("../bridge/character-flow.mjs", import.meta.url), "utf8");
  const capture = background.slice(background.indexOf("async function captureFlowSession("), background.indexOf("async function captureGrokSession("));
  // flow.google.com never mints the labs.google session-token; /fx is where a login lands.
  assert.ok(background.includes('const LABS_CONNECT_URL = "https://labs.google/fx";'));
  assert.ok(capture.includes("url: `${LABS_CONNECT_URL}?connect=${Date.now()}`, active: true"));
  assert.ok(capture.includes("const deadline = Date.now() + LABS_SIGNIN_WAIT_MS;"));
  assert.ok(capture.includes("labsTabOpened: true,"));
  // The capture command's Bridge-side timeout outlasts the page load plus the sign-in wait.
  const call = characterFlow.slice(characterFlow.indexOf("captured = await extensionCommand("));
  assert.ok(call.slice(0, 200).includes("150_000"));
});
