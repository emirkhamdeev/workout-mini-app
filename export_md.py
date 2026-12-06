from calendar import monthrange
from datetime import date, timedelta
from re import sub
from secrets import token_urlsafe
from threading import Lock
from time import monotonic


PERIODS = {"day": "День", "week": "Неделя", "month": "Месяц"}


def period_bounds(period, day):
    if period == "week":
        first = day - timedelta(days=day.weekday())
        length = min(6, (date.max - first).days)
        return first, first + timedelta(days=length)
    if period == "month":
        return day.replace(day=1), day.replace(day=monthrange(day.year, day.month)[1])
    return day, day


def escape_markdown(text):
    return sub(r"([\\`*{}\[\]()_<>#!|&~])", r"\\\1", " ".join(text.split()))


def build_report(workouts, period, day):
    start, end = (bound.isoformat() for bound in period_bounds(period, day))
    selected = sorted(
        (w for w in workouts if w["completed"] and start <= w["day"] <= end),
        key=lambda w: (w["day"], w["id"]),
    )
    if not selected:
        return None

    filename = f"workouts-{period}-{start}.md"
    label = start if start == end else f"{start} — {end}"
    lines = [
        "# Дневник тренировок", "", f"Период: {PERIODS[period]} ({label})",
        f"Завершённых тренировок: {len(selected)}", "",
    ]
    previous_day = None
    for workout in selected:
        if workout["day"] != previous_day:
            previous_day = workout["day"]
            lines.extend([f"## {previous_day}", ""])
        demo = " (демо)" if workout["demo"] else ""
        lines.extend([f"### {escape_markdown(workout['name'])}{demo}", ""])
        for exercise in workout["exercises"]:
            name = escape_markdown(exercise["name"])
            if not exercise["sets"]:
                lines.append(f"- **{name}** — пропущено")
                continue
            lines.append(f"- **{name}**")
            for position, entry in enumerate(exercise["sets"], 1):
                weight = format(entry["weight"], ".15g").replace(".", ",") + " кг"
                if entry["weight"] == 0:
                    weight = "собственный вес"
                lines.append(f"  {position}. {weight} × {entry['reps']} повт.")
        lines.append("")
    return filename, "\n".join(lines)


class ExportDownloads:
    """Хранит отчёты в памяти на время загрузки через Telegram или браузер."""

    LIFETIME_SECONDS = 600
    CAPACITY = 128

    def __init__(self):
        self.items = {}
        self.lock = Lock()

    def add(self, filename, content):
        token = token_urlsafe(24)
        with self.lock:
            now = monotonic()
            self.items = {key: item for key, item in self.items.items() if item[0] > now}
            if len(self.items) >= self.CAPACITY:
                del self.items[next(iter(self.items))]
            self.items[token] = (now + self.LIFETIME_SECONDS, filename, content)
        return token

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
