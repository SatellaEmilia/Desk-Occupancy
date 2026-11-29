"""Run the dashboard, open a camera preview, or export the hosted demo."""

import argparse
import logging
import sys
from contextlib import nullcontext
from pathlib import Path

from .config import CAMERA_BACKENDS, demo_settings, initialize_tracking_config, load_config, number
from .pages import export_pages
from .server import live_dashboard, serve


def main():
    parser = argparse.ArgumentParser(description="Raspberry Pi desk occupancy monitor")
    commands = parser.add_subparsers(dest="command")
    demo = commands.add_parser("demo", help="open the dashboard with simulated desk observations")
    run = commands.add_parser("run", help="measure camera observations and open the dashboard")
    calibrate = commands.add_parser("calibrate", help="edit desk zones in the camera preview on the Pi desktop")
    track = commands.add_parser("track", help="show YOLO person tracks and face boxes on the local desktop")
    track.add_argument("--config", type=Path, help="camera settings from a desk config (uses config.json if present)")
    track.add_argument("--backend", choices=CAMERA_BACKENDS, help="override the camera backend")
    track.add_argument("--device", type=int, help="override the USB or Raspberry Pi camera index")
    track.add_argument("--resolution", nargs=2, type=int, metavar=("WIDTH", "HEIGHT"),
                       help="override the USB or Raspberry Pi capture size")
    track.add_argument("--detector", choices=("pose", "world"), default="pose", help="person detector (default pose)")
    track.add_argument("--model", type=Path, help="override the YOLO weights path")
    track.add_argument("--imgsz", type=int, default=416, help="YOLO inference size (default 416)")
    track.add_argument("--dashboard", action="store_true", help="report desk occupancy from the tracking camera")
    track.add_argument("--port", type=int, default=8765, help="localhost port for --dashboard (default 8765)")
    face_options = track.add_mutually_exclusive_group()
    face_options.add_argument("--faces", type=Path, help="enable recognition using a local face gallery directory")
    face_options.add_argument("--enroll", metavar="NAME", help="enroll one face into data/faces from the preview")
    face_options.add_argument("--people-only", action="store_true", help="turn off face detection")
    pages = commands.add_parser("export-pages", help="export a simulated dashboard for GitHub Pages")
    pages.add_argument("destination", help="directory for the static website files")
    for command in (demo, run):
        command.add_argument("--port", type=int, default=8765, help="localhost dashboard port (default 8765)")
    for command in (run, calibrate):
        command.add_argument("--config", default="config.json", help="config JSON path (default config.json)")
    arguments = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    try:
        if arguments.command in (None, "demo"):
            serve(demo_settings(), demo=True, port=getattr(arguments, "port", 8765))
        elif arguments.command == "export-pages":
            export_pages(arguments.destination)
        elif arguments.command == "track":
            from .faces import DEFAULT_FACE_DETECTOR, DEFAULT_FACE_RECOGNIZER
            from .tracking import run_preview

            config_path = arguments.config or Path("config.json")
            load_existing = config_path.exists() or (arguments.config is not None and not arguments.dashboard)
            settings = load_config(config_path, allow_empty_desks=True) if load_existing else None
            camera = settings.camera.copy() if settings is not None else {}
            if arguments.backend is not None:
                camera["backend"] = arguments.backend
            elif "backend" not in camera and not sys.platform.startswith("linux"):
                camera["backend"] = "usb"
            if arguments.device is not None:
                camera["device"] = number(arguments.device, "camera device", 0, 99, integer=True)
            resolution = arguments.resolution
            if resolution is None and arguments.dashboard and settings is None:
                resolution = (1280, 720)
            if resolution is not None:
                width, height = resolution
                camera["width"] = number(width, "camera width", 2, 4096, integer=True)
                camera["height"] = number(height, "camera height", 2, 4096, integer=True)
            if arguments.dashboard:
                from .live_desks import LiveDesks

                settings = settings or initialize_tracking_config(config_path, camera)
                dashboard = live_dashboard(settings, arguments.port)
            else:
                dashboard = nullcontext()
            gallery = Path("data/faces") if arguments.enroll else arguments.faces
            with dashboard as monitor:
                run_preview(
                    camera,
                    detector=arguments.detector,
                    model_path=arguments.model,
                    image_size=number(arguments.imgsz, "inference size", 160, 1280, integer=True),
                    face_detector=None if arguments.people_only else DEFAULT_FACE_DETECTOR,
                    face_recognizer=DEFAULT_FACE_RECOGNIZER if gallery is not None else None,
                    gallery=gallery,
                    live_desks=LiveDesks(monitor, config_path) if monitor is not None else None,
                    enroll_name=arguments.enroll,
                )
        else:
            settings = load_config(arguments.config)
            if arguments.command == "calibrate":
                from .camera import calibrate as open_calibration

                open_calibration(settings.camera, settings.desks, config_path=arguments.config)
            else:
                serve(settings, demo=False, port=arguments.port)
    except KeyboardInterrupt:
        return 0
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Desk Occupancy: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
