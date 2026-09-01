const version = document.getElementById("version");
const dot = document.getElementById("dot");
const bridge = document.getElementById("bridge");
const detail = document.getElementById("detail");
const tiktok = document.getElementById("tiktok");
version.textContent = `v${chrome.runtime.getManifest().version}`;

async function refresh() {
  try {
    const status = await chrome.runtime.sendMessage({ type: "blueviral.tiktok.popup.status" });
    dot.classList.toggle("connected", Boolean(status?.connected));
    bridge.textContent = status?.connected ? "Bridge เชื่อมต่อแล้ว" : "Bridge Offline";
    detail.textContent = status?.connected && status?.port ? `127.0.0.1:${status.port}` : "เปิด Blue Viral ก่อน";
    const state = status?.providers?.tiktok?.loginState;
    tiktok.textContent = state === "signed_in" ? "เข้าสู่ระบบแล้ว" : state === "signed_out" ? "ยังไม่เข้าสู่ระบบ" : "ยังอ่านสถานะไม่ได้";
  } catch {
    dot.classList.remove("connected");
    bridge.textContent = "Bridge Offline";
    detail.textContent = "เปิด Blue Viral ก่อน";
    tiktok.textContent = "ยังอ่านสถานะไม่ได้";
  }
}

document.getElementById("reconnect").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "blueviral.tiktok.popup.reconnect" });
  setTimeout(refresh, 900);
});
document.getElementById("open").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "blueviral.tiktok.popup.open" });
  setTimeout(refresh, 700);
});
chrome.storage.onChanged.addListener(() => void refresh());
void refresh();
