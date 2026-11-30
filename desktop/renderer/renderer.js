const detectorInputs = [...document.querySelectorAll("[data-detector]")];
const optionInputs = [...document.querySelectorAll("[data-option]")];
const $ = (selector) => document.querySelector(selector);

const TYPE_KEYS = {
  EMAIL: "email",
  PHONE: "phone",
  PERSON: "names",
  NICKNAME: "nickname",
  DATE: "date",
  ADDRESS: "address",
  USERNAME: "username",
  CARD: "card",
  IBAN: "iban",
  SSN: "ssn",
  ID: "id",
  IP: "ip",
};

let state = null;
let flashTimer = null;

function language() {
  return state?.settings?.language ?? "en";
}

function t(key) {
  return state?.messages?.[key] ?? key;
}

function applyTranslations() {
  document.documentElement.lang = language();
  for (const element of document.querySelectorAll("[data-i18n]")) {
    element.textContent = t(element.dataset.i18n);
  }
  $("#language").value = language();
}

function showError(error) {
  const box = $("#error");
  box.hidden = false;
  box.textContent = String(error?.message ?? error);
}

function flash(message) {
  const element = $("#saved");
  element.textContent = message;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    element.textContent = "";
  }, 2500);
}

function syncPreload() {
  const names = detectorInputs.find((input) => input.dataset.detector === "names");
  const preload = $("#preload");
  preload.disabled = !names.checked;
  if (!names.checked) preload.checked = false;
}

function renderFindings(list = []) {
  const container = $("#findings");
  const empty = $("#findings-empty");
  const count = $("#protect-count");
  const ordered = [...list].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, 100);

  count.textContent = list.length ? t("protect.count").replace("{count}", list.length) : "";
  count.hidden = !list.length;
  empty.hidden = list.length > 0;
  container.hidden = list.length === 0;
  $("#clear-findings").disabled = list.length === 0;
  container.replaceChildren();

  for (const item of ordered) {
    const row = document.createElement("li");
    row.className = "finding";

    const badge = document.createElement("span");
    badge.className = "badge";
    const key = TYPE_KEYS[item.type];
    badge.textContent = key ? t(`detector.${key}.title`) : String(item.type);

    const values = document.createElement("div");
    values.className = "finding-values";

    const original = document.createElement("code");
    original.className = "original";
    original.textContent = String(item.value);
    original.title = t("protect.original");

    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.textContent = "→";

    const token = document.createElement("code");
    token.className = "token";
    token.textContent = String(item.token);
    token.title = t("protect.token");

    values.append(original, arrow, token);
    row.append(badge, values);
    container.append(row);
  }
}

function render(next) {
  state = next;
  applyTranslations();

  for (const input of detectorInputs) {
    input.checked = next.settings.detectors?.[input.dataset.detector] !== false;
  }
  for (const input of optionInputs) {
    input.checked = Boolean(next.settings[input.dataset.option]);
  }

  const port = $("#port");
  if (document.activeElement !== port) port.value = next.settings.port;

  $("#proxy-url").textContent = next.proxyUrl;
  $("#version").textContent = next.version;

  const status = $("#status");
  status.dataset.status = next.status;
  $("#status-text").textContent = t(`status.${next.status}`);

  const running = next.status === "running" || next.status === "starting";
  const toggle = $("#toggle");
  toggle.textContent = running ? t("actions.stop") : t("actions.start");
  toggle.disabled = next.status === "starting" || next.status === "stopping";

  const error = $("#error");
  error.hidden = !next.error;
  error.textContent = next.error ?? "";

  renderFindings(next.findings);

  syncPreload();
}

function collect() {
  return {
    port: Number($("#port").value),
    startAtLogin: $("#startAtLogin").checked,
    preload: $("#preload").checked,
    log: $("#log").checked,
    allowUnscanned: $("#allowUnscanned").checked,
    detectors: Object.fromEntries(
      detectorInputs.map((input) => [input.dataset.detector, input.checked]),
    ),
  };
}

async function save() {
  const button = $("#save");
  button.disabled = true;
  $("#saved").textContent = "";
  try {
    const next = await window.api.saveSettings(collect());
    render(next);
    flash(t("flash.saved"));
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
  }
}

async function toggleProxy() {
  const button = $("#toggle");
  button.disabled = true;
  try {
    const next = state?.status === "running" ? await window.api.stop() : await window.api.start();
    render(next);
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
  }
}

async function changeLanguage() {
  try {
    const next = await window.api.setLanguage($("#language").value);
    render(next);
  } catch (error) {
    showError(error);
  }
}

async function copyEndpoint() {
  try {
    await navigator.clipboard.writeText(state.proxyUrl);
    flash(t("flash.copied"));
  } catch {
    flash(t("flash.copyFailed"));
  }
}

function toggleAll() {
  const allOn = detectorInputs.every((input) => input.checked);
  for (const input of detectorInputs) input.checked = !allOn;
  syncPreload();
}

$("#save").addEventListener("click", save);
$("#toggle").addEventListener("click", toggleProxy);
$("#language").addEventListener("change", changeLanguage);
$("#copy").addEventListener("click", copyEndpoint);
$("#log").addEventListener("click", () => window.api.openLog());
$("#clear-findings").addEventListener("click", async () => {
  try {
    render(await window.api.clearFindings());
  } catch (error) {
    showError(error);
  }
});
$("#all").addEventListener("click", toggleAll);

for (const input of detectorInputs) {
  if (input.dataset.detector === "names") {
    input.addEventListener("change", syncPreload);
  }
}

window.api.onState(render);
window.api.onFindings(renderFindings);
window.api.getState().then(render).catch(showError);
