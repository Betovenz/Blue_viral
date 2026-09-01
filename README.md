# Blue Viral Beta — Unit 1

ระบบสร้าง Career Story แบบแนวตั้ง 9:16 โดยใช้ลำดับบังคับ:

1. สร้างหรือเลือกตัวละครหลักและบันทึก Character ID
2. สร้าง Storyboard ฉากละ 8 วินาทีจากตัวละครเดิม
3. เก็บ snapshot เข้า Queue Story ก่อนส่งไป Google Flow หรือ Grok

## เริ่มระบบ local

เปิดทั้งเว็บและ Local Bridge ด้วย:

```powershell
.\start-blue-viral.bat
```

หรือเปิดแยกสองหน้าต่าง:

```powershell
npm run dev
npm run dev:bridge
```

Production build/start on Windows uses the Cloudflare Workers preview runtime:

```powershell
npm run build
npm start
```

`npm start` serves the built artifact at `http://127.0.0.1:3000`. Run `npm run test:start` for an automated production startup/health smoke test that closes its own temporary process.

จากนั้นเปิด `http://localhost:3000` สำหรับ Blue Viral และโหลด Chrome extension แบบ unpacked จากโฟลเดอร์ `extension`.

ถ้าพอร์ต 3000 ถูกโปรแกรมอื่นใช้อยู่ ตั้งค่า environment variable `PORT` ก่อนรัน (เช่น `$env:PORT=3001`) — `npm run dev`, `npm start`, `bridge/server.mjs`, และ `start-blue-viral.bat` จะย้ายไปพอร์ตนั้นพร้อมกันทั้งหมดโดยอัตโนมัติ ไม่ต้องแก้โค้ด

หากเป็นการเปิดโปรเจกต์ครั้งแรก ให้สร้างฐานข้อมูล local ด้วย:

```powershell
npm run db:migrate:local
```

`npm run dev`, `npm start`, and `start-blue-viral.bat` apply pending committed D1 migrations automatically before serving the app. This includes `drizzle/0001_video_model_duration.sql`, `drizzle/0002_workable_morg.sql`, and the legacy-key migration `drizzle/0003_robust_norrin_radd.sql`; rerunning the startup path is safe when no migrations are pending.

**Run All** ยังเริ่มทุก Project แบบ Parallel เหมือนเดิม แต่ตอนนี้ stagger จังหวะเริ่มของแต่ละ runner ห่างกัน 8 วินาที (ปรับได้ด้วย `BLUE_VIRAL_RUNNER_START_STAGGER_MS`) เพื่อลดโอกาสที่ Google Flow มองว่า request ที่มาพร้อมกันเป็นบอทแล้วขึ้น `PUBLIC_ERROR_UNUSUAL_ACTIVITY`

## Extension bridge

Bridge ฟังเฉพาะ loopback `127.0.0.1` และเลือกพอร์ต 22222-22322 โดยหน้าเว็บกับ Extension ตรวจหา service/protocol ที่ตรงกัน การสร้างวิดีโอจาก Dashboard ถูกถอดออกทั้งหมดเพื่อรอการออกแบบใหม่ ส่วน Character Generate ยังคงเป็นเส้นทางแยก.

## API หลัก

- `POST /api/projects` — สร้าง Draft Project
- `POST /api/queue` — เก็บข้อมูลและ snapshot เข้าคิวเท่านั้น
- `GET /api/results` — อ่านผลลัพธ์เดิมที่มีอยู่สำหรับหน้า Results

ยังไม่มี API สำหรับ Run, Stop, Retry, prepare Storyboard หรือสร้างวิดีโอจาก Queue.

## TikTok Web post

หน้า `/tiktok-web` เลือก Final จาก Results หรืออัปโหลดวิดีโอเข้า Local Bridge แล้วจัด Queue สำหรับ TikTok Studio ได้ ค่าเริ่มต้นคือ `prepare` ซึ่งแนบคลิปและกรอก caption/hashtags แต่ไม่กด Post การเผยแพร่ทันทีและการตั้งเวลาต้องเลือกโหมดเอง กด Run Queue และยืนยันอีกครั้งในหน้าเว็บ

ระบบสแกนบัญชี TikTok จาก Extension แต่ละ Chrome profile และล็อก `installId` พร้อม public account identity ลงในทุก Queue job แบบ fail-closed มีการค้นหา/รีเฟรช/ลบ account cache, สร้าง caption/hashtags จาก Result metadata, Live Log และตัวเลือก AI-generated content / Content disclosure / Your brand / Branded content ตะกร้าสินค้าถูกปิดถาวรและไม่มีเส้นทางส่ง product data ไป Bridge หรือ Extension

หลังอัปเดตโค้ดส่วนนี้ ให้ restart Bridge และ Reload `Main Extension` สำหรับ Google Flow/TikTok พร้อม Load unpacked `Support Extension` สำหรับงาน TikTok Web ใน Chrome/โปรไฟล์อื่น.
