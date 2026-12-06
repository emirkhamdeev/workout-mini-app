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


ROOT = Path(__file__).resolve().parent
TUNNEL_URL = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com\b")
STARTUP_TIMEOUT = 60


def forward_logs(stream, output):
    for line in stream:
        output.put(line.rstrip())


def stop(process):
    if process is None or process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=4)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def interrupted(_signum, _frame):
    raise KeyboardInterrupt


def main():
    parser = argparse.ArgumentParser(description="Запуск дневника и туннеля для показа")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("Порт должен быть от 1 до 65535.")

    cloudflared = shutil.which("cloudflared")
    if cloudflared is None:
        print("Сначала установи cloudflared командой brew install cloudflared.", file=sys.stderr)
        return 1

    signal.signal(signal.SIGTERM, interrupted)
    app = tunnel = None
    logs = Queue()
    recent = deque(maxlen=8)
    local_url = f"http://127.0.0.1:{args.port}"
    try:
        app = subprocess.Popen(
            [sys.executable, "-u", str(ROOT / "app.py"), "--port", str(args.port)],
            stdout=subprocess.PIPE, text=True, start_new_session=True,
        )
        if local_url not in app.stdout.readline():
            raise RuntimeError(f"Дневник не запустился на порту {args.port}. Проверь вывод Python выше.")
        print(f"Дневник на Mac: {local_url}", flush=True)
        print("Подключаем туннель…", flush=True)

        tunnel = subprocess.Popen(
            [cloudflared, "tunnel", "--url", local_url],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, errors="replace", start_new_session=True,
        )
        Thread(target=forward_logs, args=(tunnel.stdout, logs), daemon=True).start()
        deadline = monotonic() + STARTUP_TIMEOUT
        public_url = None
        registered = False
        ready = False

        while app.poll() is None and tunnel.poll() is None:
            try:
                line = logs.get(timeout=0.25)
            except Empty:
                line = ""
            if line:
                recent.append(line)
                match = TUNNEL_URL.search(line)
                if match and public_url is None:
                    public_url = match.group()
                registered |= "Registered tunnel connection" in line
            if not ready and public_url and registered:
                print(f"Адрес для BotFather: {public_url}", flush=True)
                print("Укажи этот адрес через /setmenubutton. Чтобы выключить дневник и туннель, нажми Ctrl+C.", flush=True)
                ready = True
            if not ready and monotonic() >= deadline:
                raise RuntimeError("Туннель не успел подключиться. Проверь интернет и попробуй снова.")

        if app.poll() is not None:
            raise RuntimeError("Сервер дневника остановился. Проверь сообщения Python выше.")
        raise RuntimeError("Туннель остановился. Запусти команду ещё раз.")
    except KeyboardInterrupt:
        print("\nДневник и туннель выключаются.", flush=True)
        return 0
    except (OSError, RuntimeError) as error:
        print(error, file=sys.stderr)
        if tunnel is not None:
            while not logs.empty():
                recent.append(logs.get_nowait())
            if recent:
                print("\n".join(recent), file=sys.stderr)
        return 1
    finally:
        stop(tunnel)
        stop(app)


if __name__ == "__main__":
    sys.exit(main())
