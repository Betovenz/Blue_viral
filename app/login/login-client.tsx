"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Eye, EyeOff, Lock, LoaderCircle, User, LogIn } from "lucide-react";
import { login } from "../../lib/client/auth";
import styles from "./login.module.css";

export default function LoginClient() {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!username.trim()) { setError("กรอกชื่อผู้ใช้ก่อน"); return; }
    if (!password) { setError("กรอกรหัสผ่านก่อน"); return; }
    setError("");
    setSubmitting(true);
    const result = await login(username.trim(), password);
    setSubmitting(false);
    if (!result.ok) { setError(result.error); return; }
    router.push("/");
  }

  return (
    <div className={styles.stage}>
      <div className={styles.brandPanel}>
        <div className={styles.glowA} />
        <div className={styles.glowB} />
        <div className={styles.badge}>
          <svg viewBox="0 0 24 24" fill="white"><path d="M8 5v14l11-7z" /></svg>
        </div>
        <div className={styles.wordmark}>BLUE <span className={styles.cyan}>VIRAL</span></div>
        <p className={styles.tagline}>จัดการ pipeline การผลิตคอนเทนต์และระบบโพสต์อัตโนมัติในที่เดียว</p>
      </div>

      <div className={styles.formPanel}>
        <div className={styles.formInner}>
          <h1 className={styles.formTitle}>เข้าสู่ระบบ</h1>
          <p className={styles.formSub}>กรอกข้อมูลบัญชีผู้ดูแลระบบเพื่อเข้าใช้งาน</p>

          <form className={styles.form} onSubmit={handleSubmit}>
            {error && <div className={styles.error} role="alert">{error}</div>}

            <div className={styles.field}>
              <label htmlFor="login-username">ชื่อผู้ใช้</label>
              <div className={styles.inputWrap}>
                <User className={styles.leading} />
                <input
                  id="login-username"
                  type="text"
                  placeholder="กรอกชื่อผู้ใช้"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  autoFocus
                />
              </div>
            </div>

            <div className={styles.field}>
              <label htmlFor="login-password">รหัสผ่าน</label>
              <div className={styles.inputWrap}>
                <Lock className={styles.leading} />
                <input
                  id="login-password"
                  type={showPassword ? "text" : "password"}
                  placeholder="••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  className={styles.eyeBtn}
                  aria-label={showPassword ? "ซ่อนรหัสผ่าน" : "แสดงรหัสผ่าน"}
                  onClick={() => setShowPassword((v) => !v)}
                >
                  {showPassword ? <EyeOff /> : <Eye />}
                </button>
              </div>
            </div>

            <div className={styles.row}>
              <label className={styles.remember}>
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                จดจำฉันไว้
              </label>
            </div>

            <button type="submit" className={styles.submit} disabled={submitting}>
              {submitting ? <LoaderCircle className={styles.spin} /> : <LogIn />}
              {submitting ? "กำลังเข้าสู่ระบบ..." : "เข้าสู่ระบบ"}
            </button>
          </form>

          <p className={styles.footer}>© 2026 TEAM BKODE · v 0.1.1 Beta</p>
        </div>
      </div>
    </div>
  );
}
