"use strict";

const byId = (id) => document.getElementById(id);
const planDialog = byId("plan-dialog");
const recordDialog = byId("record-dialog");
const planForm = byId("plan-form");
const recordForm = byId("record-form");
const exportForm = byId("export-form");
const exportPreview = byId("export-preview");
const exportLink = byId("download-export");
const demoButton = byId("demo");
const createButton = byId("new-workout");
const tabs = document.querySelectorAll("[data-view]");
const dateFormat = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
});
const monthFormat = new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" });
const shortDate = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "UTC" });
const numberFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const metrics = {
  weight: { label: "Рабочий вес", unit: "кг", note: "Самый большой вес за день." },
  reps: { label: "Свой вес", unit: "повт.", note: "Максимум повторений в подходе с собственным весом." },
};
let state;
let profile;
let recordingId;
let visibleMonth;
let selectedDay;
let chartPoints = [];

function element(tag, value = "", className = "") {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
}

function button(label, className, action) {
  const node = element("button", label, className);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

async function request(path, data) {
  const headers = { "X-Workout-Profile": profile };
  const options = { headers };
  if (data !== undefined) {
    options.method = "POST";
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(data);
  }
  const response = await fetch("./api/" + path, options);
  if (!response.headers.get("Content-Type")?.includes("application/json")) {
    throw new Error("Сервер недоступен. Проверь, что запущен app.py.");
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function formatDate(day) {
  return dateFormat.format(parseDay(day));
}

function parseDay(day) {
  return new Date(day + "T00:00:00Z");
}

function showMonth(day) {
  visibleMonth = parseDay(day);
  visibleMonth.setUTCDate(1);
}

function formatSet(set) {
  const weight = set.weight ? numberFormat.format(set.weight) + " кг" : "свой вес";
  return weight + " × " + set.reps;
}

function switchView(view) {
  for (const tab of tabs) {
    const active = tab.dataset.view === view;
    tab.setAttribute("aria-pressed", String(active));
    byId(tab.dataset.view).hidden = !active;
  }
  if (view === "progress") paintProgress();
  window.scrollTo(0, 0);
}

function render() {
  const completed = byId("completed");
  const history = state.workouts.filter((workout) => workout.completed);
  byId("open-export").disabled = !history.length;
  completed.replaceChildren(...history.map(workoutCard));
  if (!history.length) {
    completed.append(element("p", "Завершённые тренировки и записанные подходы появятся здесь.", "empty"));
  }
  byId("today-label").textContent = formatDate(state.today);
  byId("calendar").hidden = false;
  renderCalendar();
  renderPlan();
  renderProgress();
  createButton.disabled = false;
  demoButton.hidden = state.workouts.some((workout) => workout.demo);
  demoButton.disabled = false;
}

function renderCalendar() {
  const statuses = new Map();
  for (const workout of state.workouts) {
    const flags = statuses.get(workout.day) ?? { planned: false, done: false };
    flags[workout.completed ? "done" : "planned"] = true;
    statuses.set(workout.day, flags);
  }
  byId("calendar-month").textContent = monthFormat.format(visibleMonth);
  const year = visibleMonth.getUTCFullYear();
  const month = visibleMonth.getUTCMonth();
  byId("previous-month").disabled = year === 1 && month === 0;
  byId("next-month").disabled = year === 9999 && month === 11;
  const leading = (visibleMonth.getUTCDay() + 6) % 7;
  const cells = Array.from({ length: leading }, () => element("span"));
  const date = new Date(visibleMonth);
  while (date.getUTCMonth() === month) {
    const day = date.toISOString().slice(0, 10);
    const flags = statuses.get(day);
    const cell = button(String(date.getUTCDate()), "calendar-day", () => {
      selectedDay = selectedDay === day ? null : day;
      renderCalendar();
      renderPlan();
      byId("calendar-days").querySelector('[data-day="' + day + '"]').focus();
    });
    cell.dataset.day = day;
    cell.setAttribute("aria-label", formatDate(day) + (flags?.planned ? ", в плане" : "") + (flags?.done ? ", завершено" : ""));
    cell.setAttribute("aria-pressed", String(selectedDay === day));
    if (day === state.today) cell.setAttribute("aria-current", "date");
    const marks = element("span", "", "calendar-marks");
    marks.setAttribute("aria-hidden", "true");
    if (flags?.planned) marks.append(element("span", "", "planned-mark"));
    if (flags?.done) marks.append(element("span", "", "done-mark"));
    cell.append(marks);
    cells.push(cell);
    date.setUTCDate(date.getUTCDate() + 1);
  }
  byId("calendar-days").replaceChildren(...cells);
}

function renderPlan() {
  const planned = byId("planned");
  const list = selectedDay
    ? state.workouts.filter((workout) => workout.day === selectedDay)
    : state.workouts.filter((workout) => !workout.completed).reverse();
  byId("plan-filter").textContent = selectedDay ? formatDate(selectedDay) : "Все запланированные";
  byId("clear-day").hidden = !selectedDay;
  planned.replaceChildren(...list.map(workoutCard));
  if (!list.length) {
    const message = selectedDay ? "На эту дату тренировок пока нет." : "Запланируй первую тренировку.";
    planned.append(element("p", message, "empty"));
  }
}

function moveMonth(offset) {
  visibleMonth.setUTCMonth(visibleMonth.getUTCMonth() + offset);
  selectedDay = null;
  renderCalendar();
  renderPlan();
}

function renderProgress() {
  const select = byId("progress-exercise");
  const previous = select.value;
  const progress = state.progress;
  byId("progress-empty").hidden = progress.length > 0;
  byId("progress-panel").hidden = !progress.length;
  select.replaceChildren(...progress.map((item) => {
    const option = element("option", item.name);
    option.value = item.name;
    return option;
  }));
  if (progress.some((item) => item.name === previous)) select.value = previous;
  renderSeries();
}

function renderSeries() {
  const item = state.progress.find((entry) => entry.name === byId("progress-exercise").value);
  if (!item) {
    chartPoints = [];
    return;
  }
  const select = byId("progress-metric");
  const previous = select.value;
  const available = Object.keys(metrics).filter((key) => Object.keys(item[key]).length);
  select.replaceChildren(...available.map((key) => {
    const option = element("option", metrics[key].label);
    option.value = key;
    return option;
  }));
  if (available.includes(previous)) select.value = previous;
  byId("metric-control").hidden = available.length === 1;
  const metric = metrics[select.value];
  chartPoints = Object.entries(item[select.value]);
  const first = chartPoints[0];
  const last = chartPoints[chartPoints.length - 1];
  const best = chartPoints.reduce((maximum, [, value]) => Math.max(maximum, value), 0);
  const formatted = (value) => numberFormat.format(value) + " " + metric.unit;
  byId("progress-latest").textContent = formatted(last[1]);
  byId("progress-best").textContent = formatted(best);
  byId("metric-note").textContent = metric.note;
  byId("chart-start").textContent = shortDate.format(parseDay(first[0]));
  byId("chart-end").textContent = first[0] === last[0] ? "" : shortDate.format(parseDay(last[0]));
  byId("progress-results").replaceChildren(...chartPoints.slice().reverse().map(([day, value]) => {
    const row = element("li");
    row.append(element("span", formatDate(day)), element("strong", formatted(value)));
    return row;
  }));
  paintProgress();
}

function paintProgress() {
  const canvas = byId("progress-chart");
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height || !chartPoints.length) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(ratio, ratio);
  const low = chartPoints.reduce((min, [, value]) => Math.min(min, value), Infinity);
  const high = chartPoints.reduce((max, [, value]) => Math.max(max, value), 0);
  const pad = (high - low || high) * 0.15 || 1;
  const bottom = Math.max(0, low - pad);
  const top = high + pad;
  const first = parseDay(chartPoints[0][0]).getTime();
  const span = parseDay(chartPoints[chartPoints.length - 1][0]).getTime() - first;
  const left = 44;
  const right = width - 12;
  const y = (value) => 12 + (top - value) / (top - bottom) * (height - 24);
  ctx.font = "11px system-ui";
  ctx.fillStyle = "#cecece";
  ctx.strokeStyle = "#525252";
  for (const value of [top, (top + bottom) / 2, bottom]) {
    ctx.fillText(numberFormat.format(value), 2, y(value) + 4, left - 6);
    ctx.beginPath();
    ctx.moveTo(left, y(value));
    ctx.lineTo(right, y(value));
    ctx.stroke();
  }
  const coordinates = chartPoints.map(([date, value]) => [
    span ? left + (parseDay(date).getTime() - first) / span * (right - left) : (left + right) / 2,
    y(value),
  ]);
  ctx.beginPath();
  coordinates.forEach(([x, value], i) => i ? ctx.lineTo(x, value) : ctx.moveTo(x, value));
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 2.5;
  ctx.lineJoin = "round";
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  for (const [x, value] of coordinates) {
    ctx.beginPath();
    ctx.arc(x, value, 4, 0, Math.PI * 2);
    ctx.fill();
  }
}

function workoutCard(workout) {
  const card = element("article", "", "card");
  const heading = element("div", "", "workout-heading");
  heading.append(
    element("p", (workout.demo ? "Пример · " : "") + formatDate(workout.day), "date"),
    element("span", workout.completed ? "Завершено" : "В плане", workout.completed ? "badge done" : "badge"),
  );
  card.append(heading, element("h3", workout.name));
  const exercises = element("ul", "", "exercise-list");
  for (const exercise of workout.exercises) {
    const item = element("li");
    item.append(element("span", exercise.name));
    if (workout.completed) {
      const results = exercise.sets.map(formatSet).join(" · ") || "Пропущено";
      item.append(element("span", results, "muted"));
    }
    exercises.append(item);
  }
  card.append(exercises);
  const actions = element("div", "", "card-actions");
  if (!workout.completed && workout.day <= state.today) {
    actions.append(button("Начать тренировку", "primary", () => openRecord(workout)));
  }
  actions.append(button("Скопировать", "quiet", () => openPlan(workout)));
  card.append(actions);
  return card;
}

function openPlan(source = null) {
  planForm.reset();
  byId("create-title").textContent = source ? "Копия тренировки" : "Новая тренировка";
  let day = selectedDay ?? state.today;
  if (source) {
    day = state.today;
    if (source.day >= day && source.day < "9999-12-31") {
      const nextDay = parseDay(source.day);
      nextDay.setUTCDate(nextDay.getUTCDate() + 1);
      day = nextDay.toISOString().slice(0, 10);
    }
  }
  planForm.elements.day.value = day;
  planForm.elements.name.value = source?.name ?? "";
  const saved = new Set(source?.exercises.map((exercise) => exercise.name));
  const choices = new Set([...saved, ...state.catalog]);
  planForm.querySelector(".form-error").textContent = "";
  byId("catalog").replaceChildren(...Array.from(choices, (name) => {
    const label = element("label", "", "option");
    const input = element("input");
    input.type = "checkbox";
    input.name = "exercise";
    input.value = name;
    input.checked = saved.has(name);
    label.append(input, document.createTextNode(name));
    return label;
  }));
  planDialog.showModal();
}

function addSet(group, addButton) {
  const position = group.querySelectorAll(".set-row").length + 1;
  const row = element("div", "", "set-row");
  row.append(element("span", String(position), "muted set-number"));
  for (const [name, title, min, max, step] of [
    ["weight", "Вес, кг", "0", "1000", "0.01"],
    ["reps", "Повторения", "1", "999", "1"],
  ]) {
    const label = element("label", title);
    const input = element("input");
    input.type = "number";
    input.inputMode = name === "weight" ? "decimal" : "numeric";
    input.dataset.field = name;
    input.min = min;
    input.max = max;
    input.step = step;
    label.append(input);
    row.append(label);
  }
  group.insertBefore(row, addButton);
  addButton.disabled = position >= 10;
  return row.querySelector("input");
}

function openRecord(workout) {
  recordingId = workout.id;
  byId("record-title").textContent = workout.name;
  recordForm.querySelector(".form-error").textContent = "";
  const history = state.workouts.filter((item) => item.completed && item.day <= workout.day);
  byId("record-exercises").replaceChildren(...workout.exercises.map((exercise) => {
    const group = element("fieldset", "", "exercise-group");
    group.append(element("legend", exercise.name));
    const previous = history
      .map((item) => item.exercises.find((entry) =>
        entry.name.toLocaleLowerCase("ru") === exercise.name.toLocaleLowerCase("ru") && entry.sets.length))
      .find(Boolean);
    if (previous) {
      group.append(element("p", "Прошлый раз: " + previous.sets.map(formatSet).join(" · "), "muted"));
    }
    const addButton = button("＋ Подход", "quiet", () => addSet(group, addButton).focus());
    group.append(addButton);
    addSet(group, addButton);
    return group;
  }));
  recordDialog.showModal();
}

async function submitForm(form, path, readData, view) {
  const submit = form.querySelector('[type="submit"]');
  const error = form.querySelector(".form-error");
  error.textContent = "";
  submit.disabled = true;
  try {
    const data = readData();
    state = await request(path, data);
    form.closest("dialog").close();
    if (view === "plan") {
      selectedDay = data.day;
      showMonth(data.day);
    }
    render();
    switchView(view);
    byId("status").textContent = view === "history" ? "Тренировка сохранена в истории." : "Тренировка добавлена в план.";
  } catch (problem) {
    error.textContent = problem.message;
  } finally {
    submit.disabled = false;
  }
}

function resetExportPreview() {
  byId("export-error").textContent = "";
  byId("export-status").textContent = "";
  byId("export-result").hidden = true;
  exportPreview.value = "";
  exportLink.removeAttribute("href");
}

byId("open-export").addEventListener("click", () => {
  exportForm.reset();
  const recent = state.workouts.find((workout) => workout.completed);
  exportForm.elements.day.value = recent?.day ?? state.today;
  resetExportPreview();
  byId("export-dialog").showModal();
});

exportForm.addEventListener("change", resetExportPreview);
exportForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = exportForm.querySelector('[type="submit"]');
  const day = exportForm.elements.day.value;
  const period = exportForm.elements.period.value;
  resetExportPreview();
  submit.disabled = true;
  try {
    const report = await request("export", { day, period });
    if (day !== exportForm.elements.day.value || period !== exportForm.elements.period.value) return;
    exportPreview.value = report.markdown;
    exportLink.href = new URL(report.path, window.location.href).href;
    exportLink.download = report.filename;
    byId("export-result").hidden = false;
  } catch (error) {
    byId("export-error").textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

exportLink.addEventListener("click", (event) => {
  const app = window.Telegram?.WebApp;
  if (!app || app.platform === "unknown" || !app.isVersionAtLeast?.("8.0") ||
      typeof app.downloadFile !== "function" || !exportLink.href.startsWith("https:")) return;
  try {
    app.downloadFile({ url: exportLink.href, file_name: exportLink.download });
    event.preventDefault();
  } catch {
    // При ошибке Telegram ссылка остаётся обычной ссылкой на скачивание.
  }
});

byId("copy-export").addEventListener("click", async () => {
  const status = byId("export-status");
  try {
    await navigator.clipboard.writeText(exportPreview.value);
    status.textContent = "Текст скопирован.";
  } catch {
    exportPreview.focus();
    exportPreview.select();
    status.textContent = "Текст выделен. Скопируй его через меню устройства.";
  }
});

planForm.addEventListener("submit", (event) => {
  event.preventDefault();
  submitForm(planForm, "workouts", () => {
    const data = new FormData(planForm);
    const exercises = data.getAll("exercise");
    if (data.get("custom").trim()) exercises.push(data.get("custom").trim());
    if (!exercises.length) throw new Error("Выбери хотя бы одно упражнение.");
    return { day: data.get("day"), name: data.get("name"), exercises };
  }, "plan");
});

recordForm.addEventListener("submit", (event) => {
  event.preventDefault();
  submitForm(recordForm, "workouts/" + recordingId + "/complete", () => {
    const sets = Array.from(recordForm.querySelectorAll(".exercise-group"), (group) => {
      const results = [];
      for (const row of group.querySelectorAll(".set-row")) {
        const weight = row.querySelector('[data-field="weight"]').value;
        const reps = row.querySelector('[data-field="reps"]').value;
        if (weight === "" && reps === "") continue;
        if (weight === "" || reps === "") throw new Error("Заполни оба поля в каждом подходе.");
        results.push({ weight: Number(weight), reps: Number(reps) });
      }
      return results;
    });
    return { sets };
  }, "history");
});

for (const tab of tabs) tab.addEventListener("click", () => switchView(tab.dataset.view));
for (const close of document.querySelectorAll(".close")) {
  close.addEventListener("click", () => close.closest("dialog").close());
}
createButton.addEventListener("click", () => openPlan());
byId("previous-month").addEventListener("click", () => moveMonth(-1));
byId("next-month").addEventListener("click", () => moveMonth(1));
byId("clear-day").addEventListener("click", () => {
  selectedDay = null;
  renderCalendar();
  renderPlan();
});
byId("progress-exercise").addEventListener("change", renderSeries);
byId("progress-metric").addEventListener("change", renderSeries);
window.addEventListener("resize", paintProgress);
demoButton.addEventListener("click", async () => {
  demoButton.disabled = true;
  const status = byId("status");
  try {
    state = await request("demo", {});
    selectedDay = state.today;
    showMonth(state.today);
    render();
    status.textContent = "Пример добавлен. Результаты уже видны в разделе «Прогресс».";
  } catch (error) {
    status.textContent = error.message;
    demoButton.disabled = false;
  }
});

async function start() {
  const status = byId("status");
  status.textContent = "Загружаем тренировки…";
  try {
    profile = localStorage.getItem("workout-profile");
    if (!profile) {
      profile = crypto.randomUUID();
      localStorage.setItem("workout-profile", profile);
    }
    state = await request("state");
    showMonth(state.today);
    render();
    status.textContent = "";
  } catch (error) {
    status.textContent = "Не удалось открыть дневник. " + error.message;
  }
}

function markTelegramReady() {
  window.Telegram?.WebApp?.ready();
}

byId("telegram-sdk").addEventListener("load", markTelegramReady);
markTelegramReady();
start();
