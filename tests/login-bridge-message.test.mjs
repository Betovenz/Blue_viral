import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("login connection failure uses a Portable-safe user message", async () => {
  const source = await readFile(new URL("../lib/client/auth.ts", import.meta.url), "utf8");
  assert.match(source, /ระบบภายใน Blue Viral ยังไม่พร้อม/);
  assert.match(source, /ปิดโปรแกรมแล้วเปิดใหม่/);
  assert.doesNotMatch(source, /\.bat|electron|Local Bridge/i);
});
