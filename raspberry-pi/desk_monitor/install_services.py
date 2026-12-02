"""Install the Raspberry Pi monitor and Vercel sync as system services."""

import json
import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from .config import load_config, number


MONITOR = "desk-occupancy-monitor.service"
SYNC = "desk-occupancy-sync.service"
CAMERA_ENV = Path("/etc/desk-occupancy-camera.env")


def service_units(project, user_id, port):
    # WorkingDirectory uses the whole directive value, including interior spaces.
    directory = str(project).replace("%", "%%")
    if "\n" in directory or "\r" in directory or directory.endswith(("\\", " ", "\t")):
        raise ValueError("Move the project to a path systemd can use as a working directory.")

    service = f"""[Service]
Type=exec
User={user_id}
WorkingDirectory={directory}
Restart=on-failure
RestartSec=10s
KillSignal=SIGINT
"""
    install = "[Install]\nWantedBy=multi-user.target\n"
    return {
        MONITOR: f"""[Unit]
Description=Desk Occupancy camera monitor
After=network.target

{service}EnvironmentFile=-{CAMERA_ENV}
ExecStart=/usr/bin/python3 -m desk_monitor run --port {port}

{install}""",
        SYNC: f"""[Unit]
Description=Desk Occupancy Vercel sync
Wants={MONITOR}
After=network.target {MONITOR}

{service}ExecStart=/usr/bin/python3 -m desk_monitor.sync --config data/vercel-sync.json

{install}""",
    }


def install_services():
    if sys.platform != "linux" or not Path("/run/systemd/system").is_dir():
        raise RuntimeError("Run this installer on the Raspberry Pi with systemd running.")
    user_id = os.getuid()
    if user_id == 0:
        raise RuntimeError("Run this installer as your regular Pi user. It uses sudo for system service setup.")

    project = Path(__file__).resolve().parents[1]
    settings = load_config(project / "config.json")
    sync_config = json.loads((project / "data/vercel-sync.json").read_text(encoding="utf-8"))
    if not isinstance(sync_config, dict):
        raise ValueError("data/vercel-sync.json must be a JSON object.")
    port = number(sync_config.get("source_port", 8765), "sync source_port", 1, 65535, integer=True)
    if settings.camera.get("backend") == "rtsp" and not CAMERA_ENV.is_file():
        raise RuntimeError(f"Add the RTSP camera URL to {CAMERA_ENV} before installing the services.")

    with TemporaryDirectory() as directory:
        staged = []
        for name, unit in service_units(project, user_id, port).items():
            path = Path(directory) / name
            path.write_text(unit, encoding="utf-8")
            staged.append(path)
        subprocess.run(["systemd-analyze", "verify", *staged], check=True)
        subprocess.run(["sudo", "install", "-m", "0644", *staged, "/etc/systemd/system/"], check=True)

    subprocess.run(["sudo", "systemctl", "daemon-reload"], check=True)
    subprocess.run(["sudo", "systemctl", "enable", MONITOR, SYNC], check=True)
    subprocess.run(["sudo", "systemctl", "restart", MONITOR, SYNC], check=True)
    print("Desk Occupancy monitor and Vercel sync are enabled at boot and started.")


if __name__ == "__main__":
    try:
        install_services()
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"Desk Occupancy service setup: {error}", file=sys.stderr)
        raise SystemExit(1) from None
