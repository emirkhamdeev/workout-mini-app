"use strict";

const byId = (id) => document.getElementById(id);
const planDialog = byId("plan-dialog");
const recordDialog = byId("record-dialog");
const planForm = byId("plan-form");
const recordForm = byId("record-form");
const demoButton = byId("demo");
const createButton = byId("new-workout");
const tabs = document.querySelectorAll("[data-view]");
const dateFormat = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
});
const numberFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
let state;
let profile;
let recordingId;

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
  return dateFormat.format(new Date(day + "T00:00:00Z"));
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
}

function render() {
  const planned = byId("planned");
  const completed = byId("completed");
  const pending = state.workouts.filter((workout) => !workout.completed).reverse();
  const history = state.workouts.filter((workout) => workout.completed);
  planned.replaceChildren(...pending.map(workoutCard));
  completed.replaceChildren(...history.map(workoutCard));
  if (!pending.length) {
    planned.append(element("p", "Выбери дату и упражнения, чтобы запланировать первую тренировку.", "empty"));
  }
  if (!history.length) {
    completed.append(element("p", "Завершённые тренировки и записанные подходы появятся здесь.", "empty"));
  }
  createButton.disabled = false;
  demoButton.hidden = state.workouts.some((workout) => workout.demo);
  demoButton.disabled = false;
}

function workoutCard(workout) {
  const card = element("article", "", "card");
  const date = formatDate(workout.day) + (workout.demo ? " · пример" : "");
  card.append(element("p", date, "date"), element("h3", workout.name));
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
  if (!workout.completed && workout.day <= state.today) {
    card.append(button("Начать тренировку", "primary", () => openRecord(workout)));
  }
  return card;
}

function openPlan() {
  planForm.reset();
  planForm.elements.day.value = state.today;
  planForm.querySelector(".form-error").textContent = "";
  byId("catalog").replaceChildren(...state.catalog.map((name) => {
    const label = element("label", "", "option");
    const input = element("input");
    input.type = "checkbox";
    input.name = "exercise";
    input.value = name;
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
      .map((item) => item.exercises.find((entry) => entry.name === exercise.name && entry.sets.length))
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
    state = await request(path, readData());
    form.closest("dialog").close();
    render();
    switchView(view);
    byId("status").textContent = view === "history" ? "Тренировка сохранена в истории." : "Тренировка добавлена в план.";
  } catch (problem) {
    error.textContent = problem.message;
  } finally {
    submit.disabled = false;
  }
}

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
createButton.addEventListener("click", openPlan);
demoButton.addEventListener("click", async () => {
  demoButton.disabled = true;
  const status = byId("status");
  try {
    state = await request("demo", {});
    render();
    status.textContent = "Добавлены две завершённые тренировки и одна на сегодня.";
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
