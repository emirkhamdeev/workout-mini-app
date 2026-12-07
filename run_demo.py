# Скрипт для показа запускает Python-сервер и cloudflared как два отдельных процесса.
import argparse
import re
import shutil
import signal
import subprocess
import sys
from collections import deque
from pathlib import Path
from queue import Empty, Queue
from threading import Thread
from time import monotonic


# Определяем папку с app.py, формат публичного адреса Cloudflare и время ожидания готовности туннеля.
ROOT = Path(__file__).resolve().parent
TUNNEL_URL = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com\b")
STARTUP_TIMEOUT = 60


# Читаем вывод туннеля построчно в отдельном потоке и передаём строки основному потоку через очередь.
def forward_logs(stream, output):
    for line in stream:
        output.put(line.rstrip())


# Останавливаем дочерний процесс. Если он не запущен или уже завершился, работа закончена.
def stop(process):
    if process is None or process.poll() is not None:
        return
    # Сначала просим процесс завершиться через terminate. Если за четыре секунды он не вышел, завершаем
    # принудительно и дожидаемся его выхода.
    process.terminate()
    try:
        process.wait(timeout=4)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


# При получении SIGTERM переходим по тому же пути, что при Ctrl+C, через KeyboardInterrupt.
def interrupted(_signum, _frame):
    raise KeyboardInterrupt


# Принимаем порт из командной строки и проверяем допустимый диапазон.
def main():
    parser = argparse.ArgumentParser(description="Запуск дневника и туннеля для показа")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("Порт должен быть от 1 до 65535.")

    # Ищем cloudflared в PATH до запуска сервера. Если программа отсутствует, выводим команду установки и
    # выходим с кодом 1.
    cloudflared = shutil.which("cloudflared")
    if cloudflared is None:
        print("Сначала установи cloudflared командой brew install cloudflared.", file=sys.stderr)
        return 1

    # Готовим обработчик сигнала, очередь для логов и буфер последних восьми строк для диагностики.
    signal.signal(signal.SIGTERM, interrupted)
    app = tunnel = None
    logs = Queue()
    recent = deque(maxlen=8)
    local_url = f"http://127.0.0.1:{args.port}"
    try:
        # Запускаем app.py тем же интерпретатором Python. Флаг -u отключает буферизацию вывода, поэтому строка о
        # готовности приходит сразу после запуска сервера.
        app = subprocess.Popen(
            [sys.executable, "-u", str(ROOT / "app.py"), "--port", str(args.port)],
            stdout=subprocess.PIPE, text=True, start_new_session=True,
        )
        # Считываем первую строку stdout сервера. Наличие локального адреса служит признаком, что сервер
        # поднялся.
        if local_url not in app.stdout.readline():
            raise RuntimeError(f"Дневник не запустился на порту {args.port}. Проверь вывод Python выше.")
        print(f"Дневник на Mac: {local_url}", flush=True)
        print("Подключаем туннель…", flush=True)

        # Передаём cloudflared локальный URL. Объединяем stdout и stderr, чтобы прочитать сообщения туннеля из
        # одного потока.
        tunnel = subprocess.Popen(
            [cloudflared, "tunnel", "--url", local_url],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, errors="replace", start_new_session=True,
        )
        # Фоновый поток складывает строки в очередь, а основной отслеживает готовность. Для отсчёта времени
        # берём monotonic, который не зависит от перевода часов.
        Thread(target=forward_logs, args=(tunnel.stdout, logs), daemon=True).start()
        deadline = monotonic() + STARTUP_TIMEOUT
        public_url = None
        registered = False
        ready = False

        # Пока оба процесса работают, читаем очередь с коротким ожиданием, чтобы регулярно проверять их
        # состояние и таймер.
        while app.poll() is None and tunnel.poll() is None:
            try:
                line = logs.get(timeout=0.25)
            except Empty:
                line = ""
            # Сохраняем последние строки. Из них извлекаем публичный URL и отдельно обнаруживаем подтверждение
            # соединения.
            if line:
                recent.append(line)
                match = TUNNEL_URL.search(line)
                if match and public_url is None:
                    public_url = match.group()
                registered |= "Registered tunnel connection" in line
            # Показываем адрес для BotFather один раз, когда нашли URL и туннель сообщил об успешной регистрации.
            if not ready and public_url and registered:
                print(f"Адрес для BotFather: {public_url}", flush=True)
                print("Укажи этот адрес через /setmenubutton. Чтобы выключить дневник и туннель, нажми Ctrl+C.", flush=True)
                ready = True
            # Если признаки готовности не появились вовремя, передаём управление в обработчик ошибок.
            if not ready and monotonic() >= deadline:
                raise RuntimeError("Туннель не успел подключиться. Проверь интернет и попробуй снова.")

        # Если цикл завершился сам, определяем, какой дочерний процесс остановился, и сообщаем причину.
        if app.poll() is not None:
            raise RuntimeError("Сервер дневника остановился. Проверь сообщения Python выше.")
        raise RuntimeError("Туннель остановился. Запусти команду ещё раз.")
    # Ctrl+C и SIGTERM обрабатываем как штатную остановку. Возвращаем код 0 после очистки.
    except KeyboardInterrupt:
        print("\nДневник и туннель выключаются.", flush=True)
        return 0
    # При ошибке печатаем причину и доступные последние строки журнала туннеля, затем возвращаем код 1.
    except (OSError, RuntimeError) as error:
        print(error, file=sys.stderr)
        if tunnel is not None:
            while not logs.empty():
                recent.append(logs.get_nowait())
            if recent:
                print("\n".join(recent), file=sys.stderr)
        return 1
    # Этот блок выполняется и при остановке, и при ошибке. Сначала закрываем туннель, затем локальный
    # сервер.
    finally:
        stop(tunnel)
        stop(app)


# При прямом запуске передаём код возврата main операционной системе через sys.exit.
if __name__ == "__main__":
    sys.exit(main())
