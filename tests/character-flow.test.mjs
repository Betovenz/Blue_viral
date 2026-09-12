import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CharacterFlowError,
  __testing,
  connectFlowAccount,
  flowConnectionStatus,
  publicCharacterFlowError,
  runCharacterGenerate,
  selectFlowAccount,
} from "../bridge/character-flow.mjs";
import { setSecretProtectorForTests } from "../bridge/os-secret-store.mjs";
import {
  __testing as securityTesting,
  isAllowedExtensionOrigin,
} from "../bridge/security.mjs";

const originalAccountsFile = process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE;

async function fixture(accounts) {
  const root = await mkdtemp(path.join(os.tmpdir(), "blue-viral-character-flow-"));
  const accountsFile = path.join(root, "flow-accounts.json");
  await writeFile(accountsFile, JSON.stringify({ accounts }, null, 2));
  process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE = accountsFile;
  return {
    root,
    accountsFile,
    mediaDir: path.join(root, "media"),
    async cleanup() {
      if (originalAccountsFile === undefined) delete process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE;
      else process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE = originalAccountsFile;
      await rm(root, { recursive: true, force: true });
    },
  };
}

function generatedResponse({
  mediaId = "media-character-1",
  fifeUrl = "https://flow-content.google/image/result?Signature=secret-query",
} = {}) {
  return new Response(JSON.stringify({
    media: [{
      name: mediaId,
      image: {
        generatedImage: { fifeUrl, mediaId },
        dimensions: { width: 896, height: 1200 },
      },
    }],
  }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function outputResponse() {
  return new Response(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("fake-png"),
  ]), {
    status: 200,
    headers: { "content-type": "image/png" },
  });
}

function successfulExtension(actions) {
  return async (action) => {
    actions.push(action);
    if (action === "mintCaptcha") return { ok: true, token: "recaptcha-secret" };
    return { ok: true };
  };
}

test("no-ref sends an empty imageInputs array, forces 3:4, and returns a stable local result", async () => {
  const files = await fixture([{
    id: "flow-a",
    enabled: true,
    accessToken: "access-secret",
    cookie: "session-secret",
    mainProjectId: "main-project-must-not-be-used",
    characterProjectId: "character-project-a",
  }]);
  const actions = [];
  const requests = [];
  try {
    const fetchImpl = async (url, init = {}) => {
      requests.push({ url: String(url), init });
      if (String(url).includes("batchGenerateImages")) return generatedResponse();
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    const result = await runCharacterGenerate({
      provider: "google-flow",
      prompt: "Thai firefighter half-body portrait",
      aspectRatio: "3:4",
    }, {
      extensionCommand: successfulExtension(actions),
      mediaDir: files.mediaDir,
      mediaBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });

    assert.deepEqual(actions, ["ensureFlowTab", "mintCaptcha"]);
    const generate = requests.find((entry) => entry.url.includes("batchGenerateImages"));
    assert.ok(generate);
    assert.match(generate.url, /projects\/character-project-a\/flowMedia:batchGenerateImages$/);
    assert.doesNotMatch(generate.url, /main-project/);
    const body = JSON.parse(generate.init.body);
    assert.equal(body.requests[0].imageModelName, "NARWHAL");
    assert.equal(body.requests[0].imageAspectRatio, "IMAGE_ASPECT_RATIO_PORTRAIT_THREE_FOUR");
    assert.deepEqual(body.requests[0].imageInputs, []);
    assert.equal(result.outputUrl, "http://127.0.0.1:8787/media/character/character-media-character-1.png");
    assert.equal(result.mediaId, "media-character-1");
    assert.equal(result.width, 896);
    assert.equal(result.height, 1200);
  } finally {
    await files.cleanup();
  }
});

test("with-ref uploads first and sends the returned mediaId as a reference input", async () => {
  const files = await fixture([{
    id: "flow-b",
    accessToken: "access-secret",
    cookie: "session-secret",
    characterProjectId: "character-project-b",
  }]);
  const calls = [];
  try {
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/flow/uploadImage")) {
        return new Response(JSON.stringify({ media: { name: "uploaded-ref-media" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).includes("batchGenerateImages")) return generatedResponse();
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    await runCharacterGenerate({
      prompt: "Thai nurse waist-up portrait",
      referenceImageDataUrl: `data:image/png;base64,${Buffer.from("reference-bytes").toString("base64")}`,
    }, {
      extensionCommand: successfulExtension([]),
      mediaDir: files.mediaDir,
      mediaBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });

    assert.ok(calls[0].url.endsWith("/flow/uploadImage"));
    const uploadBody = JSON.parse(calls[0].init.body);
    assert.equal(uploadBody.clientContext.projectId, "character-project-b");
    assert.equal(Buffer.from(uploadBody.imageBytes, "base64").toString(), "reference-bytes");
    const generateBody = JSON.parse(calls.find((call) => call.url.includes("batchGenerateImages")).init.body);
    assert.deepEqual(generateBody.requests[0].imageInputs, [{
      imageInputType: "IMAGE_INPUT_TYPE_REFERENCE",
      name: "uploaded-ref-media",
    }]);
  } finally {
    await files.cleanup();
  }
});

test("missing character project creates and persists a dedicated id without replacing mainProjectId", async () => {
  const files = await fixture([{
    id: "flow-c",
    accessToken: "access-secret",
    cookie: "session-secret",
    mainProjectId: "main-project-c",
  }]);
  const urls = [];
  try {
    const fetchImpl = async (url) => {
      urls.push(String(url));
      if (String(url).includes("project.createProject")) {
        return new Response(JSON.stringify({ result: { data: { json: { projectId: "character-project-c" } } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).includes("batchGenerateImages")) return generatedResponse();
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    await runCharacterGenerate({ prompt: "Thai pilot chest-up portrait" }, {
      extensionCommand: successfulExtension([]),
      mediaDir: files.mediaDir,
      mediaBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });

    const saved = JSON.parse(await readFile(files.accountsFile, "utf8"));
    assert.equal(saved.accounts[0].mainProjectId, "main-project-c");
    assert.equal(saved.accounts[0].characterProjectId, "character-project-c");
    assert.ok(urls.some((url) => url.includes("/projects/character-project-c/flowMedia:batchGenerateImages")));
    assert.ok(!urls.some((url) => url.includes("/projects/main-project-c/")));
  } finally {
    await files.cleanup();
  }
});

test("unusual activity refreshes the Flow tab, mints a new token, and retries once", async () => {
  const files = await fixture([{
    id: "flow-d",
    accessToken: "access-secret",
    cookie: "session-secret",
    characterProjectId: "character-project-d",
  }]);
  const actions = [];
  let generateCount = 0;
  try {
    const fetchImpl = async (url) => {
      if (String(url).includes("batchGenerateImages")) {
        generateCount += 1;
        if (generateCount === 1) {
          return new Response("reCAPTCHA unusual activity", { status: 403 });
        }
        return generatedResponse();
      }
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    const result = await runCharacterGenerate({ prompt: "Thai teacher portrait" }, {
      extensionCommand: successfulExtension(actions),
      mediaDir: files.mediaDir,
      mediaBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });
    assert.equal(result.status, "completed");
    assert.equal(generateCount, 2);
    assert.deepEqual(actions, [
      "ensureFlowTab",
      "mintCaptcha",
      "refreshCaptcha",
      "mintCaptcha",
    ]);
  } finally {
    await files.cleanup();
  }
});

test("an incomplete batchGenerateImages response (fifeUrl/mediaId still missing) retries once without refreshing captcha", async () => {
  const files = await fixture([{
    id: "flow-e",
    accessToken: "access-secret",
    cookie: "session-secret",
    characterProjectId: "character-project-e",
  }]);
  const actions = [];
  let generateCount = 0;
  try {
    const fetchImpl = async (url) => {
      if (String(url).includes("batchGenerateImages")) {
        generateCount += 1;
        if (generateCount === 1) return new Response(JSON.stringify({ media: [{}] }), { status: 200 });
        return generatedResponse();
      }
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    const result = await runCharacterGenerate({ prompt: "Thai teacher portrait" }, {
      extensionCommand: successfulExtension(actions),
      mediaDir: files.mediaDir,
      mediaBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });
    assert.equal(result.status, "completed");
    assert.equal(generateCount, 2);
    assert.deepEqual(actions, [
      "ensureFlowTab",
      "mintCaptcha",
      "mintCaptcha",
    ]);
  } finally {
    await files.cleanup();
  }
});

test("a second consecutive failure still resends a third time before giving up", async () => {
  const files = await fixture([{
    id: "flow-f",
    accessToken: "access-secret",
    cookie: "session-secret",
    characterProjectId: "character-project-f",
  }]);
  const actions = [];
  let generateCount = 0;
  try {
    const fetchImpl = async (url) => {
      if (String(url).includes("batchGenerateImages")) {
        generateCount += 1;
        if (generateCount <= 2) return new Response(JSON.stringify({ media: [{}] }), { status: 200 });
        return generatedResponse();
      }
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    const result = await runCharacterGenerate({ prompt: "Thai teacher portrait" }, {
      extensionCommand: successfulExtension(actions),
      mediaDir: files.mediaDir,
      mediaBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });
    assert.equal(result.status, "completed");
    assert.equal(generateCount, 3);
  } finally {
    await files.cleanup();
  }
});

test("three consecutive failures give up and surface the error for a manual retry", async () => {
  const files = await fixture([{
    id: "flow-g",
    accessToken: "access-secret",
    cookie: "session-secret",
    characterProjectId: "character-project-g",
  }]);
  let generateCount = 0;
  try {
    const fetchImpl = async (url) => {
      if (String(url).includes("batchGenerateImages")) {
        generateCount += 1;
        return new Response(JSON.stringify({ media: [{}] }), { status: 200 });
      }
      throw new Error(`unexpected URL ${url}`);
    };
    await assert.rejects(
      () => runCharacterGenerate({ prompt: "Thai teacher portrait" }, {
        extensionCommand: successfulExtension([]),
        mediaDir: files.mediaDir,
        mediaBaseUrl: "http://127.0.0.1:8787",
        fetchImpl,
      }),
      (error) => {
        assert.ok(error instanceof CharacterFlowError);
        assert.equal(error.code, "FLOW_RESULT_INVALID");
        return true;
      },
    );
    assert.equal(generateCount, 3);
  } finally {
    await files.cleanup();
  }
});

test("public failures redact credentials, captcha, full prompt, base64, and signed URLs", async () => {
  const secrets = [
    "ya29.access-secret",
    "session-cookie-secret",
    "recaptcha-secret",
    "full prompt that must not leak",
    "Signature=signed-query-secret",
    "base64-secret",
  ];
  const exposed = publicCharacterFlowError(new Error(secrets.join("|")));
  const serialized = JSON.stringify(exposed);
  for (const secret of secrets) assert.doesNotMatch(serialized, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const known = publicCharacterFlowError(new CharacterFlowError(
    "FLOW_AUTH_EXPIRED",
    "การเชื่อมต่อ Flow หมดอายุ กรุณาเชื่อมต่อใหม่",
    { status: 401, stage: "image.generate", retryable: false },
  ));
  assert.deepEqual(known, {
    status: 401,
    body: {
      ok: false,
      error: {
        code: "FLOW_AUTH_EXPIRED",
        message: "การเชื่อมต่อ Flow หมดอายุ กรุณาเชื่อมต่อใหม่",
        stage: "image.generate",
        retryable: false,
      },
    },
  });
});

test("character flow has a strict extension allowlist and no Dashboard queue side effects", async () => {
  const source = await readFile(new URL("../bridge/server.mjs", import.meta.url), "utf8");
  const moduleSource = await readFile(new URL("../bridge/character-flow.mjs", import.meta.url), "utf8");
  assert.match(source, /\["ensureFlowTab", "mintCaptcha", "refreshCaptcha"\]\.includes\(action\)/);
  assert.doesNotMatch(moduleSource, /\/api\/(?:queue|runner|projects|autoplay)/);
  assert.doesNotMatch(moduleSource, /flow\.generateImage|flow\.generateVideo|blueviral\.generate/);
  assert.equal(__testing.FLOW_ASPECT, "IMAGE_ASPECT_RATIO_PORTRAIT_THREE_FOUR");
  assert.equal(__testing.FLOW_MODEL, "NARWHAL");
});

test("validation rejects wrong provider/aspect ratio before account or network work", () => {
  assert.throws(
    () => __testing.validateGenerateInput({ prompt: "x", provider: "grok" }),
    (error) => error.code === "VALIDATION_ERROR" && error.status === 400,
  );
  assert.throws(
    () => __testing.validateGenerateInput({ prompt: "x", aspectRatio: "9:16" }),
    (error) => error.code === "VALIDATION_ERROR" && error.status === 400,
  );
});

test("missing Flow connection uses the exact public message and neutral stage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "blue-viral-flow-offline-"));
  const old = process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE;
  process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE = path.join(root, "missing.json");
  try {
    await assert.rejects(
      () => selectFlowAccount(),
      (error) => {
        const failure = publicCharacterFlowError(error);
        assert.deepEqual(failure, {
          status: 503,
          body: {
            ok: false,
            error: {
              code: "FLOW_ACCOUNT_UNAVAILABLE",
              message: "Flow ยังไม่ได้เชื่อมต่อ",
              stage: "flow.connection",
              retryable: false,
            },
          },
        });
        return true;
      },
    );
    const [backend, client] = await Promise.all([
      readFile(new URL("../bridge/character-flow.mjs", import.meta.url), "utf8"),
      readFile(new URL("../lib/client/character-generation.ts", import.meta.url), "utf8"),
    ]);
    assert.doesNotMatch(backend, /account\.select|บัญชี Flow|Character Flow/);
    assert.doesNotMatch(client, /account\.select|บัญชี Flow|Character Flow/);
  } finally {
    if (old === undefined) delete process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE;
    else process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE = old;
    await rm(root, { recursive: true, force: true });
  }
});

test("parses the HAR response.content.text shape before reading fifeUrl and mediaId", async () => {
  const files = await fixture([{
    id: "flow-har",
    accessToken: "access-secret",
    cookie: "session-secret",
    characterProjectId: "character-project-har",
  }]);
  try {
    const inner = {
      media: [{
        name: "har-media-id",
        image: {
          generatedImage: {
            fifeUrl: "https://flow-content.google/image/har-media-id?Signature=masked",
            mediaId: "har-media-id",
          },
          dimensions: { width: 896, height: 1200 },
        },
      }],
    };
    const fetchImpl = async (url) => {
      if (String(url).includes("batchGenerateImages")) {
        return new Response(JSON.stringify({
          response: { content: { text: JSON.stringify(inner) } },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    const result = await runCharacterGenerate({ prompt: "Thai doctor portrait" }, {
      extensionCommand: successfulExtension([]),
      mediaDir: files.mediaDir,
      mediaBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });
    assert.equal(result.mediaId, "har-media-id");
    assert.equal(result.width, 896);
    assert.equal(result.height, 1200);
  } finally {
    await files.cleanup();
  }
});

test("WebSocket origin validation is fail-closed to the stable extension id", () => {
  const old = process.env.BLUE_VIRAL_EXTENSION_IDS;
  delete process.env.BLUE_VIRAL_EXTENSION_IDS;
  try {
    assert.equal(
      isAllowedExtensionOrigin(`chrome-extension://${securityTesting.DEFAULT_EXTENSION_ID}`),
      true,
    );
    assert.equal(
      isAllowedExtensionOrigin(`chrome-extension://${securityTesting.DEFAULT_TIKTOK_EXTENSION_ID}`),
      true,
    );
    assert.equal(
      isAllowedExtensionOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
      false,
    );
    assert.equal(isAllowedExtensionOrigin("chrome-extension://"), false);
    assert.equal(isAllowedExtensionOrigin(""), false);
    assert.equal(isAllowedExtensionOrigin(undefined), false);
  } finally {
    if (old === undefined) delete process.env.BLUE_VIRAL_EXTENSION_IDS;
    else process.env.BLUE_VIRAL_EXTENSION_IDS = old;
  }
});

test("manifest key deterministically matches the Bridge extension allowlist id", async () => {
  const manifest = JSON.parse(await readFile(new URL("../Main Extension/manifest.json", import.meta.url), "utf8"));
  const digest = createHash("sha256")
    .update(Buffer.from(manifest.key, "base64"))
    .digest("hex")
    .slice(0, 32);
  const extensionId = [...digest]
    .map((nibble) => String.fromCharCode(97 + Number.parseInt(nibble, 16)))
    .join("");
  assert.equal(extensionId, securityTesting.DEFAULT_EXTENSION_ID);
});

test("TikTok Sub manifest key deterministically matches its strict Bridge allowlist id", async () => {
  const manifest = JSON.parse(await readFile(new URL("../Support Extension/manifest.json", import.meta.url), "utf8"));
  const digest = createHash("sha256")
    .update(Buffer.from(manifest.key, "base64"))
    .digest("hex")
    .slice(0, 32);
  const extensionId = [...digest].map((char) => "abcdefghijklmnop"[Number.parseInt(char, 16)]).join("");
  assert.equal(extensionId, securityTesting.DEFAULT_TIKTOK_EXTENSION_ID);
});

test("Extension popup uses unambiguous Connected and Offline labels", async () => {
  const [popupHtml, popupScript] = await Promise.all([
    readFile(new URL("../Main Extension/src/popup/popup.html", import.meta.url), "utf8"),
    readFile(new URL("../Main Extension/src/popup/popup.js", import.meta.url), "utf8"),
  ]);
  assert.match(popupHtml, /Blue Viral Main Extension/);
  assert.match(popupHtml, /icons\/blue-viral-48\.png/);
  assert.match(popupScript, /connected \? "Connected" : "Offline"/);
  assert.match(popupScript, /Blue Viral Bridge not connected/);
  assert.doesNotMatch(popupScript, /Local app not found/);
});

test("Flow image URL validation rejects non-CDN, credentials, loopback, and insecure URLs", () => {
  assert.equal(
    __testing.validateFlowContentUrl("https://flow-content.google/image/id?Signature=masked").hostname,
    "flow-content.google",
  );
  for (const value of [
    "http://flow-content.google/image/id",
    "https://user:pass@flow-content.google/image/id",
    "https://127.0.0.1/image/id",
    "https://localhost/image/id",
    "https://flow-content.google.evil.example/image/id",
    "https://flow-content.google:444/image/id",
  ]) {
    assert.throws(
      () => __testing.validateFlowContentUrl(value),
      (error) => error.code === "FLOW_DOWNLOAD_FAILED",
    );
  }
});

test("download rejects redirects to unapproved hosts, oversized bodies, and non-images", async () => {
  async function expectDownloadFailure(outputResponder) {
    const files = await fixture([{
      id: "flow-download",
      accessToken: "access-secret",
      cookie: "session-secret",
      characterProjectId: "character-project-download",
    }]);
    const visited = [];
    try {
      await assert.rejects(
        () => runCharacterGenerate({ prompt: "Thai chef portrait" }, {
          extensionCommand: successfulExtension([]),
          mediaDir: files.mediaDir,
          mediaBaseUrl: "http://127.0.0.1:8787",
          fetchImpl: async (url) => {
            visited.push(String(url));
            if (String(url).includes("batchGenerateImages")) return generatedResponse();
            if (String(url).startsWith("https://flow-content.google/")) return outputResponder();
            throw new Error(`must not fetch ${url}`);
          },
        }),
        (error) => error.code === "FLOW_DOWNLOAD_FAILED",
      );
    } finally {
      await files.cleanup();
    }
    return visited;
  }

  const redirectVisited = await expectDownloadFailure(() =>
    new Response(null, {
      status: 302,
      headers: { location: "https://127.0.0.1/private" },
    }));
  assert.ok(!redirectVisited.some((url) => url.includes("127.0.0.1/private")));

  await expectDownloadFailure(() =>
    new Response(Buffer.from("small"), {
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-length": String(20 * 1024 * 1024 + 1),
      },
    }));

  await expectDownloadFailure(() =>
    new Response(Buffer.from("<html>not an image</html>"), {
      status: 200,
      headers: { "content-type": "text/html" },
    }));
});

test("concurrent character project creation is locked and preserves concurrent account edits", async () => {
  const files = await fixture([{
    id: "flow-race",
    accessToken: "access-secret",
    cookie: "session-secret",
    mainProjectId: "main-before",
  }]);
  let createCount = 0;
  try {
    const fetchImpl = async (url) => {
      if (String(url).includes("project.createProject")) {
        createCount += 1;
        const current = JSON.parse(await readFile(files.accountsFile, "utf8"));
        current.accounts[0].mainProjectId = "main-concurrent-edit";
        await writeFile(files.accountsFile, JSON.stringify(current, null, 2));
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new Response(JSON.stringify({ result: { data: { json: { projectId: "character-race-id" } } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).includes("batchGenerateImages")) return generatedResponse();
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    await Promise.all([
      runCharacterGenerate({ prompt: "portrait one" }, {
        extensionCommand: successfulExtension([]),
        mediaDir: files.mediaDir,
        mediaBaseUrl: "http://127.0.0.1:8787",
        fetchImpl,
      }),
      runCharacterGenerate({ prompt: "portrait two" }, {
        extensionCommand: successfulExtension([]),
        mediaDir: files.mediaDir,
        mediaBaseUrl: "http://127.0.0.1:8787",
        fetchImpl,
      }),
    ]);
    assert.equal(createCount, 1);
    const saved = JSON.parse(await readFile(files.accountsFile, "utf8"));
    assert.equal(saved.accounts[0].mainProjectId, "main-concurrent-edit");
    assert.equal(saved.accounts[0].characterProjectId, "character-race-id");
  } finally {
    await files.cleanup();
  }
});

test("Flow connect derives the exact NextAuth access_token and persists only a protected labs session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "blue-viral-flow-connect-"));
  const accountsFile = path.join(root, "flow-accounts.json");
  process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE = accountsFile;
  setSecretProtectorForTests({
    protect: async (value) => `test:${Buffer.from(value).toString("base64")}`,
    unprotect: async (value) => Buffer.from(value.slice(5), "base64").toString(),
  });
  const labs = [{
    name: "__Secure-next-auth.session-token",
    value: "labs-session-secret",
    domain: ".labs.google",
    path: "/",
  }];
  const google = [{
    name: "__Secure-1PSID",
    value: "sso-secret",
    domain: ".google.com",
    path: "/",
  }];
  const sessionCookies = [];
  try {
    const result = await connectFlowAccount({
      expectedInstallId: "install-profile-a",
      extensionCommand: async (action) => {
        assert.equal(action, "harvestLabs");
        return {
          ok: true,
          installId: "install-profile-a",
          cookie: JSON.stringify(labs),
          cookieInject: JSON.stringify(labs.concat(google)),
        };
      },
      fetchImpl: async (url, init) => {
        assert.equal(String(url), "https://labs.google/fx/api/auth/session");
        sessionCookies.push(init.headers.Cookie);
        return new Response(JSON.stringify({
          user: { email: "flow@example.test" },
          access_token: "derived-access-secret",
          expires: "2099-01-01T00:00:00.000Z",
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    assert.equal(result.accessToken, "derived-access-secret");
    assert.match(sessionCookies[0], /labs-session-secret/);
    assert.match(sessionCookies[0], /sso-secret/);

    const persisted = JSON.parse(await readFile(accountsFile, "utf8"));
    const serialized = JSON.stringify(persisted);
    assert.doesNotMatch(serialized, /derived-access-secret|labs-session-secret|sso-secret/);
    assert.ok(persisted.accounts[0].cookieProtected);
    assert.equal(persisted.accounts[0].installId, "install-profile-a");
    assert.equal(Object.hasOwn(persisted.accounts[0], "accessToken"), false);
    assert.equal(Object.hasOwn(persisted.accounts[0], "cookie"), false);

    const selected = await selectFlowAccount({
      extensionInstallId: "install-profile-a",
      fetchImpl: async () => new Response(JSON.stringify({
        user: { email: "flow@example.test" },
        access_token: "restart-token",
        expires: "2099-01-01T00:00:00.000Z",
      }), { status: 200 }),
    });
    assert.equal(selected.account.accessToken, "restart-token");
    assert.equal(selected.account.cookie, "__Secure-next-auth.session-token=labs-session-secret");
    assert.deepEqual(
      await flowConnectionStatus({ extensionConnected: true, extensionInstallId: "different-profile" }),
      { state: "needs_login", sessionState: "login_required", authenticated: false, accountCount: 0 },
    );
  } finally {
    setSecretProtectorForTests(null);
    if (originalAccountsFile === undefined) delete process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE;
    else process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE = originalAccountsFile;
    await rm(root, { recursive: true, force: true });
  }
});

test("Character Generate auto-bootstraps a missing account once without Dashboard side effects", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "blue-viral-flow-bootstrap-"));
  process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE = path.join(root, "missing-at-start.json");
  setSecretProtectorForTests({
    protect: async (value) => `test:${Buffer.from(value).toString("base64")}`,
    unprotect: async (value) => Buffer.from(value.slice(5), "base64").toString(),
  });
  let captureCount = 0;
  const urls = [];
  const labs = JSON.stringify([{
    name: "__Secure-next-auth.session-token",
    value: "fresh-session",
    domain: ".labs.google",
    path: "/",
  }]);
  try {
    const fetchImpl = async (url) => {
      urls.push(String(url));
      if (String(url).endsWith("/fx/api/auth/session")) {
        return new Response(JSON.stringify({
          user: { email: "bootstrap@example.test" },
          access_token: "fresh-access",
          expires: "2099-01-01T00:00:00.000Z",
        }), { status: 200 });
      }
      if (String(url).includes("project.createProject")) {
        return new Response(JSON.stringify({ result: { data: { json: { projectId: "character-bootstrap" } } } }), { status: 200 });
      }
      if (String(url).includes("batchGenerateImages")) return generatedResponse();
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    const result = await runCharacterGenerate({ prompt: "Thai architect portrait" }, {
      extensionInstallId: "install-bootstrap",
      extensionCommand: successfulExtension([]),
      refreshFlowSession: async () => {
        captureCount += 1;
        await connectFlowAccount({
          expectedInstallId: "install-bootstrap",
          extensionCommand: async () => ({
            ok: true,
            installId: "install-bootstrap",
            cookie: labs,
            cookieInject: labs,
          }),
          fetchImpl,
        });
      },
      mediaDir: path.join(root, "media"),
      mediaBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });
    assert.equal(result.status, "completed");
    assert.equal(captureCount, 1);
    assert.ok(!urls.some((url) => /\/api\/(?:queue|runner|projects|autoplay)/.test(url)));
  } finally {
    setSecretProtectorForTests(null);
    if (originalAccountsFile === undefined) delete process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE;
    else process.env.BLUE_VIRAL_FLOW_ACCOUNTS_FILE = originalAccountsFile;
    await rm(root, { recursive: true, force: true });
  }
});

test("extension Flow auth is cookie-source-of-truth with exact capture action and narrow cookie names", async () => {
  const [manifestText, protocol, background] = await Promise.all([
    readFile(new URL("../Main Extension/manifest.json", import.meta.url), "utf8"),
    readFile(new URL("../Main Extension/src/lib/protocol.js", import.meta.url), "utf8"),
    readFile(new URL("../Main Extension/src/background.js", import.meta.url), "utf8"),
  ]);
  const manifest = JSON.parse(manifestText);
  assert.ok(manifest.permissions.includes("cookies"));
  assert.ok(manifest.host_permissions.includes("https://labs.google/*"));
  assert.ok(manifest.host_permissions.includes("https://*.google.com/*"));
  assert.match(protocol, /HARVEST_LABS:\s*"harvestLabs"/);
  // Flow moved to flow.google.com, so the session cookie can be set on either host and both
  // are read. What this pins is unchanged: cookies are still the source of truth.
  assert.match(background, /FLOW_COOKIE_DOMAINS = \["labs\.google", "flow\.google\.com"\]/);
  assert.match(background, /chrome\.cookies\.getAll\(\{ domain \}\)/);
  assert.ok(JSON.parse(manifestText).host_permissions.includes("https://flow.google.com/*"));
  assert.match(background, /GOOGLE_SSO_COOKIES/);
  assert.match(background, /source:\s*"cookies"/);
  assert.doesNotMatch(background, /console\.(?:log|debug|info|warn|error)\([^)]*(?:cookie|token)/i);
});

test("expired stored Flow session is captured once and retried with the same extension profile", async () => {
  const oldLabs = "__Secure-next-auth.session-token=expired-session";
  const files = await fixture([{
    id: "flow-expired",
    enabled: true,
    authMode: "cookie",
    installId: "install-expired",
    cookieProtected: `test:${Buffer.from(oldLabs).toString("base64")}`,
    characterProjectId: "character-expired",
  }]);
  setSecretProtectorForTests({
    protect: async (value) => `test:${Buffer.from(value).toString("base64")}`,
    unprotect: async (value) => Buffer.from(value.slice(5), "base64").toString(),
  });
  let captureCount = 0;
  const freshLabs = JSON.stringify([{
    name: "__Secure-next-auth.session-token",
    value: "fresh-session",
    domain: ".labs.google",
    path: "/",
  }]);
  try {
    const fetchImpl = async (url, init = {}) => {
      if (String(url).endsWith("/fx/api/auth/session")) {
        if (String(init.headers.Cookie).includes("expired-session")) {
          return new Response("signed out", { status: 401 });
        }
        return new Response(JSON.stringify({
          user: { email: "expired@example.test" },
          access_token: "fresh-access",
          expires: "2099-01-01T00:00:00.000Z",
        }), { status: 200 });
      }
      if (String(url).includes("batchGenerateImages")) return generatedResponse();
      if (String(url).startsWith("https://flow-content.google/")) return outputResponse();
      throw new Error(`unexpected URL ${url}`);
    };
    const result = await runCharacterGenerate({ prompt: "Thai designer portrait" }, {
      extensionInstallId: "install-expired",
      extensionCommand: successfulExtension([]),
      refreshFlowSession: async () => {
        captureCount += 1;
        await connectFlowAccount({
          expectedInstallId: "install-expired",
          extensionCommand: async () => ({
            ok: true,
            installId: "install-expired",
            cookie: freshLabs,
            cookieInject: freshLabs,
          }),
          fetchImpl,
        });
      },
      mediaDir: files.mediaDir,
      mediaBaseUrl: "http://127.0.0.1:8787",
      fetchImpl,
    });
    assert.equal(result.status, "completed");
    assert.equal(captureCount, 1);
  } finally {
    setSecretProtectorForTests(null);
    await files.cleanup();
  }
});

test("Flow status and explicit connect distinguish Offline from Needs Login", async () => {
  assert.deepEqual(
    await flowConnectionStatus({ extensionConnected: false, extensionInstallId: "install-a" }),
    { state: "offline", sessionState: "offline", authenticated: false, accountCount: 0 },
  );
  await assert.rejects(
    () => connectFlowAccount({
      expectedInstallId: "install-a",
      extensionCommand: async () => ({
        ok: false,
        requiresLogin: true,
        installId: "install-a",
        cookie: "",
        cookieInject: "",
      }),
    }),
    (error) => error.code === "FLOW_LOGIN_REQUIRED"
      && error.message === "กรุณาเข้าสู่ระบบ Google Flow",
  );
});
