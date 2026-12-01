const $ = selector => document.querySelector(selector);
const labels = {
  checking: "กำลังตรวจการเชื่อมต่อ", unpaired: "กำลังเชื่อมอัตโนมัติ",
  ready: "เชื่อมต่อแล้ว", busy: "กำลังทำงาน", complete: "เชื่อมต่อแล้ว", preflight_complete: "เชื่อมต่อแล้ว",
  confirmation_required: "บันทึกภาพแล้ว รอยืนยันลบแชท",
  needs_tab: "ยังไม่มีแท็บที่เชื่อม", needs_relink: "ยืนยันแท็บ ChatGPT", offline: "รอ MCP กลับมา",
  needs_pairing: "ต้องเชื่อมใหม่", interrupted: "ตรวจงานเดิมก่อน", failed: "มีปัญหากับงานล่าสุด"
};
const nextActions = {
  checking: "รอผลการตรวจสักครู่",
  unpaired: "เปิด MCP ไว้ ระบบจะเปิดแท็บงานใน Chrome นี้และเชื่อมเอง ถ้ายังไม่ล็อกอิน ให้ล็อกอิน ChatGPT ตามปกติ",
  ready: "สั่งภาพผ่าน MCP ได้เลย",
  busy: "รอให้งานนี้จบ อย่าส่งซ้ำ",
  complete: "สั่งภาพถัดไปผ่าน MCP ได้",
  preflight_complete: "สั่งงานถัดไปผ่าน MCP ได้",
  confirmation_required: "รอให้การลบแชตของงานนี้จบ",
  needs_tab: "เปิดแท็บ ChatGPT ที่ต้องการใช้ แล้วยืนยันด้านล่าง",
  needs_relink: "ยืนยันให้ใช้บัญชีที่ล็อกอินในแท็บนี้ แล้วกดเชื่อมด้วยรหัสเดิม",
  offline: "รอ MCP กลับมา ไม่ต้องกรอกรหัสใหม่",
  needs_pairing: "เชื่อมแท็บ ChatGPT อีกครั้ง ระบบจะจับคู่ในเครื่องให้อัตโนมัติ",
  interrupted: "ตรวจงานเดิมใน ChatGPT ก่อนสั่งใหม่",
  failed: "ตรวจงานล่าสุดก่อนสั่งใหม่"
};
let current = {configured: false, connection: {state: "checking"}};
let relinking = false;
let busy = false;
function renderVersion() {
  let version = "ไม่ทราบ";
  try {
    const manifestVersion = chrome.runtime.getManifest()?.version;
    if (typeof manifestVersion === "string" && manifestVersion.trim()) version = manifestVersion.trim();
  } catch (_) { /* The popup can still report its status if manifest metadata is unavailable. */ }
  $("#version-value").textContent = version;
}
function notice(text = "") {
  $("#notice").textContent = text;
  $("#notice").hidden = !text;
}
function render(status) {
  current = status;
  const state = status.connection?.state || "unpaired";
  document.body.dataset.state = state;
  $("#connection-title").textContent = labels[state] || labels.checking;
  $("#connection-detail").textContent = status.connection?.detail || "เชื่อมแท็บเพียงครั้งเดียว ครั้งต่อไปไม่ต้องกรอกรหัสซ้ำ";
  $("#next-action").textContent = nextActions[state] || nextActions.checking;
  const checkedAt = status.connection?.checkedAt;
  const checkedDate = typeof checkedAt === "number" && Number.isFinite(checkedAt) && checkedAt > 0
    ? new Date(checkedAt) : null;
  $("#checked-at").textContent = checkedDate && Number.isFinite(checkedDate.getTime()) && checkedDate.getTime() > 0
    ? `ตรวจล่าสุด: ${checkedDate.toLocaleString()}`
    : "ตรวจล่าสุด: ยังไม่ได้ตรวจ";
  $("#identity").hidden = !status.configured;
  const batch = status.batch;
  if ($("#batch-console")) {
    $("#batch-console").hidden = !batch;
    if (batch) {
      const stateLabels = {running: "กำลังรัน", stopped: "หยุดอยู่", complete: "เสร็จแล้ว"};
      $("#batch-title").textContent = batch.batch_id || "คิวงานภาพ";
      $("#batch-badge").textContent = stateLabels[batch.state] || batch.state;
      $("#batch-badge").dataset.state = batch.state || "stopped";
      const total = batch.total || 0;
      const saved = batch.saved || 0;
      const pct = total > 0 ? Math.round((saved / total) * 100) : 0;
      if ($("#batch-bar")?.style) $("#batch-bar").style.width = `${pct}%`;
      $("#batch-counts").textContent = `บันทึกแล้ว ${saved} / ${total} รูป · เหลือ ${batch.untouched || 0} รูป` +
        (batch.reserved ? ` (ค้างตรวจ ${batch.reserved})` : "");
      const reason = batch.state === "stopped" ? (batch.stop_reason || "") : "";
      $("#batch-stop-reason").hidden = !reason;
      $("#batch-stop-reason").textContent = reason ? `สาเหตุที่หยุด: ${reason}` : "";
      $("#batch-resume").hidden = !(batch.state === "stopped" && batch.can_resume);
      $("#batch-resume").textContent = `รันต่อที่เหลือ (${batch.untouched || 0} รูป)`;
      $("#batch-stop").hidden = batch.state !== "running";
    }
  }
  const showPair = relinking || ["needs_pairing", "needs_relink", "needs_tab"].includes(state);
  $("#pair-form").hidden = !showPair;
  $("#token-row").hidden = true;
  $("#token").required = false;
  $("#pair-hint").textContent = status.configured && state !== "needs_pairing"
    ? "ใช้รหัสที่จำไว้แล้ว ยืนยันบัญชีของแท็บนี้ก่อนเปลี่ยนแท็บ"
    : "จับคู่ผ่านตัวเชื่อมในเครื่องอัตโนมัติ ไม่ต้องคัดลอกรหัสหรือใช้ Terminal";
  $("#refresh").hidden = !status.configured || showPair;
  $("#advanced").hidden = !status.configured;
  const job = status.lastJob;
  $("#collect").hidden = !status.active || (job?.job_id === status.active.jobId && job.state === "complete");
  $("#disconnect").disabled = !!status.active || busy;
  $("#reload").disabled = busy || state === "confirmation_required";
  $("#latest-job").hidden = !job;
  $("#last-job").textContent = !job ? "" : job.uploads_cleared
    ? "นำไฟล์แนบของงานที่หยุดก่อนส่งออกแล้ว · ไม่ได้เจนภาพ"
    : job.preflight_ready
    ? job.preflight_uploads_cleared
      ? "ตรวจอัปโหลดผ่าน · คืนแท็บว่างแล้ว · ไม่ได้เจนภาพ"
      : "อัปโหลดพร้อมแล้ว · ยังไม่ส่งและไม่เจนภาพ"
    : job.state === "complete"
    ? "ภาพล่าสุดบันทึกแล้ว" + (job.output_count > 1 ? ` · ${job.output_count} ภาพ` : job.dimensions ? ` · ${job.dimensions.join(" × ")} พิกเซล` : "") +
      (job.cleanup_status === "preserved" ? " · เก็บแชตเดิมไว้" : "")
    : job.state === "interrupted" ? "งานก่อนหน้าถูกขัดจังหวะ ไม่มีการส่งซ้ำ"
    : /Native image file input/i.test(job.error || "") ? "ยังเลือกช่องแนบภาพไม่ได้"
    : "งานก่อนหน้าไม่สำเร็จ ไม่มีการลองซ้ำอัตโนมัติ";
  const diagnostic = job ? [job.error, job.cleanup_error].filter(value => typeof value === "string" && value).join("\n") : "";
  $("#last-job-details").hidden = !diagnostic;
  $("#last-job-diagnostic").textContent = diagnostic;
}
async function refresh(check = true) {
  const status = await chrome.runtime.sendMessage({type: "get-status", refresh: check});
  if (status?.error) throw new Error(status.error);
  if (status) render(status);
}
async function action(run) {
  if (busy) return;
  busy = true;
  notice();
  for (const button of document.querySelectorAll("button")) button.disabled = true;
  try { await run(); } catch (error) { notice(error.message || "ยังติดต่อส่วนขยายไม่ได้ ลองเปิดหน้าต่างนี้ใหม่"); }
  finally {
    busy = false;
    for (const button of document.querySelectorAll("button")) button.disabled = false;
    render(current);
  }
}
$("#pair-form").onsubmit = event => {
  event.preventDefault();
  void action(async () => {
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    const result = await chrome.runtime.sendMessage({type: "pair", tabId: tab?.id,
      confirmedTab: $("#confirm-account").checked, refreshPairing: current.connection?.state === "needs_pairing", token: $("#token").value.trim()});
    $("#token").value = "";
    if (result?.error) throw new Error(result.error);
    relinking = false;
    $("#confirm-account").checked = false;
    await refresh();
  });
};
$("#refresh").onclick = () => void action(() => refresh());
$("#reload").onclick = () => void action(async () => {
  const status = await chrome.runtime.sendMessage({type: "get-status", refresh: false});
  if (status?.error) throw new Error("ยังอ่านสถานะส่วนขยายไม่ได้");
  chrome.runtime.reload();
});
$("#relink").onclick = () => {
  relinking = true;
  render(current);
  $("#confirm-account").focus();
};
for (const [selector, type] of [["#disconnect", "disconnect"], ["#collect", "collect-existing"]]) {
  $(selector).onclick = () => void action(async () => {
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    const result = await chrome.runtime.sendMessage({type, tabId: tab?.id});
    if (result?.error) throw new Error(result.error);
    if (type === "disconnect") relinking = false;
    await refresh();
  });
}
if ($("#batch-resume")) {
  $("#batch-resume").onclick = () => void action(async () => {
    const result = await chrome.runtime.sendMessage({type: "batch-resume", batchId: current.batch?.batch_id});
    if (result?.error) throw new Error(result.error);
    await refresh();
  });
}
if ($("#batch-stop")) {
  $("#batch-stop").onclick = () => void action(async () => {
    const result = await chrome.runtime.sendMessage({type: "batch-stop", batchId: current.batch?.batch_id});
    if (result?.error) throw new Error(result.error);
    await refresh();
  });
}
if ($("#open-console")) {
  $("#open-console").onclick = () => {
    if (chrome.tabs?.create && chrome.runtime?.getURL) {
      void chrome.tabs.create({url: chrome.runtime.getURL("popup.html?tab=1")});
    }
  };
}
if (typeof location !== "undefined" && typeof URLSearchParams !== "undefined" &&
    new URLSearchParams(location.search).get("tab") === "1") {
  document.body.classList?.add("tab-mode");
  if ($("#open-console")) $("#open-console").hidden = true;
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && ["config", "connection", "active", "lastJob", "batch"].some(key => key in changes))
    void refresh(false).catch(() => {});
});
renderVersion();
void refresh().catch(() => notice("ยังติดต่อส่วนขยายไม่ได้ ลองปิดแล้วเปิดหน้าต่างนี้ใหม่"));
