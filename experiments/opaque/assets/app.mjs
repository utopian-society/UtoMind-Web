import { ClientVerificationError, init, registerFixture, unlockFixture } from "./client.mjs";

const field = (id) => document.getElementById(id);
const passphrase = field("passphrase");
const plaintext = field("note-plaintext");
const status = field("status");
const output = field("unlocked-content");
const register = field("register");
const login = field("login");
const reject = field("reject");
const pause = field("pause");
const send = field("send");
const requests = field("requests");

register.addEventListener("click", () => run(true));
login.addEventListener("click", () => run(false));
reject.addEventListener("click", () => run(false, true));

function disableActions(disabled) {
  register.disabled = login.disabled = reject.disabled = pause.disabled = disabled;
}

function reportRequest(path, sample, response) {
  const columns = [
    new Date().toISOString(), path, response?.status ?? "-", sample,
    response?.headers.get("X-Opaque-Lab-Isolate") ?? "-",
    response?.headers.get("X-Opaque-Lab-First") ?? "-",
    response?.headers.get("CF-Ray") ?? "-",
  ];
  requests.append(`${columns.join("\t")}\n`);
}

async function beforeFinish() {
  if (!pause.checked) return;
  status.textContent = "已準備登入確認";
  send.disabled = false;
  await new Promise((resolve) => send.addEventListener("click", resolve, { once: true }));
  send.disabled = true;
  status.textContent = "處理中";
}

async function run(isRegistration, rejectProof = false) {
  disableActions(true);
  output.textContent = "";
  status.textContent = "處理中";
  const input = new TextEncoder().encode(passphrase.value);
  const note = isRegistration ? plaintext.value : "";
  passphrase.value = plaintext.value = "";
  try {
    if (isRegistration) {
      await registerFixture(input, note, reportRequest);
      status.textContent = "已註冊測試資料";
    } else {
      const note = await unlockFixture(input, { reportRequest, beforeFinish, rejectProof });
      if (note === null) {
        status.textContent = "已拒絕無效登入確認，未解鎖";
      } else {
        output.textContent = note;
        status.textContent = "已登入並解鎖";
      }
    }
  } catch (error) {
    if (error instanceof ClientVerificationError) {
      status.textContent = "未通過主密語驗證，未解鎖";
    } else {
      status.textContent = isRegistration ? "註冊測試資料失敗" : "登入或解鎖失敗";
    }
  } finally {
    input.fill(0);
    disableActions(false);
  }
}

try {
  await init();
  status.textContent = "就緒";
  disableActions(false);
} catch {
  status.textContent = "無法載入實驗元件";
}
