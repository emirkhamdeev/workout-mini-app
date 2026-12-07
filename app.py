# Сервер принимает HTTP-запросы от интерфейса и хранит тренировки в SQLite. Модули ниже разбирают
# параметры запуска, JSON, даты и адреса запросов.
import argparse
import json
import math
import re
import sqlite3
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

# Экспорт вынесен в отдельный модуль. Отсюда берём сборку отчёта, допустимые периоды и временное
# хранилище файлов.
from export_md import ExportDownloads, PERIODS, build_report


# Находим папку скрипта по __file__, чтобы путь к базе и статическим файлам не зависел от папки, из
# которой запустили Python.
ROOT = Path(__file__).resolve().parent
# Фиксируем московское время UTC+3. По нему сервер определяет, какая дата считается сегодняшней.
MOSCOW = timezone(timedelta(hours=3))
# Словарь группирует названия упражнений по мышцам. Интерфейс использует эти группы в каталоге
# конструктора.
EXERCISE_GROUPS = {
    "Грудь": (
        "Жим штанги лёжа", "Жим гантелей лёжа", "Жим гантелей на наклонной скамье",
        "Сведение рук в кроссовере", "Разведение гантелей лёжа",
        "Жим в тренажёре на грудь", "Отжимания",
    ),
    "Спина": (
        "Подтягивания", "Подтягивания обратным хватом", "Тяга верхнего блока",
        "Тяга горизонтального блока", "Тяга штанги в наклоне", "Тяга гантели в наклоне",
        "Тяга Т-грифа", "Становая тяга", "Гиперэкстензия",
    ),
    "Ноги и ягодицы": (
        "Приседания со штангой", "Приседания с гантелью", "Жим ногами",
        "Гакк-приседания", "Выпады", "Болгарские сплит-приседания",
        "Румынская тяга", "Ягодичный мост", "Разгибание ног в тренажёре",
        "Сгибание ног в тренажёре", "Подъём на носки", "Подъём на носки сидя",
    ),
    "Плечи": (
        "Жим гантелей сидя", "Жим штанги стоя", "Жим Арнольда",
        "Подъём гантелей через стороны", "Подъём гантелей перед собой",
        "Разведение гантелей в наклоне", "Тяга каната к лицу",
    ),
    "Бицепс": (
        "Сгибание рук с гантелями", "Сгибание рук со штангой", "Молотковые сгибания",
        "Сгибание рук на скамье Скотта", "Сгибание рук на нижнем блоке",
        "Концентрированное сгибание руки",
    ),
    "Трицепс": (
        "Разгибание рук на верхнем блоке", "Разгибание рук с канатом",
        "Французский жим лёжа", "Разгибание гантели из-за головы",
        "Жим штанги узким хватом", "Отжимания на брусьях",
    ),
    "Пресс и корпус": (
        "Скручивания", "Обратные скручивания", "Подъём коленей в висе",
        "Подъём ног в висе", "Скручивания на верхнем блоке", "Ролик для пресса",
        "Боковые наклоны с гантелью",
    ),
}
# Из всех групп собираем плоский каталог, а рядом задаём максимальное число упражнений в одной
# тренировке.
EXERCISES = tuple(name for group in EXERCISE_GROUPS.values() for name in group)
WORKOUT_EXERCISE_LIMIT = 20
# Сопоставляем известные URL с файлами из static и типами содержимого. Браузер по типу понимает, как
# обработать ответ.
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/gym.jpg": ("gym.jpg", "image/jpeg"),
    "/mentzer-icon.jpg": ("mentzer-icon.jpg", "image/jpeg"),
}
# Регулярные выражения задают формат ID профиля и двух маршрутов. Группы в скобках извлекают ID
# тренировки или токен скачивания.
PROFILE_PATTERN = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
COMPLETE_PATH = re.compile(r"/api/workouts/([1-9][0-9]{0,17})/complete")
DOWNLOAD_PATH = re.compile(r"/download/([A-Za-z0-9_-]{32})")
# Схема SQLite создаёт три связанные таблицы. В workouts лежат дата и состояние тренировки, в
# workout_exercises — упражнения с порядком, в sets — вес и повторы для конкретного упражнения.
SCHEMA = """
CREATE TABLE IF NOT EXISTS workouts (
    id INTEGER PRIMARY KEY,
    profile TEXT NOT NULL,
    day TEXT NOT NULL,
    name TEXT NOT NULL,
    completed INTEGER NOT NULL DEFAULT 0,
    demo INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS workouts_profile ON workouts(profile);
CREATE TABLE IF NOT EXISTS workout_exercises (
    workout_id INTEGER NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (workout_id, position)
);
CREATE TABLE IF NOT EXISTS sets (
    workout_id INTEGER NOT NULL,
    exercise_position INTEGER NOT NULL,
    position INTEGER NOT NULL,
    weight REAL NOT NULL,
    reps INTEGER NOT NULL,
    PRIMARY KEY (workout_id, exercise_position, position),
    FOREIGN KEY (workout_id, exercise_position)
        REFERENCES workout_exercises(workout_id, position) ON DELETE CASCADE
);
"""


# Храним текст ошибки вместе с HTTP-статусом. Обработчик запроса преобразует такое исключение в
# JSON-ответ.
class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


# Открываем соединение с файлом SQLite. Row даёт доступ к колонкам по имени, а PRAGMA включает проверку
# связей между таблицами на этом соединении.
def connect(database):
    db = sqlite3.connect(database)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


# Возвращаем дату без времени в часовом поясе дневника. Её используют при планировании и проверке, что
# тренировку уже можно начать.
def today():
    return datetime.now(MOSCOW).date()


# Создаём запись в плане и связываем с ней выбранные упражнения. Границы транзакции задаёт вызывающий
# код.
def plan_workout(db, profile, day, name, exercises, *, demo=False):
    # Сначала записываем общие данные и получаем ID новой тренировки. Знаки вопроса в SQL подставляют
    # значения из отдельного кортежа.
    cursor = db.execute(
        "INSERT INTO workouts (profile, day, name, demo) VALUES (?, ?, ?, ?)",
        (profile, day, name, demo),
    )
    workout_id = cursor.lastrowid
    # Одним executemany вставляем упражнения с ID тренировки. enumerate даёт позицию каждого упражнения в
    # списке.
    db.executemany(
        "INSERT INTO workout_exercises (workout_id, position, name) VALUES (?, ?, ?)",
        [(workout_id, position, exercise) for position, exercise in enumerate(exercises)],
    )
    return workout_id


# Помечаем тренировку завершённой и сохраняем её подходы в рамках одной транзакции.
def finish_workout(db, profile, workout_id, exercise_sets):
    # UPDATE меняет только незавершённую запись нужного профиля. Ноль обновлённых строк приводит к ответу
    # 409.
    updated = db.execute(
        "UPDATE workouts SET completed = 1 WHERE id = ? AND profile = ? AND completed = 0",
        (workout_id, profile),
    )
    if not updated.rowcount:
        raise RequestError(HTTPStatus.CONFLICT, "Тренировка уже завершена.")
    # Преобразуем вложенные списки в строки для SQLite. Внешний enumerate даёт позицию упражнения,
    # внутренний — номер подхода.
    db.executemany(
        "INSERT INTO sets (workout_id, exercise_position, position, weight, reps) "
        "VALUES (?, ?, ?, ?, ?)",
        [
            (workout_id, exercise, position, weight, reps)
            for exercise, rows in enumerate(exercise_sets)
            for position, (weight, reps) in enumerate(rows)
        ],
    )


# Читаем тренировки профиля и собираем из строк таблиц вложенный список для интерфейса.
def list_workouts(db, profile):
    result = {}
    # JOIN берёт упражнения каждой тренировки, а LEFT JOIN оставляет упражнения без подходов в выдаче.
    # Сортировка сохраняет порядок упражнений и подходов внутри записи.
    rows = db.execute(
        """
        SELECT w.id, w.day, w.name, w.completed, w.demo,
               e.position AS exercise_position, e.name AS exercise,
               s.weight, s.reps
        FROM workouts w
        JOIN workout_exercises e ON e.workout_id = w.id
        LEFT JOIN sets s ON s.workout_id = w.id AND s.exercise_position = e.position
        WHERE w.profile = ?
        ORDER BY w.day DESC, w.id DESC, e.position, s.position
        """,
        (profile,),
    )
    # Обрабатываем по одной строке запроса. setdefault возвращает уже созданную тренировку или создаёт её
    # при первом появлении ID.
    for row in rows:
        workout = result.setdefault(row["id"], {
            "id": row["id"], "day": row["day"], "name": row["name"],
            "completed": bool(row["completed"]), "demo": bool(row["demo"]),
            "exercises": [],
        })
        # Благодаря сортировке очередная позиция добавляется в список один раз. Подход добавляем, только если
        # LEFT JOIN вернул число повторений.
        position = row["exercise_position"]
        if position == len(workout["exercises"]):
            workout["exercises"].append({"name": row["exercise"], "sets": []})
        if row["reps"] is not None:
            workout["exercises"][position]["sets"].append({
                "weight": row["weight"], "reps": row["reps"],
            })
    return list(result.values())


# Строим данные для графика. Для каждого упражнения и дня оставляем максимальный вес или максимум
# повторений с собственным весом.
def exercise_progress(workouts):
    exercises = {}
    # Записи приходят от новых к старым, поэтому для графика обходим их в обратном порядке. Запланированные
    # тренировки пропускаем.
    for workout in reversed(workouts):
        if not workout["completed"]:
            continue
        day = workout["day"]
        # Группируем упражнения с подходами по названию через casefold, чтобы варианты с разным регистром попали
        # в один ряд.
        for exercise in workout["exercises"]:
            if not exercise["sets"]:
                continue
            name = exercise["name"]
            series = exercises.setdefault(name.casefold(), {"name": name, "weight": {}, "reps": {}})
            # Положительный вес учитываем в ряду веса, нулевой — в ряду повторений. max сохраняет лучший результат
            # за дату.
            for entry in exercise["sets"]:
                metric, value = ("weight", entry["weight"]) if entry["weight"] > 0 else ("reps", entry["reps"])
                results = series[metric]
                results[day] = max(results.get(day, value), value)
    return list(exercises.values())


# Проверяем, что дата пришла строкой в формате ГГГГ-ММ-ДД. После разбора сравниваем её с обратным
# преобразованием в ISO.
def parse_day(value):
    if not isinstance(value, str):
        raise ValueError
    day = date.fromisoformat(value)
    if day.isoformat() != value:
        raise ValueError
    return day


# Проверяем поля будущей тренировки перед записью в базу. На выходе возвращаем дату и названия с
# обрезанными пробелами по краям.
def require_plan(data):
    day, name, exercises = data.get("day"), data.get("name"), data.get("exercises")
    try:
        # Проверяем существование даты, длину названия и число упражнений. Затем проверяем тип и длину каждого
        # названия.
        parse_day(day)
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 60:
            raise ValueError
        if not isinstance(exercises, list) or not 1 <= len(exercises) <= WORKOUT_EXERCISE_LIMIT:
            raise ValueError
        if any(not isinstance(item, str) or not 1 <= len(item.strip()) <= 60 for item in exercises):
            raise ValueError
        # Убираем пробелы по краям и считаем уникальные названия без учёта регистра. Меньшее число уникальных
        # имён означает повтор.
        cleaned = [item.strip() for item in exercises]
        if len({item.casefold() for item in cleaned}) != len(cleaned):
            raise ValueError
    # Любое нарушение в этом блоке превращаем в ответ 400 с текстом для формы.
    except ValueError:
        raise RequestError(
            HTTPStatus.BAD_REQUEST,
            f"Укажи дату, название и от 1 до {WORKOUT_EXERCISE_LIMIT} разных упражнений. "
            "Максимум 60 символов в названии.",
        )
    return day, name.strip(), cleaned


# Проверяем подходы для завершения тренировки. Порядок групп в JSON должен совпадать с порядком
# упражнений в плане.
def require_sets(data, exercise_count):
    groups = data.get("sets")
    message = "Введи хотя бы один подход. Вес от 0 до 1000 кг, повторения от 1 до 999."
    # Требуем по одной группе на упражнение. Пустая группа допустима и означает, что упражнение пропустили.
    if not isinstance(groups, list) or len(groups) != exercise_count:
        raise RequestError(HTTPStatus.BAD_REQUEST, message)
    result = []
    # Ограничиваем число подходов в каждой группе. Вес должен быть конечным числом от 0 до 1000, повторения
    # — целым числом от 1 до 999.
    for group in groups:
        if not isinstance(group, list) or len(group) > 10:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Можно записать до 10 подходов на упражнение.")
        rows = []
        for row in group:
            weight = row.get("weight") if isinstance(row, dict) else None
            reps = row.get("reps") if isinstance(row, dict) else None
            if (type(weight) not in (int, float) or not 0 <= weight <= 1000
                    or not math.isfinite(weight) or type(reps) is not int or not 1 <= reps <= 999):
                raise RequestError(HTTPStatus.BAD_REQUEST, message)
            rows.append((weight, reps))
        result.append(rows)
    # Из всех групп хотя бы одна должна содержать подход, иначе сохранять результат тренировки нечего.
    if not any(result):
        raise RequestError(HTTPStatus.BAD_REQUEST, message)
    return result


# Добавляем пример истории и плана для текущего профиля. Эти записи помечаются флагом demo.
def add_demo(db, profile):
    # Начинаем запись до проверки, чтобы два одновременных запроса не создали дубликаты.
    db.execute("BEGIN IMMEDIATE")
    # Если у профиля уже есть демозаписи, завершаем операцию до повторного наполнения истории.
    if db.execute("SELECT 1 FROM workouts WHERE profile = ? AND demo = 1", (profile,)).fetchone():
        return
    # Создаём примеры за четыре прошлые даты через те же функции, что и обычные тренировки. Вес жима и
    # повторы в подтягиваниях дают два показателя на графиках.
    demo_exercises = ["Жим штанги лёжа", "Подтягивания"]
    for days_ago, weight, reps in [(20, 50, 4), (13, 55, 5), (7, 52.5, 5), (2, 60, 6)]:
        day = (today() - timedelta(days=days_ago)).isoformat()
        workout_id = plan_workout(db, profile, day, "Верх тела", demo_exercises, demo=True)
        finish_workout(db, profile, workout_id, [[(weight, 8), (weight, 7)], [(0, reps), (0, reps - 1)]])
    # Отдельная запись на сегодня остаётся в плане, чтобы можно было показать форму подходов.
    plan_workout(db, profile, today().isoformat(), "Верх тела", demo_exercises, demo=True)


# Обработчик получает HTTP-запросы. Методы do_GET, do_HEAD и do_POST вызывает стандартный сервер Python.
class AppHandler(BaseHTTPRequestHandler):
    # Общая отправка ответа. Сначала передаём статус и заголовки, затем байты содержимого.
    def send_data(self, status, content_type, body, headers=()):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        # Подключаем дополнительные заголовки по требованию маршрута. Для HEAD отправляем только заголовки.
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    # Преобразуем данные Python в JSON и кодируем их в UTF-8. ensure_ascii=False сохраняет русские буквы в
    # читаемом виде.
    def send_json(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_data(status, "application/json; charset=utf-8", body)

    # Отделяем путь от параметров URL и выбираем обработчик: файл интерфейса, загрузка отчёта или API.
    def do_GET(self):
        path = urlsplit(self.path).path
        download = DOWNLOAD_PATH.fullmatch(path)
        if path in STATIC:
            name, content_type = STATIC[path]
            self.send_data(HTTPStatus.OK, content_type, (ROOT / "static" / name).read_bytes())
        elif download:
            self.send_export(download[1])
        else:
            self.handle_api("GET", path)

    # Используем тот же маршрут, что и для GET. send_data сам пропустит тело для HEAD.
    def do_HEAD(self):
        self.do_GET()

    # Направляем POST в API, передавая только путь из URL и метод.
    def do_POST(self):
        self.handle_api("POST", urlsplit(self.path).path)

    # В журнале заменяем содержимое ссылки на скачивание многоточием, чтобы токен отчёта не попадал в вывод
    # сервера.
    def log_request(self, code="-", size="-"):
        if self.path.startswith("/download/"):
            self.log_message("%s /download/… %s", self.command, code)
        else:
            super().log_request(code, size)

    # Ищем Markdown по временному токену. Если файл недоступен, сообщаем интерфейсу, что отчёт нужно
    # подготовить заново.
    def send_export(self, token):
        report = self.server.downloads.get(token)
        if report is None:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Ссылка истекла. Подготовь отчёт заново."})
            return
        # Отдаём текст как вложение с именем файла. Заголовок CORS разрешает чтение ответа с указанного адреса
        # Telegram Web.
        filename, content = report
        self.send_data(HTTPStatus.OK, "text/markdown; charset=utf-8", content.encode("utf-8"), (
            ("Content-Disposition", f'attachment; filename="{filename}"'),
            ("Access-Control-Allow-Origin", "https://web.telegram.org"),
        ))

    # Готовим отчёт для профиля. Сначала проверяем период и дату, затем читаем историю и собираем Markdown.
    def prepare_export(self, profile, data):
        period = data.get("period")
        try:
            if not isinstance(period, str) or period not in PERIODS:
                raise ValueError
            day = parse_day(data.get("day"))
        except ValueError:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Выбери дату и период отчёта.")
        # Закрываем соединение с SQLite после чтения. Если подходящих завершённых тренировок нет, отвечаем
        # ошибкой 404.
        with closing(connect(self.server.database)) as db:
            report = build_report(list_workouts(db, profile), period, day)
        if report is None:
            raise RequestError(HTTPStatus.NOT_FOUND, "За этот период нет завершённых тренировок.")
        # Кладём отчёт во временное хранилище и возвращаем путь для скачивания и текст для предпросмотра.
        filename, content = report
        token = self.server.downloads.add(filename, content)
        self.send_json(HTTPStatus.OK, {"filename": filename, "markdown": content, "path": "download/" + token})

    # Принимаем тело POST в формате JSON. Ограничиваем его размер и проверяем, что на верхнем уровне
    # получился словарь.
    def read_json(self):
        if self.headers.get_content_type() != "application/json":
            raise RequestError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "Ожидается JSON.")
        # Из Content-Length берём объём чтения. Неверный размер, синтаксис JSON или форма данных приводят к
        # ответу 400.
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 20000:
                raise ValueError
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise ValueError
            return data
        except ValueError:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Некорректный запрос.")

    # Основной вход в API. Он проверяет маршрут, HTTP-метод и ID профиля, а затем выполняет нужное действие.
    def handle_api(self, method, path):
        completion = COMPLETE_PATH.fullmatch(path)
        known_path = path in ("/api/state", "/api/workouts", "/api/demo", "/api/export") or completion
        try:
            # Неизвестный путь даёт 404. Чтение состояния использует GET, а остальные известные маршруты ожидают
            # POST.
            if not known_path:
                raise RequestError(HTTPStatus.NOT_FOUND, "Страница не найдена.")
            if (method == "GET") != (path == "/api/state"):
                raise RequestError(HTTPStatus.METHOD_NOT_ALLOWED, "Метод не поддерживается.")
            # Берём ID профиля из заголовка браузера и проверяем его формат. Этот ID определяет, записи какого
            # профиля читать или менять.
            profile = self.headers.get("X-Workout-Profile", "")
            if not PROFILE_PATTERN.fullmatch(profile):
                raise RequestError(HTTPStatus.BAD_REQUEST, "Не удалось открыть хранилище тренировок.")
            data = self.read_json() if method == "POST" else {}
            # Подготовка экспорта возвращает свой ответ, поэтому выходим после вызова prepare_export.
            if path == "/api/export":
                self.prepare_export(profile, data)
                return
            # Внутренний контекст db управляет транзакцией: фиксирует изменения при успехе и откатывает при
            # исключении. Внешний closing закрывает соединение.
            with closing(connect(self.server.database)) as db, db:
                # Для нового плана сначала проверяем форму, затем вставляем тренировку. Демо добавляем отдельной
                # функцией.
                if path == "/api/workouts":
                    plan_workout(db, profile, *require_plan(data))
                elif path == "/api/demo":
                    add_demo(db, profile)
                # Маршрут завершения содержит ID тренировки. По нему и профилю находим запись, затем проверяем, что дата
                # уже наступила.
                elif completion:
                    workout_id = int(completion[1])
                    workout = db.execute(
                        "SELECT day FROM workouts WHERE id = ? AND profile = ?", (workout_id, profile)
                    ).fetchone()
                    if workout is None:
                        raise RequestError(HTTPStatus.NOT_FOUND, "Тренировка не найдена.")
                    if workout["day"] > today().isoformat():
                        raise RequestError(HTTPStatus.BAD_REQUEST, "Дата тренировки ещё не наступила.")
                    # Считаем упражнения, чтобы проверить число групп подходов. После проверки завершаем тренировку и
                    # записываем результаты.
                    count = db.execute(
                        "SELECT COUNT(*) FROM workout_exercises WHERE workout_id = ?", (workout_id,)
                    ).fetchone()[0]
                    finish_workout(db, profile, workout_id, require_sets(data, count))
                # После чтения или изменения собираем свежий снимок для интерфейса: план, историю, каталог, серверную
                # дату и данные графиков.
                workouts = list_workouts(db, profile)
                result = {
                    "workouts": workouts, "catalog": EXERCISES, "today": today().isoformat(),
                    "catalog_groups": EXERCISE_GROUPS, "exercise_limit": WORKOUT_EXERCISE_LIMIT,
                    "progress": exercise_progress(workouts),
                }
            # Успешный ответ отправляется после выхода из транзакции. Ошибки запроса возвращаются в JSON с их
            # HTTP-статусами.
            self.send_json(HTTPStatus.OK, result)
        except RequestError as error:
            self.send_json(error.status, {"error": str(error)})


# Точка запуска сервера. Читаем порт и путь к базе из аргументов командной строки.
def main():
    parser = argparse.ArgumentParser(description="Локальный сервер дневника тренировок")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--db", type=Path, default=ROOT / "workouts.sqlite3")
    args = parser.parse_args()
    # Создаём таблицы и индекс, если их ещё нет. Базу открываем до начала приёма запросов.
    with closing(connect(args.db)) as db, db:
        db.executescript(SCHEMA)
    # Запускаем сервер на локальном адресе 127.0.0.1. Обработчики запросов получают путь к базе и общее
    # хранилище отчётов через server.
    with ThreadingHTTPServer(("127.0.0.1", args.port), AppHandler) as server:
        server.database = args.db
        server.downloads = ExportDownloads()
        print(f"Дневник тренировок: http://127.0.0.1:{server.server_port}", flush=True)
        # Сервер ждёт запросы до Ctrl+C. При выходе из with сокет закрывается.
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


# Вызываем main при запуске python3 app.py. При импорте модуля можно использовать его функции отдельно.
if __name__ == "__main__":
    main()
