import importlib.util
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace


class EndWorker(Exception):
    pass


def test_one_press_per_action():
    clock = 0.0
    calls = []

    def advance(seconds):
        nonlocal clock
        clock += seconds
        if clock >= 1.0:
            raise EndWorker

    def action(name):
        return lambda down: calls.append((name, down, clock))

    fake = SimpleNamespace(player_press_attack=action("attack"), player_press_use=action("use"))
    sys.modules["minescript"] = fake
    spec = importlib.util.spec_from_file_location("dashboard_controls", Path(__file__).with_name("dashboard_controls.py"))
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    worker.time = SimpleNamespace(monotonic=lambda: clock, time=lambda: clock, sleep=advance)
    worker.read_request = lambda: ("dual" if clock < 0.6 else "off", "test-run")
    with TemporaryDirectory() as temp:
        worker.STATUS = Path(temp) / "status.json"
        try:
            worker.main()
        except EndWorker:
            pass
    assert [(name, down) for name, down, _ in calls] == [("attack", True), ("use", True), ("use", False), ("attack", False)]
    assert 0.25 <= calls[1][2] - calls[0][2] < 0.28


if __name__ == "__main__":
    test_one_press_per_action()
    print("MineScript worker issued two holds and two releases, with the 250 ms delay.")
