"""Fixed dashboard input controls for MineScript 5.1."""

import json
import os
from pathlib import Path
import time

import minescript


BASE = Path(__file__).resolve().parent
REQUEST = BASE / "dashboard-control.json"
STATUS = BASE / "dashboard-status.json"
ATTACK_TO_USE = 0.250


def read_request():
    try:
        request = json.loads(REQUEST.read_text(encoding="utf-8"))
        return request.get("mode"), request.get("run")
    except (OSError, ValueError, AttributeError):
        return None, None


def write_status(run, attack, use):
    temporary = STATUS.with_name(f"dashboard-status-{os.getpid()}.tmp")
    try:
        temporary.write_text(json.dumps({"run": run, "attack": attack, "use": use, "sampledAt": round(time.time() * 1000)}), encoding="utf-8")
        os.replace(temporary, STATUS)
    except OSError:
        temporary.unlink(missing_ok=True)


def main():
    mode = "off"
    attack = use = False
    use_at = None
    last_status = 0.0
    run = None
    try:
        while True:
            desired, new_run = read_request()
            if desired in ("off", "attack", "dual") and isinstance(new_run, str):
                now = time.monotonic()
                if desired != mode or new_run != run:
                    if use:
                        minescript.player_press_use(False)
                    if attack:
                        minescript.player_press_attack(False)
                    use = attack = False
                    use_at = None
                    mode, run = desired, new_run
                    if mode != "off":
                        minescript.player_press_attack(True)
                        attack = True
                        if mode == "dual":
                            use_at = time.monotonic() + ATTACK_TO_USE
                    write_status(run, attack, use)
                if use_at is not None and now >= use_at:
                    minescript.player_press_use(True)
                    use = True
                    use_at = None
                    write_status(run, attack, use)
                if now - last_status >= 1:
                    write_status(run, attack, use)
                    last_status = now
            time.sleep(0.025)
    finally:
        try:
            if use:
                minescript.player_press_use(False)
        finally:
            if attack:
                minescript.player_press_attack(False)
            STATUS.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
