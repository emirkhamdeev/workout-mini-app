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

from export_md import ExportDownloads, PERIODS, build_report


ROOT = Path(__file__).resolve().parent
MOSCOW = timezone(timedelta(hours=3))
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
EXERCISES = tuple(name for group in EXERCISE_GROUPS.values() for name in group)
WORKOUT_EXERCISE_LIMIT = 20
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/gym.jpg": ("gym.jpg", "image/jpeg"),
    "/mentzer-icon.jpg": ("mentzer-icon.jpg", "image/jpeg"),
}
PROFILE_PATTERN = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
COMPLETE_PATH = re.compile(r"/api/workouts/([1-9][0-9]{0,17})/complete")
DOWNLOAD_PATH = re.compile(r"/download/([A-Za-z0-9_-]{32})")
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


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def connect(database):
    db = sqlite3.connect(database)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def today():
    return datetime.now(MOSCOW).date()


def plan_workout(db, profile, day, name, exercises, *, demo=False):
    cursor = db.execute(
        "INSERT INTO workouts (profile, day, name, demo) VALUES (?, ?, ?, ?)",
        (profile, day, name, demo),
    )
    workout_id = cursor.lastrowid
    db.executemany(
        "INSERT INTO workout_exercises (workout_id, position, name) VALUES (?, ?, ?)",
        [(workout_id, position, exercise) for position, exercise in enumerate(exercises)],
    )
    return workout_id


def finish_workout(db, profile, workout_id, exercise_sets):
    updated = db.execute(
        "UPDATE workouts SET completed = 1 WHERE id = ? AND profile = ? AND completed = 0",
        (workout_id, profile),
    )
    if not updated.rowcount:
        raise RequestError(HTTPStatus.CONFLICT, "Тренировка уже завершена.")
    db.executemany(
        "INSERT INTO sets (workout_id, exercise_position, position, weight, reps) "
        "VALUES (?, ?, ?, ?, ?)",
        [
            (workout_id, exercise, position, weight, reps)
            for exercise, rows in enumerate(exercise_sets)
            for position, (weight, reps) in enumerate(rows)
        ],
    )


def list_workouts(db, profile):
    result = {}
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
    for row in rows:
        workout = result.setdefault(row["id"], {
            "id": row["id"], "day": row["day"], "name": row["name"],
            "completed": bool(row["completed"]), "demo": bool(row["demo"]),
            "exercises": [],
        })
        position = row["exercise_position"]
        if position == len(workout["exercises"]):
            workout["exercises"].append({"name": row["exercise"], "sets": []})
        if row["reps"] is not None:
            workout["exercises"][position]["sets"].append({
                "weight": row["weight"], "reps": row["reps"],
            })
    return list(result.values())


def exercise_progress(workouts):
    exercises = {}
    for workout in reversed(workouts):
        if not workout["completed"]:
            continue
        day = workout["day"]
        for exercise in workout["exercises"]:
            if not exercise["sets"]:
                continue
            name = exercise["name"]
            series = exercises.setdefault(name.casefold(), {"name": name, "weight": {}, "reps": {}})
            for entry in exercise["sets"]:
                metric, value = ("weight", entry["weight"]) if entry["weight"] > 0 else ("reps", entry["reps"])
                results = series[metric]
                results[day] = max(results.get(day, value), value)
    return list(exercises.values())


def parse_day(value):
    if not isinstance(value, str):
        raise ValueError
    day = date.fromisoformat(value)
    if day.isoformat() != value:
        raise ValueError
    return day


def require_plan(data):
    day, name, exercises = data.get("day"), data.get("name"), data.get("exercises")
    try:
        parse_day(day)
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 60:
            raise ValueError
        if not isinstance(exercises, list) or not 1 <= len(exercises) <= WORKOUT_EXERCISE_LIMIT:
            raise ValueError
        if any(not isinstance(item, str) or not 1 <= len(item.strip()) <= 60 for item in exercises):
            raise ValueError
        cleaned = [item.strip() for item in exercises]
        if len({item.casefold() for item in cleaned}) != len(cleaned):
            raise ValueError
    except ValueError:
        raise RequestError(
            HTTPStatus.BAD_REQUEST,
            f"Укажи дату, название и от 1 до {WORKOUT_EXERCISE_LIMIT} разных упражнений. "
            "Максимум 60 символов в названии.",
        )
    return day, name.strip(), cleaned


def require_sets(data, exercise_count):
    groups = data.get("sets")
    message = "Введи хотя бы один подход. Вес от 0 до 1000 кг, повторения от 1 до 999."
    if not isinstance(groups, list) or len(groups) != exercise_count:
        raise RequestError(HTTPStatus.BAD_REQUEST, message)
    result = []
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
    if not any(result):
        raise RequestError(HTTPStatus.BAD_REQUEST, message)
    return result


def add_demo(db, profile):
    # Начинаем запись до проверки, чтобы два одновременных запроса не создали дубликаты.
    db.execute("BEGIN IMMEDIATE")
    if db.execute("SELECT 1 FROM workouts WHERE profile = ? AND demo = 1", (profile,)).fetchone():
        return
    demo_exercises = ["Жим штанги лёжа", "Подтягивания"]
    for days_ago, weight, reps in [(20, 50, 4), (13, 55, 5), (7, 52.5, 5), (2, 60, 6)]:
        day = (today() - timedelta(days=days_ago)).isoformat()
        workout_id = plan_workout(db, profile, day, "Верх тела", demo_exercises, demo=True)
        finish_workout(db, profile, workout_id, [[(weight, 8), (weight, 7)], [(0, reps), (0, reps - 1)]])
    plan_workout(db, profile, today().isoformat(), "Верх тела", demo_exercises, demo=True)


class AppHandler(BaseHTTPRequestHandler):
    def send_data(self, status, content_type, body, headers=()):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_data(status, "application/json; charset=utf-8", body)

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

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        self.handle_api("POST", urlsplit(self.path).path)

    def log_request(self, code="-", size="-"):
        if self.path.startswith("/download/"):
            self.log_message("%s /download/… %s", self.command, code)
        else:
            super().log_request(code, size)

    def send_export(self, token):
        report = self.server.downloads.get(token)
        if report is None:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Ссылка истекла. Подготовь отчёт заново."})
            return
        filename, content = report
        self.send_data(HTTPStatus.OK, "text/markdown; charset=utf-8", content.encode("utf-8"), (
            ("Content-Disposition", f'attachment; filename="{filename}"'),
            ("Access-Control-Allow-Origin", "https://web.telegram.org"),
        ))

    def prepare_export(self, profile, data):
        period = data.get("period")
        try:
            if not isinstance(period, str) or period not in PERIODS:
                raise ValueError
            day = parse_day(data.get("day"))
        except ValueError:
            raise RequestError(HTTPStatus.BAD_REQUEST, "Выбери дату и период отчёта.")
        with closing(connect(self.server.database)) as db:
            report = build_report(list_workouts(db, profile), period, day)
        if report is None:
            raise RequestError(HTTPStatus.NOT_FOUND, "За этот период нет завершённых тренировок.")
        filename, content = report
        token = self.server.downloads.add(filename, content)
        self.send_json(HTTPStatus.OK, {"filename": filename, "markdown": content, "path": "download/" + token})

    def read_json(self):
        if self.headers.get_content_type() != "application/json":
            raise RequestError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "Ожидается JSON.")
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

    def handle_api(self, method, path):
        completion = COMPLETE_PATH.fullmatch(path)
        known_path = path in ("/api/state", "/api/workouts", "/api/demo", "/api/export") or completion
        try:
            if not known_path:
                raise RequestError(HTTPStatus.NOT_FOUND, "Страница не найдена.")
            if (method == "GET") != (path == "/api/state"):
                raise RequestError(HTTPStatus.METHOD_NOT_ALLOWED, "Метод не поддерживается.")
            profile = self.headers.get("X-Workout-Profile", "")
            if not PROFILE_PATTERN.fullmatch(profile):
                raise RequestError(HTTPStatus.BAD_REQUEST, "Не удалось открыть хранилище тренировок.")
            data = self.read_json() if method == "POST" else {}
            if path == "/api/export":
                self.prepare_export(profile, data)
                return
            with closing(connect(self.server.database)) as db, db:
                if path == "/api/workouts":
                    plan_workout(db, profile, *require_plan(data))
                elif path == "/api/demo":
                    add_demo(db, profile)
                elif completion:
                    workout_id = int(completion[1])
                    workout = db.execute(
                        "SELECT day FROM workouts WHERE id = ? AND profile = ?", (workout_id, profile)
                    ).fetchone()
                    if workout is None:
                        raise RequestError(HTTPStatus.NOT_FOUND, "Тренировка не найдена.")
                    if workout["day"] > today().isoformat():
                        raise RequestError(HTTPStatus.BAD_REQUEST, "Дата тренировки ещё не наступила.")
                    count = db.execute(
                        "SELECT COUNT(*) FROM workout_exercises WHERE workout_id = ?", (workout_id,)
                    ).fetchone()[0]
                    finish_workout(db, profile, workout_id, require_sets(data, count))
                workouts = list_workouts(db, profile)
                result = {
                    "workouts": workouts, "catalog": EXERCISES, "today": today().isoformat(),
                    "catalog_groups": EXERCISE_GROUPS, "exercise_limit": WORKOUT_EXERCISE_LIMIT,
                    "progress": exercise_progress(workouts),
                }
            self.send_json(HTTPStatus.OK, result)
        except RequestError as error:
            self.send_json(error.status, {"error": str(error)})


def main():
    parser = argparse.ArgumentParser(description="Локальный сервер дневника тренировок")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--db", type=Path, default=ROOT / "workouts.sqlite3")
    args = parser.parse_args()
    with closing(connect(args.db)) as db, db:
        db.executescript(SCHEMA)
    with ThreadingHTTPServer(("127.0.0.1", args.port), AppHandler) as server:
        server.database = args.db
        server.downloads = ExportDownloads()
        print(f"Дневник тренировок: http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
