# Google Flow ย้ายโดเมน — สรุปการแก้ (ใช้ซ้ำกับโปรเจกต์อื่นได้)

วันที่เจอ: 6 ก.ย. 2026 · แก้ใน Blue Viral Extension 0.15.3 → 0.17.0

---

## อาการ

1. สร้างภาพ/วิดีโอไม่ได้ ขึ้น `FLOW_CAPTCHA_FAILED` ที่ stage `captcha.mint`
2. Chrome เปิดแท็บ Google Flow เพิ่มขึ้นเรื่อย ๆ ไม่หยุด และไม่มีตัวไหนถูกปิด

**สองอาการนี้มาจากสาเหตุเดียวกัน**

---

## สาเหตุ

Google ย้ายหน้าเว็บ Flow จาก `labs.google/fx/tools/flow` ไป `https://flow.google.com/`

**API ไม่ได้เปลี่ยน** — ยืนยันแล้วว่า `aisandbox-pa.googleapis.com/v1`,
`labs.google/fx/api/trpc/*` และ `labs.google/fx/api/auth/session` ยังใช้ได้ปกติ
(สร้างภาพสำเร็จโดยไม่แตะ URL พวกนี้เลย)

ที่พังคือ **เราใช้หน้าเว็บเป็นแหล่งของ 2 อย่าง** แล้วหาหน้านั้นไม่เจอ:

```
หน้าเว็บ Flow ──┬──► session cookie (HttpOnly — JS อ่านไม่ได้ ต้องใช้ chrome.cookies)
                └──► reCAPTCHA token (ต้องปั๊มจากหน้าที่มี grecaptcha.enterprise)
                          ↓
                   Bridge ยิง API เอง (โดเมนเดิม ไม่เปลี่ยน)
```

โค้ดตามหาแท็บด้วย `url.includes("labs.google/fx")` พอหน้าจริงย้ายไป `flow.google.com`:

- **ตัวหาแท็บ** หาไม่เจอ → สร้างแท็บใหม่ทุกครั้งที่ถูกเรียก
- **ตัวปิดแท็บซ้ำ** ใช้ตัวกรองเดียวกัน → ไม่เคยปิดอะไรเลย
- **ตัวปั๊ม captcha** ยิง `executeScript` ใส่หน้าที่ไม่มี `grecaptcha` → `grecaptcha.enterprise not ready`

---

## จุดที่ต้องแก้ (เช็กลิสต์สำหรับโปรเจกต์อื่น)

ค้นด้วย `grep -rn "labs.google" <โปรเจกต์>` แล้วไล่ทีละจุด

### 1. manifest.json

```jsonc
"host_permissions": [ "https://labs.google/*", "https://flow.google.com/*", ... ]

"content_scripts": [{
  "matches": ["https://labs.google/*", "https://flow.google.com/*", ...]
}]
```

> `https://*.google.com/*` ครอบคลุม `flow.google.com` อยู่แล้วในทางเทคนิค
> แต่ประกาศตรง ๆ ชัดกว่าและกัน content script ไม่ทำงาน

### 2. URL หลักของ provider

```js
url: "https://flow.google.com/",              // เดิม labs.google/fx/tools/flow
patterns: ["https://labs.google/*", "https://flow.google.com/*"],
```

เปิดปลายทางตรง ๆ ดีกว่าให้ redirect เพราะระหว่าง redirect แท็บจะค้างอยู่บน URL
ที่ตัวกรองไม่รู้จักชั่วขณะหนึ่ง

### 3. รวมตัวตัดสิน "นี่คือแท็บ Flow" ให้เหลือฟังก์ชันเดียว

```js
function isFlowTabUrl(url) {
  const value = String(url || "");
  if (value.includes("accounts.google.com")) return false;   // หน้าล็อกอิน ห้ามปิด
  return value.includes("labs.google/fx") || value.startsWith("https://flow.google.com/");
}
```

**สำคัญ:** ให้ตัวหา ตัวใช้ซ้ำ และตัวปิด ใช้ฟังก์ชันนี้ตัวเดียวกัน
ถ้าแยกกันเขียน วันหนึ่งมันจะไม่ตรงกัน แล้วเกิดอาการ "สร้างใหม่ได้แต่ปิดไม่ได้"

### 4. กันหน้า /about (สำคัญมาก)

`flow.google.com/` จะเด้งไป `/about` เมื่อ Google ไม่ถือว่าล็อกอิน
หน้านี้เป็น**หน้าโฆษณา ไม่มี grecaptcha เลย** (ตรวจแล้ว: 0 script, 0 iframe)
ปั๊ม token บนหน้านี้ไม่มีทางสำเร็จ

```js
function isFlowMarketingUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    return parsed.hostname === "flow.google.com" && parsed.pathname.startsWith("/about");
  } catch { return false; }
}
```

เจอแล้วให้ `chrome.tabs.update(tabId, { url: FLOW_URL })` พากลับหน้าแอปก่อน
**อย่านับเป็นแท็บที่ใช้ได้**

### 5. cookie อ่านสองโดเมน

```js
const FLOW_COOKIE_DOMAINS = ["labs.google", "flow.google.com"];

const perDomain = await Promise.all(
  FLOW_COOKIE_DOMAINS.map((domain) => chrome.cookies.getAll({ domain }).catch(() => [])),
);
const rows = perDomain.flat();
```

session cookie ถูกตั้งที่โฮสต์ไหนก็ได้แล้วแต่ว่าล็อกอินผ่านหน้าไหน

### 6. รอ grecaptcha โหลด อย่ายอมแพ้ทันที

แอป Flow โหลด reCAPTCHA **แบบ lazy** แท็บที่เพิ่งเปิดยังไม่มี

```js
const deadline = Date.now() + 20_000;
while ((typeof grecaptcha === "undefined" || !grecaptcha.enterprise) && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 500));
}
if (typeof grecaptcha === "undefined" || !grecaptcha.enterprise) {
  return { token: null, error: `grecaptcha.enterprise not ready at ${location.href}` };
}
```

ใส่ `location.href` ในข้อความ error ด้วย — จะได้รู้ทันทีว่ามันไปยิงหน้าไหน

> **ฉีด `recaptcha/enterprise.js` เองไม่ได้** ทดสอบแล้วทั้งสองทาง:
> `script.src = "..."` → `This document requires 'TrustedScriptURL' assignment`
> สร้าง Trusted Types policy ผ่านแล้ว → CSP บล็อกการโหลดอยู่ดี
> **ทางเดียวคือรอให้แอปโหลดเอง**

### 7. ฝั่ง Bridge / server

```js
const FLOW_URL = "https://flow.google.com/";   // URL ที่ใช้ปลุก Chrome
```

**ไม่ต้องแตะ** `FLOW_API_BASE`, `FLOW_PROJECT_CREATE_URL`, `FLOW_SESSION_URL`
และ **ไม่ต้องแตะ** site key / captcha action — ของเดิมถูกอยู่แล้ว

---

## สิ่งที่ยืนยันแล้วว่า *ไม่* ต้องเปลี่ยน

| | ค่า |
|---|---|
| reCAPTCHA site key | `6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV` |
| action ภาพ | `IMAGE_GENERATION` |
| action วิดีโอ | `VIDEO_GENERATION` |
| API สร้างภาพ/วิดีโอ | `https://aisandbox-pa.googleapis.com/v1` |
| API สร้างโปรเจกต์ | `https://labs.google/fx/api/trpc/project.createProject` |
| API session | `https://labs.google/fx/api/auth/session` |
| image model (banana 2) | `NARWHAL` |

ตรวจจาก HAR ของ session จริง: request ทั้ง 97 รายการคืน 2xx ทั้งหมด
ไม่มี error/permission-denied สักตัว → พารามิเตอร์ captcha ไม่เคยผิด

---

## วิธีวินิจฉัยเรื่องแบบนี้ในโปรเจกต์อื่น

เรียงตามลำดับที่ควรทำ:

1. **ยิง API จริงก่อน อย่าอ่านโค้ดเดา** — เรียก endpoint ที่พังจริง ๆ ให้ได้ error code ก่อน
2. **ขุดหา error ดิบ** — ชั้นบนมักกลืนข้อความจริง เรียกคำสั่งชั้นล่างตรง ๆ
   (`FLOW_CAPTCHA_FAILED` ไม่บอกอะไร แต่ `grecaptcha.enterprise not ready` บอกทุกอย่าง)
3. **เปิดหน้าเว็บจริงมาตรวจ** — `typeof grecaptcha`, `document.querySelectorAll('script[src]')`
   เห็นทันทีว่ามีหรือไม่มี
4. **ใช้ HAR หาความจริงฝั่งเครือข่าย** — site key, action, endpoint, request ที่ fail
5. **แก้ทีละจุดแล้วเทสจริงทุกครั้ง** — อย่าแก้รวดเดียวหลายจุดแล้วเทสรอบเดียว

---

## กับดักที่เสียเวลาไปมาก (อย่าพลาดซ้ำ)

### 1. เวอร์ชันเดียวกันแต่โค้ดคนละตัว

สำเนา extension ใน portable build กับใน source **เป็น 0.15.4 เหมือนกัน** แต่โค้ดต่างกัน
ทำให้เข้าใจผิดหลายชั่วโมงว่าโค้ดใหม่ทำงานแล้ว ทั้งที่ Chrome โหลดตัวเก่า

> **กฎ: แก้ extension เมื่อไหร่ ต้องขยับเลข version ทุกครั้ง**
> เลขบน `chrome://extensions` เป็นทางเดียวที่บอกว่า Chrome โหลดตัวไหนอยู่

### 2. version ถูก pin ไว้หลายที่ ต้องขยับพร้อมกัน

```
Main Extension/manifest.json          → "version"
bridge/extension-registry.mjs         → EXPECTED_EXTENSION_VERSION
lib/client/local-bridge.ts            → BLUE_VIRAL_EXTENSION_VERSION
README ทั้งสองไฟล์
tests/project-runner-contract.test.mjs → มี 2 จุดเขียนเป็น regex escape จุด (`0\.15\.3`)
                                         การ replace ข้อความธรรมดาจะไม่โดน
```

ถ้า `local-bridge.ts` ไม่ตรง หน้าเว็บจะขึ้น **"Extension Offline"** ทั้งที่ทุกอย่างต่ออยู่

### 3. Chrome ไม่ auto-reload extension แบบ unpacked

แก้ไฟล์แล้วต้องกด **Reload** เอง ทุกครั้ง

### 4. installId เปลี่ยนทุกครั้งที่ reload

Bridge จำ installId เก่าแล้วไล่ปลุกตัวที่ตายไปแล้ว → เปิดแท็บใหม่ไม่หยุด
ต้อง remap id ที่ตายแล้วไปหาตัวที่เชื่อมต่ออยู่จริง

### 5. อย่ารัน Bridge ซ้อนกัน

เคยมี 2 process ฟังคนละพอร์ต ยิง wake กันคนละชุด อาการเพี้ยนหนักและหาสาเหตุยาก

---

## ผลลัพธ์หลังแก้

```
สร้างภาพ NARWHAL (banana 2) สำเร็จ
  mediaId : ee3f085c-e0ce-4329-809a-9b8c3c5aec71
  ขนาด    : 896 × 1200
  ไฟล์    : JPEG 656,929 bytes (magic ffd8ffe0)
  เวลา    : 3 นาที 22 วินาที
```

---

## แผนสำรองเผื่ออนาคต (ยังไม่จำเป็นตอนนี้)

หน้าเว็บใหม่คุยกับ backend ผ่าน Boq RPC ซึ่งเป็นคนละเส้นกับ API ที่เราใช้:

```http
POST https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute
     ?rpcids=jHPbke&source-path=/&bl=<build>&f.sid=<session>&hl=th&_reqid=<n>&rt=c
Content-Type: application/x-www-form-urlencoded;charset=UTF-8
X-Same-Domain: 1

f.req=[[["jHPbke","[\"projects/*\",[null,[\"<ชื่อห้อง>\"]],[null,22]]",null,"generic"]]]&at=<xsrf>
```

| rpcid | หน้าที่ |
|---|---|
| `jHPbke` | สร้างห้อง (คืน projectId) |
| `UpteDb` | ลิสต์ห้อง |
| `Zzl0ze` | รายละเอียดห้อง + รายการเสียง |
| `ngNC2` | config ของ tool (เห็น `narwhal_display`, `abra`) |

ต้องใช้ค่าจากในหน้าเว็บ 3 ตัว: `at` (XSRF), `f.sid`, `bl` (build id — เปลี่ยนทุกครั้งที่ Google deploy)
อ่านได้จาก `window.WIZ_global_data`: `SNlM0e`, `FdrFJe`, `cfb2h`

**หมายเหตุ:** เส้นนี้ **ไม่ใช้ reCAPTCHA เลย** ใช้ `at=` แทน

การถอด response ต้องระวัง — เป็น JSON ซ้อน JSON regex ที่ถูกคือ:

```js
/\["wrb\.fr","jHPbke","((?:\\.|[^"\\])*)"/s
```

ห้ามใช้ `(.*?)"` เพราะมันจะไปหยุดที่ `\"` ที่ถูก escape อยู่ข้างใน แล้ว `JSON.parse` พัง
