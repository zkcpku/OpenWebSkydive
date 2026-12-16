const btn = document.getElementById("grantBtn") as HTMLButtonElement | null;
const statusEl = document.getElementById("status") as HTMLParagraphElement | null;

async function requestMic(): Promise<void> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    if (statusEl) {
      statusEl.textContent = "授权成功！正在自动返回 OpenSkydive 侧边栏…";
    }
    chrome.runtime.sendMessage({ type: "ext.micPermissionGranted" }).catch(() => {});
    setTimeout(() => window.close(), 450);
  } catch (err: any) {
    if (statusEl) {
      statusEl.textContent = `授权未完成：${err?.message ?? err}`;
    }
  }
}

btn?.addEventListener("click", () => {
  void requestMic();
});

void requestMic();
