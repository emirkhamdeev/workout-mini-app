# Модуль определяет границы отчёта, собирает Markdown и временно держит готовые файлы в памяти.
from calendar import monthrange
from datetime import date, timedelta
from re import sub
from secrets import token_urlsafe
from threading import Lock
from time import monotonic


# Связываем значения из формы экспорта с русскими подписями для заголовка отчёта.
PERIODS = {"day": "День", "week": "Неделя", "month": "Месяц"}


# По дате внутри периода находим первую и последнюю дату включительно.
def period_bounds(period, day):
    # Для недели вычитаем номер дня недели и получаем понедельник. Ограничение у date.max защищает расчёт
    # последнего дня у верхней границы дат Python.
    if period == "week":
        first = day - timedelta(days=day.weekday())
        length = min(6, (date.max - first).days)
        return first, first + timedelta(days=length)
    # Для месяца берём первое число и последнее по календарю, включая 29 февраля в високосный год.
    if period == "month":
        return day.replace(day=1), day.replace(day=monthrange(day.year, day.month)[1])
    # Дневной отчёт начинается и заканчивается выбранной датой.
    return day, day


# Сворачиваем пробелы и переносы строк в названиях. Перед символами Markdown добавляем обратную косую
# черту, чтобы названия читались как текст.
def escape_markdown(text):
    return sub(r"([\\`*{}\[\]()_<>#!|&~])", r"\\\1", " ".join(text.split()))


# Собираем имя файла и содержимое по тренировкам профиля. Сначала отбираем завершённые записи внутри
# периода и упорядочиваем по дате и ID.
def build_report(workouts, period, day):
    start, end = (bound.isoformat() for bound in period_bounds(period, day))
    selected = sorted(
        (w for w in workouts if w["completed"] and start <= w["day"] <= end),
        key=lambda w: (w["day"], w["id"]),
    )
    # Возвращаем None при пустой выборке. Обработчик сервера превращает результат в сообщение для формы
    # экспорта.
    if not selected:
        return None

    # Имя файла строим по периоду и начальной дате. В заголовок отчёта добавляем границы периода и число
    # тренировок.
    filename = f"workouts-{period}-{start}.md"
    label = start if start == end else f"{start} — {end}"
    lines = [
        "# Дневник тренировок", "", f"Период: {PERIODS[period]} ({label})",
        f"Завершённых тренировок: {len(selected)}", "",
    ]
    # Идём по отсортированной истории. Заголовок даты добавляем один раз на день, а каждой тренировке даём
    # отдельный заголовок.
    previous_day = None
    for workout in selected:
        if workout["day"] != previous_day:
            previous_day = workout["day"]
            lines.extend([f"## {previous_day}", ""])
        # Помечаем демозаписи и пропускаем пользовательское название через escape_markdown.
        demo = " (демо)" if workout["demo"] else ""
        lines.extend([f"### {escape_markdown(workout['name'])}{demo}", ""])
        # Печатаем список упражнений. При отсутствии подходов добавляем отметку о пропуске и переходим к
        # следующему упражнению.
        for exercise in workout["exercises"]:
            name = escape_markdown(exercise["name"])
            if not exercise["sets"]:
                lines.append(f"- **{name}** — пропущено")
                continue
            lines.append(f"- **{name}**")
            # Нумеруем подходы с единицы. Вес форматируем с десятичной запятой, а ноль обозначаем как собственный
            # вес.
            for position, entry in enumerate(exercise["sets"], 1):
                weight = format(entry["weight"], ".15g").replace(".", ",") + " кг"
                if entry["weight"] == 0:
                    weight = "собственный вес"
                lines.append(f"  {position}. {weight} × {entry['reps']} повт.")
        lines.append("")
    # Склеиваем накопленные строки переносами и возвращаем пару из имени файла и текста.
    return filename, "\n".join(lines)


# Класс связывает короткоживущие URL с уже готовыми отчётами.
class ExportDownloads:
    """Хранит отчёты в памяти на время загрузки через Telegram или браузер."""

    # Ограничиваем срок жизни десятью минутами и держим в хранилище до 128 файлов.
    LIFETIME_SECONDS = 600
    CAPACITY = 128

    # Храним записи в словаре, а доступ из потоков HTTP-сервера защищаем блокировкой Lock.
    def __init__(self):
        self.items = {}
        self.lock = Lock()

    # Генерируем токен для пути скачивания. token_urlsafe даёт строку из символов, подходящих для URL.
    def add(self, filename, content):
        token = token_urlsafe(24)
        # Под блокировкой удаляем истёкшие записи, при заполнении убираем самую раннюю из оставшихся и
        # записываем новый файл со сроком жизни.
        with self.lock:
            now = monotonic()
            self.items = {key: item for key, item in self.items.items() if item[0] > now}
            if len(self.items) >= self.CAPACITY:
                del self.items[next(iter(self.items))]
            self.items[token] = (now + self.LIFETIME_SECONDS, filename, content)
        return token

    # При скачивании ищем токен под блокировкой. Если такой записи нет или время вышло, возвращаем None.
    # Иначе отдаём имя файла и текст.
    def get(self, token):
        with self.lock:
            item = self.items.get(token)
            if item is None:
                return None
            expires, filename, content = item
            if expires <= monotonic():
                del self.items[token]
                return None
            return filename, content
