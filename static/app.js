"use strict";

// Сохраняем ссылки на элементы из index.html, которые часто обновляем. byId находит элемент по атрибуту
// id.
const byId = (id) => document.getElementById(id);
const recordDialog = byId("record-dialog");
const planForm = byId("plan-form");
const exerciseSearch = byId("exercise-search");
const customExercise = byId("custom-exercise");
const recordForm = byId("record-form");
const exportForm = byId("export-form");
const exportPreview = byId("export-preview");
const exportLink = byId("download-export");
const demoButton = byId("demo");
const createButton = byId("new-workout");
const tabs = document.querySelectorAll("[data-view]");
// Форматируем даты для календаря и подписей в русской локали. UTC сохраняет дату при форматировании
// независимо от часового пояса устройства.
const dateFormat = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
});
const monthFormat = new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" });
const shortDate = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "UTC" });
// Числа отображаем с точностью до двух знаков после запятой. В metrics держим подписи и единицы двух
// показателей прогресса.
const numberFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const metrics = {
  weight: { label: "Рабочий вес", unit: "кг", note: "Самый большой вес за день." },
  reps: { label: "Свой вес", unit: "повт.", note: "Максимум повторений в подходе с собственным весом." },
};
// Переменные хранят ответ сервера, ID профиля и состояние интерфейса: открытую тренировку, месяц,
// фильтр, точки графика и выбранные упражнения.
let state;
let profile;
let recordingId;
let visibleMonth;
let selectedDay;
let chartPoints = [];
let selectedExercises = [];

// Создаём узел страницы из тега, текста и класса. textContent вставляет даже пользовательские названия
// как обычный текст.
function element(tag, value = "", className = "") {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
}

// Создаём кнопку с действием при клике. Тип button предохраняет от случайной отправки формы при нажатии.
function button(label, className, action) {
  const node = element("button", label, className);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

// Делаем запрос к Python API. Сервер по заголовку X-Workout-Profile выбирает данные текущего дневника.
async function request(path, data) {
  const headers = { "X-Workout-Profile": profile };
  const options = { headers };
  // Без данных fetch выполняет GET. Если данные есть, отправляем POST с телом JSON и подходящим
  // Content-Type.
  if (data !== undefined) {
    options.method = "POST";
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(data);
  }
  // Проверяем тип ответа до разбора. HTTP-ошибку API превращаем в исключение, чтобы обработчик формы смог
  // показать текст из result.error.
  const response = await fetch("./api/" + path, options);
  if (!response.headers.get("Content-Type")?.includes("application/json")) {
    throw new Error("Сервер недоступен. Проверь, что запущен app.py.");
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

// Преобразуем строку даты в русскую подпись для пользователя.
function formatDate(day) {
  return dateFormat.format(parseDay(day));
}

// Представляем календарную дату как полночь в UTC. Методы getUTC и setUTC ниже работают с этой же
// календарной датой.
function parseDay(day) {
  return new Date(day + "T00:00:00Z");
}

// Сохраняем первый день месяца, чтобы перелистывать месяцы и строить сетку без переноса из-за 29-го,
// 30-го или 31-го числа.
function showMonth(day) {
  visibleMonth = parseDay(day);
  visibleMonth.setUTCDate(1);
}

// Собираем краткую строку подхода с весом и повторами. Нулевой вес показываем как собственный.
function formatSet(set) {
  const weight = set.weight ? numberFormat.format(set.weight) + " кг" : "свой вес";
  return weight + " × " + set.reps;
}

// Переключаем вкладки через data-view. У активной кнопки обновляем aria-pressed, у соответствующей
// секции — атрибут hidden.
function switchView(view) {
  for (const tab of tabs) {
    const active = tab.dataset.view === view;
    tab.setAttribute("aria-pressed", String(active));
    byId(tab.dataset.view).hidden = !active;
  }
  // После показа конструктора обновляем каталог. График рисуем, когда его секция видима и canvas имеет
  // размеры.
  if (view === "builder" && state) renderCatalog();
  if (view === "progress") paintProgress();
  window.scrollTo(0, 0);
}

// Обновляем интерфейс из state после начального запроса и после сохранения данных.
function render() {
  // Отбираем завершённые тренировки для истории. Кнопка экспорта доступна, когда в истории есть записи.
  const completed = byId("completed");
  const history = state.workouts.filter((workout) => workout.completed);
  byId("open-export").disabled = !history.length;
  completed.replaceChildren(...history.map(workoutCard));
  if (!history.length) {
    completed.append(element("p", "Завершённые тренировки и записанные подходы появятся здесь.", "empty"));
  }
  // Подставляем дату сервера и обновляем календарь, план и графики из одного снимка данных.
  byId("today-label").textContent = formatDate(state.today);
  byId("calendar").hidden = false;
  renderCalendar();
  renderPlan();
  renderProgress();
  // Разблокируем действия после загрузки. У формы подставляем сегодняшнюю дату только в пустое поле и
  // скрываем кнопку примера при наличии демозаписей.
  createButton.disabled = false;
  byId("save-workout").disabled = false;
  byId("add-custom").disabled = false;
  if (!planForm.elements.day.value) planForm.elements.day.value = state.today;
  renderCatalog();
  demoButton.hidden = state.workouts.some((workout) => workout.demo);
  demoButton.disabled = false;
}

// Строим календарь видимого месяца. Сначала собираем по каждой дате признаки запланированных и
// завершённых тренировок.
function renderCalendar() {
  const statuses = new Map();
  for (const workout of state.workouts) {
    const flags = statuses.get(workout.day) ?? { planned: false, done: false };
    flags[workout.completed ? "done" : "planned"] = true;
    statuses.set(workout.day, flags);
  }
  // Обновляем заголовок и ограничиваем перелистывание годами от 0001 до 9999.
  byId("calendar-month").textContent = monthFormat.format(visibleMonth);
  const year = visibleMonth.getUTCFullYear();
  const month = visibleMonth.getUTCMonth();
  byId("previous-month").disabled = year === 1 && month === 0;
  byId("next-month").disabled = year === 9999 && month === 11;
  // Сдвигаем воскресный отсчёт JavaScript так, чтобы неделя начиналась с понедельника. Добавляем пустые
  // ячейки перед первым числом.
  const leading = (visibleMonth.getUTCDay() + 6) % 7;
  const cells = Array.from({ length: leading }, () => element("span"));
  const date = new Date(visibleMonth);
  // На каждый день создаём кнопку. Клик выбирает дату или снимает выбор, обновляет календарь и план, затем
  // восстанавливает фокус на новой кнопке.
  while (date.getUTCMonth() === month) {
    const day = date.toISOString().slice(0, 10);
    const flags = statuses.get(day);
    const cell = button(String(date.getUTCDate()), "calendar-day", () => {
      selectedDay = selectedDay === day ? null : day;
      renderCalendar();
      renderPlan();
      byId("calendar-days").querySelector('[data-day="' + day + '"]').focus();
    });
    // Записываем дату в data-day. ARIA-атрибуты сообщают читающему экран приложению дату, статусы и текущее
    // состояние кнопки.
    cell.dataset.day = day;
    cell.setAttribute("aria-label", formatDate(day) + (flags?.planned ? ", в плане" : "") + (flags?.done ? ", завершено" : ""));
    cell.setAttribute("aria-pressed", String(selectedDay === day));
    if (day === state.today) cell.setAttribute("aria-current", "date");
    // Добавляем видимые точки для статусов. Помечаем их aria-hidden, поскольку текстовые эквиваленты уже
    // есть в подписи кнопки.
    const marks = element("span", "", "calendar-marks");
    marks.setAttribute("aria-hidden", "true");
    if (flags?.planned) marks.append(element("span", "", "planned-mark"));
    if (flags?.done) marks.append(element("span", "", "done-mark"));
    cell.append(marks);
    cells.push(cell);
    date.setUTCDate(date.getUTCDate() + 1);
  }
  // Заменяем старую сетку подготовленными ячейками одним вызовом.
  byId("calendar-days").replaceChildren(...cells);
}

// Формируем список карточек. При выбранной дате показываем все записи этого дня, а без фильтра — будущие
// и прошлые незавершённые тренировки от ранних к поздним.
function renderPlan() {
  const planned = byId("planned");
  const list = selectedDay
    ? state.workouts.filter((workout) => workout.day === selectedDay)
    : state.workouts.filter((workout) => !workout.completed).reverse();
  // Обновляем заголовок фильтра, кнопку сброса и карточки. Если список пуст, подбираем сообщение для
  // текущего режима.
  byId("plan-filter").textContent = selectedDay ? formatDate(selectedDay) : "Все запланированные";
  byId("clear-day").hidden = !selectedDay;
  planned.replaceChildren(...list.map(workoutCard));
  if (!list.length) {
    const message = selectedDay ? "На эту дату тренировок пока нет." : "Запланируй первую тренировку.";
    planned.append(element("p", message, "empty"));
  }
}

// Меняем месяц на заданное число шагов, сбрасываем фильтр даты и заново строим календарь и план.
function moveMonth(offset) {
  visibleMonth.setUTCMonth(visibleMonth.getUTCMonth() + offset);
  selectedDay = null;
  renderCalendar();
  renderPlan();
}

// Строим список упражнений для прогресса из данных сервера. Если выбранное упражнение ещё доступно,
// восстанавливаем выбор.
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

// Выбираем ряд результатов для текущего упражнения и метрики. Если упражнение отсутствует, очищаем
// точки.
function renderSeries() {
  const item = state.progress.find((entry) => entry.name === byId("progress-exercise").value);
  if (!item) {
    chartPoints = [];
    return;
  }
  // Предлагаем только метрики, по которым есть результаты. Если вариант один, отдельный переключатель не
  // нужен и скрывается.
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
  // Преобразуем объект результатов в пары «дата и значение». Берём последний результат из последней пары,
  // рекорд ищем через reduce и Math.max.
  const metric = metrics[select.value];
  chartPoints = Object.entries(item[select.value]);
  const first = chartPoints[0];
  const last = chartPoints[chartPoints.length - 1];
  const best = chartPoints.reduce((maximum, [, value]) => Math.max(maximum, value), 0);
  const formatted = (value) => numberFormat.format(value) + " " + metric.unit;
  byId("progress-latest").textContent = formatted(last[1]);
  byId("progress-best").textContent = formatted(best);
  byId("metric-note").textContent = metric.note;
  // Подписываем диапазон дат под графиком. В текстовом списке показываем сначала новые результаты,
  // разворачивая копию массива.
  byId("chart-start").textContent = shortDate.format(parseDay(first[0]));
  byId("chart-end").textContent = first[0] === last[0] ? "" : shortDate.format(parseDay(last[0]));
  byId("progress-results").replaceChildren(...chartPoints.slice().reverse().map(([day, value]) => {
    const row = element("li");
    row.append(element("span", formatDate(day)), element("strong", formatted(value)));
    return row;
  }));
  paintProgress();
}

// Рисуем график в canvas. Пропускаем рисование, пока вкладка скрыта, размеров нет или массив пуст.
function paintProgress() {
  const canvas = byId("progress-chart");
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height || !chartPoints.length) return;
  // Увеличиваем размер буфера под плотность пикселей экрана. scale позволяет дальше считать координаты в
  // обычных CSS-пикселях.
  const ratio = window.devicePixelRatio || 1;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(ratio, ratio);
  // Находим минимум и максимум, добавляем отступ вокруг диапазона и ограничиваем нижнюю границу нулём.
  const low = chartPoints.reduce((min, [, value]) => Math.min(min, value), Infinity);
  const high = chartPoints.reduce((max, [, value]) => Math.max(max, value), 0);
  const pad = (high - low || high) * 0.15 || 1;
  const bottom = Math.max(0, low - pad);
  const top = high + pad;
  // Вычисляем диапазон дат для горизонтальной оси. Функция y переводит значение в вертикальную координату,
  // которая растёт вниз.
  const first = parseDay(chartPoints[0][0]).getTime();
  const span = parseDay(chartPoints[chartPoints.length - 1][0]).getTime() - first;
  const left = 44;
  const right = width - 12;
  const y = (value) => 12 + (top - value) / (top - bottom) * (height - 24);
  // Рисуем три горизонтальные линии сетки с числовыми подписями.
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
  // Сопоставляем дню положение по времени, а результату — высоту. Если дата одна, точка попадает в центр
  // по горизонтали.
  const coordinates = chartPoints.map(([date, value]) => [
    span ? left + (parseDay(date).getTime() - first) / span * (right - left) : (left + right) / 2,
    y(value),
  ]);
  // Проводим линию между точками, затем рисуем кружок в каждом месте записи.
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

// Собираем одну карточку тренировки. Дата, отметка демо и статус идут в шапку, название — в заголовок.
function workoutCard(workout) {
  const card = element("article", "", "card");
  const heading = element("div", "", "workout-heading");
  heading.append(
    element("p", (workout.demo ? "Пример · " : "") + formatDate(workout.day), "date"),
    element("span", workout.completed ? "Завершено" : "В плане", workout.completed ? "badge done" : "badge"),
  );
  card.append(heading, element("h3", workout.name));
  // Добавляем упражнения в порядке плана. В завершённой тренировке рядом показываем подходы или отметку о
  // пропуске.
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
  // Кнопку начала даём незавершённой тренировке с наступившей датой. Кнопка копирования переносит её в
  // конструктор.
  const actions = element("div", "", "card-actions");
  if (!workout.completed && workout.day <= state.today) {
    actions.append(button("Начать тренировку", "primary", () => openRecord(workout)));
  }
  actions.append(button("Скопировать", "quiet", () => openPlan(workout)));
  card.append(actions);
  return card;
}

// Сбрасываем форму и сообщения об ошибках. При копировании заполняем название и упражнения из исходной
// тренировки.
function resetPlan(day, source = null) {
  planForm.reset();
  byId("create-title").textContent = source ? "Копия тренировки" : "Конструктор";
  planForm.elements.day.value = day;
  planForm.elements.name.value = source?.name ?? "";
  selectedExercises = source?.exercises.map((exercise) => exercise.name) ?? [];
  byId("plan-error").textContent = "";
  byId("exercise-error").textContent = "";
}

// Выбираем стартовую дату конструктора. Для новой записи используем выбранный день или сегодня, для
// копии — сегодня либо следующий день после исходной тренировки, когда исходная дата не раньше
// сегодняшней и допускает прибавление.
function openPlan(source = null) {
  let day = selectedDay ?? state.today;
  if (source) {
    day = state.today;
    if (source.day >= day && source.day < "9999-12-31") {
      const nextDay = parseDay(source.day);
      nextDay.setUTCDate(nextDay.getUTCDate() + 1);
      day = nextDay.toISOString().slice(0, 10);
    }
  }
  // Передаём рассчитанную дату в форму и показываем вкладку конструктора.
  resetPlan(day, source);
  switchView("builder");
}

// Приводим названия к единому виду для поиска и сравнения. Убираем пробелы по краям и переводим в нижний
// регистр.
function exerciseKey(name) {
  return name.trim().toLocaleLowerCase("ru");
}

// Собираем каталог из стандартных групп и пользовательских упражнений, которые уже встречались в
// сохранённых тренировках.
function renderCatalog() {
  const groups = Object.entries(state.catalog_groups);
  // Set хранит известные названия в нормализованном виде. По нему исключаем дубликаты при обходе истории.
  const known = new Set(state.catalog.map(exerciseKey));
  const custom = [];
  for (const workout of state.workouts) {
    for (const { name } of workout.exercises) {
      const key = exerciseKey(name);
      if (known.has(key)) continue;
      known.add(key);
      custom.push(name);
    }
  }
  // Формируем отдельную группу своих упражнений и готовим сравнение для поиска. Для поиска считаем «ё» и
  // «е» эквивалентными.
  if (custom.length) groups.push(["Мои упражнения", custom]);
  const query = exerciseKey(exerciseSearch.value).replaceAll("ё", "е");
  const matches = (name) => exerciseKey(name).replaceAll("ё", "е").includes(query);
  // Перед заменой разметки запоминаем, какие группы были раскрыты.
  const catalog = byId("catalog");
  const previouslyOpen = new Set(
    Array.from(catalog.querySelectorAll("details[open]"), (group) => group.dataset.group),
  );
  const blocks = [];
  // Если запрос совпал с именем группы, показываем все её упражнения. Иначе оставляем совпадения по
  // названиям упражнений.
  for (const [group, exercises] of groups) {
    const filtered = matches(group) ? exercises : exercises.filter(matches);
    if (!filtered.length) continue;
    // Создаём сворачиваемую группу details. Во время поиска раскрываем результаты, а без поиска
    // восстанавливаем предыдущее состояние раскрытия.
    const details = element("details", "", "catalog-group");
    details.dataset.group = group;
    details.open = Boolean(query) || previouslyOpen.has(group);
    details.append(element("summary", group + " · " + filtered.length));
    const list = element("div", "", "catalog-items");
    // Каждое название превращаем в кнопку выбора. data-exercise связывает кнопку с названием, а знак выбора
    // добавляется отдельно от подписи.
    for (const name of filtered) {
      const option = button("", "catalog-choice", () => toggleExercise(name));
      option.dataset.exercise = name;
      option.append(element("span", name), element("span", "", "choice-mark"));
      option.lastElementChild.setAttribute("aria-hidden", "true");
      list.append(option);
    }
    details.append(list);
    blocks.push(details);
  }
  // Заменяем содержимое каталога и синхронизируем отметки с текущим выбором. При пустой выдаче показываем
  // сообщение.
  if (!blocks.length) blocks.push(element("p", "Подходящих упражнений нет. Можно добавить своё.", "muted"));
  catalog.replaceChildren(...blocks);
  renderSelection();
}

// Обновляем отметки в каталоге и перерисовываем упорядоченный список выбранных упражнений.
function renderSelection() {
  // Через Set проверяем, входит ли упражнение в выбор. aria-pressed и знак плюс или галочка отражают одно
  // состояние.
  const active = new Set(selectedExercises.map(exerciseKey));
  for (const option of byId("catalog").querySelectorAll("[data-exercise]")) {
    const selected = active.has(exerciseKey(option.dataset.exercise));
    option.setAttribute("aria-pressed", String(selected));
    option.lastElementChild.textContent = selected ? "✓" : "+";
  }
  // Обновляем счётчик относительно лимита сервера и скрываем подсказку, если список заполнен хотя бы одним
  // упражнением.
  byId("exercise-count").textContent = selectedExercises.length + " / " + state.exercise_limit;
  byId("selected-empty").hidden = selectedExercises.length > 0;
  const selected = byId("selected-exercises");
  selected.replaceChildren(...selectedExercises.map((name, i) => {
    const row = element("li");
    row.append(element("span", name));
    const controls = element("div", "", "exercise-order");
    // Для каждой строки создаём стрелки вверх и вниз. Перемещение меняет местами соседние позиции массива и
    // запускает отрисовку.
    for (const [offset, label, symbol] of [[-1, "Выше", "↑"], [1, "Ниже", "↓"]]) {
      const target = i + offset;
      const move = button(symbol, "quiet", () => {
        [selectedExercises[i], selectedExercises[target]] = [selectedExercises[target], selectedExercises[i]];
        renderSelection();
        // После замены узлов возвращаем фокус на доступную стрелку в перемещённой строке для продолжения работы
        // с клавиатуры.
        const next = selected.children[target].querySelectorAll("button");
        const preferred = offset < 0 ? 0 : 1;
        (next[preferred].disabled ? next[1 - preferred] : next[preferred]).focus();
      });
      // Добавляем текстовую подпись для кнопки и отключаем перемещение за пределы списка.
      move.setAttribute("aria-label", label + ": " + name);
      move.disabled = target < 0 || target >= selectedExercises.length;
      controls.append(move);
    }
    // Крестик удаляет упражнение через ту же функцию переключения. Фокус получает соседняя кнопка удаления
    // или поле своего упражнения.
    const remove = button("×", "quiet", () => {
      toggleExercise(name);
      const next = selected.children[Math.min(i, selected.children.length - 1)];
      if (next) next.querySelector('[data-remove]').focus();
      else customExercise.focus();
    });
    remove.dataset.remove = "";
    remove.setAttribute("aria-label", "Убрать: " + name);
    controls.append(remove);
    row.append(controls);
    return row;
  }));
}

// Один обработчик добавляет или удаляет упражнение. При добавлении проверяет лимит и сообщает, удалось
// ли изменить список.
function toggleExercise(name) {
  const error = byId("exercise-error");
  error.textContent = "";
  const index = selectedExercises.findIndex((entry) => exerciseKey(entry) === exerciseKey(name));
  if (index >= 0) {
    selectedExercises.splice(index, 1);
  } else {
    if (selectedExercises.length >= state.exercise_limit) {
      error.textContent = "В одну тренировку можно добавить до " + state.exercise_limit + " упражнений.";
      return false;
    }
    selectedExercises.push(name);
  }
  renderSelection();
  return true;
}

// Читаем своё название, проверяем длину и повтор в текущем выборе. После удачного добавления очищаем
// поле и возвращаем фокус.
function addCustomExercise() {
  if (!state) return;
  const name = customExercise.value.trim();
  const error = byId("exercise-error");
  if (!name || name.length > 60) {
    error.textContent = "Введи название своего упражнения длиной до 60 символов.";
  } else if (selectedExercises.some((exercise) => exerciseKey(exercise) === exerciseKey(name))) {
    error.textContent = "Это упражнение уже в тренировке.";
  } else if (toggleExercise(name)) {
    customExercise.value = "";
    customExercise.focus();
  }
}

// Добавляем следующую строку подхода в группу упражнения. Номер рассчитываем по уже существующим
// строкам.
function addSet(group, addButton) {
  const position = group.querySelectorAll(".set-row").length + 1;
  const row = element("div", "", "set-row");
  row.append(element("span", String(position), "muted set-number"));
  // Описываем два числовых поля общим циклом. Границы и шаг задают допустимые значения, а data-field
  // помогает затем собрать форму.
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
  // Вставляем строку перед кнопкой добавления. После десятой строки блокируем кнопку, а первое поле
  // возвращаем для установки фокуса.
  group.insertBefore(row, addButton);
  addButton.disabled = position >= 10;
  return row.querySelector("input");
}

// Открываем запись подходов для конкретной тренировки. Сохраняем её ID, чтобы отправить результат на
// нужный маршрут.
function openRecord(workout) {
  recordingId = workout.id;
  byId("record-title").textContent = workout.name;
  recordForm.querySelector(".form-error").textContent = "";
  // Берём завершённые записи до даты тренировки включительно. Для каждого упражнения ищем первый
  // подходящий прошлый результат в истории от новых к старым.
  const history = state.workouts.filter((item) => item.completed && item.day <= workout.day);
  byId("record-exercises").replaceChildren(...workout.exercises.map((exercise) => {
    const group = element("fieldset", "", "exercise-group");
    group.append(element("legend", exercise.name));
    const previous = history
      .map((item) => item.exercises.find((entry) =>
        entry.name.toLocaleLowerCase("ru") === exercise.name.toLocaleLowerCase("ru") && entry.sets.length))
      .find(Boolean);
    // Показываем прошлые подходы как подсказку, если есть совпадение. Каждому упражнению сразу добавляем
    // одну строку ввода.
    if (previous) {
      group.append(element("p", "Прошлый раз: " + previous.sets.map(formatSet).join(" · "), "muted"));
    }
    const addButton = button("＋ Подход", "quiet", () => addSet(group, addButton).focus());
    group.append(addButton);
    addSet(group, addButton);
    return group;
  }));
  // Показываем заполненный диалог поверх текущей вкладки.
  recordDialog.showModal();
}

// Общий обработчик сохранения используется и для плана, и для результатов. Он выбирает место для ошибки
// и защищает кнопку от повторной отправки до ответа.
async function submitForm(form, path, readData, view) {
  const submit = form.querySelector('[type="submit"]');
  const error = form.querySelector('[data-save-error]') ?? form.querySelector(".form-error");
  error.textContent = "";
  submit.disabled = true;
  // Читаем данные формы, отправляем на сервер и заменяем локальное состояние ответом. При успехе закрываем
  // диалог, если форма находится в нём.
  try {
    const data = readData();
    state = await request(path, data);
    form.closest("dialog")?.close();
    // Для новой записи переводим календарь на сохранённую дату и очищаем конструктор для следующего ввода.
    if (view === "plan") {
      selectedDay = data.day;
      showMonth(data.day);
      resetPlan(data.day);
    }
    // Перерисовываем экран и показываем вкладку с результатом операции. Ошибка остаётся около формы, а
    // кнопка включается при любом исходе.
    render();
    switchView(view);
    byId("status").textContent = view === "history" ? "Тренировка сохранена в истории." : "Тренировка добавлена в план.";
  } catch (problem) {
    error.textContent = problem.message;
  } finally {
    submit.disabled = false;
  }
}

// Сбрасываем ошибки, текст отчёта и ссылку, чтобы старый предпросмотр не остался после смены периода.
function resetExportPreview() {
  byId("export-error").textContent = "";
  byId("export-status").textContent = "";
  byId("export-result").hidden = true;
  exportPreview.value = "";
  exportLink.removeAttribute("href");
}

// Открываем окно экспорта. По умолчанию подставляем дату самой свежей завершённой тренировки или
// сегодняшнюю дату.
byId("open-export").addEventListener("click", () => {
  exportForm.reset();
  const recent = state.workouts.find((workout) => workout.completed);
  exportForm.elements.day.value = recent?.day ?? state.today;
  resetExportPreview();
  byId("export-dialog").showModal();
});

// При смене полей убираем старый результат. При отправке отменяем обычное действие формы и делаем запрос
// к API.
exportForm.addEventListener("change", resetExportPreview);
exportForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = exportForm.querySelector('[type="submit"]');
  const day = exportForm.elements.day.value;
  const period = exportForm.elements.period.value;
  resetExportPreview();
  submit.disabled = true;
  // Получаем текст и путь к файлу. Сверяем дату и период с текущими полями, чтобы устаревший успешный
  // ответ не показал отчёт для другого выбора.
  try {
    const report = await request("export", { day, period });
    if (day !== exportForm.elements.day.value || period !== exportForm.elements.period.value) return;
    // Подставляем Markdown и строим полный URL для ссылки скачивания. После этого показываем блок
    // предпросмотра.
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

// Проверяем поддержку встроенного скачивания в Telegram. Для совместимого клиента используем
// downloadFile по HTTPS, а иначе ссылка открывается обычным способом.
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

// Пробуем записать Markdown в буфер обмена. При отказе выделяем текст для ручного копирования.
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

// При сохранении плана собираем дату, название и копию списка. Копия позволяет включить черновик
// упражнения без изменения выбранных строк формы.
planForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!state) return;
  submitForm(planForm, "workouts", () => {
    const data = new FormData(planForm);
    const exercises = selectedExercises.slice();
    const draft = customExercise.value.trim();
    // Добавляем введённый черновик, если такого названия ещё нет и лимит позволяет. Без упражнений форму не
    // отправляем.
    if (draft && !exercises.some((name) => exerciseKey(name) === exerciseKey(draft))) {
      if (exercises.length >= state.exercise_limit) throw new Error("Убери одно упражнение, чтобы добавить своё.");
      exercises.push(draft);
    }
    if (!exercises.length) throw new Error("Выбери хотя бы одно упражнение.");
    return { day: data.get("day"), name: data.get("name"), exercises };
  }, "plan");
});

// Добавляем своё упражнение кнопкой или Enter. Во время ввода через редактор композиции Enter оставляем
// системе ввода.
byId("add-custom").addEventListener("click", addCustomExercise);
customExercise.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  addCustomExercise();
});
// Перерисовываем каталог по мере поиска. Enter в поиске не отправляет всю форму.
exerciseSearch.addEventListener("input", () => { if (state) renderCatalog(); });
exerciseSearch.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) event.preventDefault();
});

// Отправляем подходы по ID тренировки. Каждое упражнение даёт отдельный массив в том же порядке, что и в
// плане.
recordForm.addEventListener("submit", (event) => {
  event.preventDefault();
  submitForm(recordForm, "workouts/" + recordingId + "/complete", () => {
    const sets = Array.from(recordForm.querySelectorAll(".exercise-group"), (group) => {
      const results = [];
      // Пропускаем полностью пустые строки и показываем ошибку для частично заполненных. В заполненных строках
      // преобразуем значения полей в числа.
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

// Подключаем кнопки вкладок и закрытия диалогов к их обработчикам.
for (const tab of tabs) tab.addEventListener("click", () => switchView(tab.dataset.view));
for (const close of document.querySelectorAll(".close")) {
  close.addEventListener("click", () => close.closest("dialog").close());
}
// Подключаем открытие конструктора, перелистывание месяца и сброс выбранной даты.
createButton.addEventListener("click", () => openPlan());
byId("previous-month").addEventListener("click", () => moveMonth(-1));
byId("next-month").addEventListener("click", () => moveMonth(1));
byId("clear-day").addEventListener("click", () => {
  selectedDay = null;
  renderCalendar();
  renderPlan();
});
// При смене упражнения или метрики пересобираем ряд графика. При изменении размера окна достаточно
// перерисовать его с текущими точками.
byId("progress-exercise").addEventListener("change", renderSeries);
byId("progress-metric").addEventListener("change", renderSeries);
window.addEventListener("resize", paintProgress);
// Запрашиваем загрузку примера и после ответа показываем текущий день. Если запрос завершился ошибкой,
// возвращаем возможность нажать кнопку.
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

// При запуске получаем ID профиля из localStorage. Если его ещё нет, генерируем UUID и сохраняем для
// следующих открытий в том же хранилище.
async function start() {
  const status = byId("status");
  status.textContent = "Загружаем тренировки…";
  try {
    profile = localStorage.getItem("workout-profile");
    if (!profile) {
      profile = crypto.randomUUID();
      localStorage.setItem("workout-profile", profile);
    }
    // Запрашиваем начальные данные, выставляем календарь по дате сервера и отображаем дневник. Если что-то
    // пошло не так, выводим причину в строке статуса.
    state = await request("state");
    showMonth(state.today);
    render();
    status.textContent = "";
  } catch (error) {
    status.textContent = "Не удалось открыть дневник. " + error.message;
  }
}

// Сообщаем Telegram, что интерфейс готов к показу. При открытии в браузере окно Telegram WebApp может
// отсутствовать.
function markTelegramReady() {
  window.Telegram?.WebApp?.ready();
}

// Проверяем готовность сразу и повторяем её после загрузки асинхронного SDK Telegram. Отдельно запускаем
// загрузку дневника.
byId("telegram-sdk").addEventListener("load", markTelegramReady);
markTelegramReady();
start();
