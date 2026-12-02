# Desk Occupancy

See which desks are free and how they were used throughout the day. Pick a date to see the hourly breakdown or download the Excel report. A Raspberry Pi runs person detection locally and maps each detection to a configured chair zone.

Seat time measures desk use. Work can happen away from a desk. The occupancy dashboard records desk IDs and hourly durations. You can open a live camera view on the Pi dashboard, and calibration displays live images in a local desktop window.

From a Git checkout, open a terminal in the `raspberry-pi/` directory before running the commands below.

## Run the simulated dashboard

From this folder, run the following with Python 3.10 or later.

```powershell
python -m desk_monitor demo
```

Open [the local dashboard](http://127.0.0.1:8765). Six simulated desks change status automatically, and the daily report includes seven days of sample data. Choose **Pause simulation** to stop readings. After about six seconds, the desks become **Unknown** and stop counting as available. Choose **Resume simulation** to start receiving readings again. Live status stays visible while you browse past reports.

The demo needs only Python and resets on restart. Press `Ctrl+C` in the terminal to stop it. If the port is in use, add `--port 8766` and open that port instead.

## Export for GitHub Pages

Open the [published dashboard demo](https://satellaemilia.github.io/Desk-Occupancy/).

```powershell
python -m desk_monitor export-pages pages
```

The `pages` folder contains the generated demo. The GitHub Pages workflow uses the same exporter and publishes its output on pushes to `main` once the repository uses GitHub Actions as the Pages source. Each browser simulates six desks and can download daily Excel and CSV reports. Live reports use the Pi dashboard and the optional Vercel sync described below.

## Set up a Raspberry Pi

Use a Raspberry Pi 4 or 5 with Raspberry Pi OS Desktop for the initial calibration. You can use a Raspberry Pi Camera Module with the cable that fits your board, a USB webcam, or an [RTSP camera such as the Tapo C200C](#use-a-tapo-c200c-over-wi-fi). Mount it securely at an angle with a clear view of the intended seats. Keep walkways, faces, and screens out of view where the desk layout allows. Tell participants what the pilot measures, what is stored, and who can view the reports.

1. Copy this project folder to the Pi and open a terminal in that folder. Install OpenCV and, for a Camera Module, Picamera2. Use Raspberry Pi OS system Python so it can see the installed packages.

   ```bash
   sudo apt update
   sudo apt install -y python3-opencv python3-picamera2 wget
   ```

   For a Raspberry Pi Camera Module, run `rpicam-hello --list-cameras` to check that the OS detects it. [Raspberry Pi camera software documentation](https://www.raspberrypi.com/documentation/accessories/camera-software.html)

2. Download the PicoDet-M 416 person detector and create a local config file. The model runs in OpenCV on the Pi. Capture and reporting run locally after the download. [PaddleDetection PicoDet model documentation](https://github.com/PaddlePaddle/PaddleDetection/blob/release/2.9/configs/picodet/README_en.md)

   ```bash
   mkdir -p models
   wget -O models/picodet_m_416_coco_lcnet.onnx 'https://paddledet.bj.bcebos.com/deploy/third_engine/picodet_m_416_coco_lcnet.onnx'
   cp -i config.example.json config.json
   ```

   To upgrade an existing calibration, set `camera.model` to `models/picodet_m_416_coco_lcnet.onnx` and `camera.confidence` to `0.55` in `config.json`. Existing MobileNet-SSD setups use the `model` and `model_config` Caffe files.

   The example uses `Asia/Bangkok` to determine when a reporting day starts. Set `camera.backend` to `usb` for a webcam. Change `camera.device` if the camera index is different from `0`.

   On Camera Module 3, a 1280×720 preview can use a cropped sensor mode. Add `"sensor": {"output_size": [2304, 1296], "bit_depth": 10}` inside `camera` in `config.json` to use the full field of view at the same preview resolution. Recalibrate the desk zones after changing the sensor mode.

3. Calibrate on the Pi desktop with the monitor stopped.

   ```bash
   python3 -m desk_monitor calibrate
   ```

   Have a volunteer sit in each seat and watch the center dot on the detected person. Click a desk rectangle to select it. Drag inside the rectangle to move it, or drag a white corner to resize it. Press `R` to redraw the selected rectangle by clicking two opposite corners. Keep each rectangle small enough to exclude adjacent seats and walkways.

   Press `A`, then click two opposite corners for each desk you want to add. Press `Esc` when you finish adding desks. Select a desk and press `N` to rename it or `D` to remove it. Enter the new name in the dialog. If a dialog is unavailable, the terminal prompts for the name. Press `S` to save your edits to `config.json`, then `Q` to close the preview. Rerun calibration after moving the camera or changing its resolution.

4. Start the monitor. After the confirmation interval, the dashboard will show the estimated desk states and begin accumulating time.

   ```bash
   python3 -m desk_monitor run
   ```

   On the Pi, visit [the local dashboard](http://127.0.0.1:8765). From another computer, use an SSH tunnel with your Pi username and hostname, then open the same local address.

   ```bash
   ssh -N -L 8765:127.0.0.1:8765 pi-user@pi-hostname
   ```

## View the camera in the dashboard

With `run` or `track --dashboard` active, open the dashboard on the Pi or through the SSH tunnel above. Select **Show camera** under **Camera view** to see the current image with desk zones and detected people in a 16:9 frame. Other camera aspect ratios use dark borders to keep the full scene visible. Select **Hide camera** to close it. With `run`, preview images between occupancy samples use the most recent detections.

People and their surroundings may be visible in the preview. The Pi keeps only a recent preview image in memory. Vercel can show the same view when private camera access is configured.

## Use a Tapo C200C over Wi-Fi

1. Set up the camera in the Tapo app and connect it to 2.4 GHz Wi-Fi on the same local network as the Pi. In the camera's **Device Settings**, open **Advanced Settings → Camera Account** and create a dedicated camera username and password. Find the camera's local IP under **Device Info**. [Tapo C200C specifications](https://www.tapo.com/th/product/smart-camera/tapo-c200c/), [TP-Link RTSP setup](https://www.tp-link.com/us/support/faq/2680/)
2. In VLC on the same network, choose **Media → Open Network Stream** and open `rtsp://192.168.1.50:554/stream1`, replacing the example IP with the camera's address. Enter the camera account credentials when prompted. Use `/stream2` for the lower-quality stream. Close VLC after you see live video. [TP-Link VLC instructions](https://www.tp-link.com/us/support/faq/2680/)
3. Stop the monitor and set `camera.backend` to `rtsp` in `config.json`. From the project folder on the Pi, enter the stream URL into the terminal prompt below. Use the form `rtsp://CAMERA_USER:CAMERA_PASSWORD@192.168.1.50:554/stream1` and replace the placeholders. Percent-encode reserved characters in the credentials, for example `%40` for `@`. The stream URL contains your camera password, so keep it in the environment. The optional `camera.url_env` setting selects a different environment variable name.

   ```bash
   read -rsp 'Paste the camera RTSP URL: ' DESK_CAMERA_RTSP_URL
   printf '\n'
   export DESK_CAMERA_RTSP_URL
   ```

4. From that terminal on the Pi desktop, run `python3 -m desk_monitor calibrate`, adjust the zones, press **S** to save and **Q** to exit, then run `python3 -m desk_monitor run`. If you use the tracking dashboard, activate your tracking environment, run `python -m desk_monitor track --dashboard`, and press **E** to edit existing zones. The selected RTSP stream determines the resolution. Keep the camera aimed at the same spot while monitoring and recalibrate if you pan or tilt it.

## Verify the pilot

Start with one or two desks. Leave each chair empty, sit in it, then leave it while watching the matching status. Have someone walk nearby and check that brief changes do not affect the confirmed status. Compare dashboard time against a stopwatch over a few minutes. A standing person whose detection center stays inside a zone can be counted as occupying the desk. Occlusion, poor lighting, and people sitting close together can cause missed detections.

The starting settings sample every two seconds, confirm occupancy after four seconds of consistent detections, and confirm vacancy after six seconds. Camera gaps and unconfirmed startup observations do not add monitored time. If a camera disconnects, the dashboard shows an unknown desk state and the app tries to reconnect. Check the terminal for camera errors.

The daily Excel report shows occupied, available, and monitored time in hours and minutes, with separate views by desk and by hour. **Raw CSV** includes occupied and observed seconds per desk. Camera reports are stored in `data/occupancy.sqlite3` with a rolling 30-day retention period by default. Keep the same desk ID for the same seat across restarts, and use a new database path if the reporting time zone changes.

The chart, per-desk table, and CSV use the desk names and durations recorded for the selected day. Renaming a desk updates its label for the current day. Removing a desk takes it off the live dashboard and preserves its recorded time. When opening an older database for the first time, the monitor keeps the stored durations and uses the label still in the configuration or the desk ID if the original label is unavailable.

## Preview person and face tracking

Run this preview on the camera's desktop with the desk monitor stopped. The default YOLO Pose mode shows a green box, a person track number, and colored joint lines. YOLO-World mode shows person boxes and track numbers using its built-in `person` class. Either mode can show a face box linked to a person. Recognition is enabled only when you supply a reference gallery. [YOLO Pose](https://docs.ultralytics.com/tasks/pose/), [YOLO-World](https://docs.ultralytics.com/models/yolo-world/), [OpenCV face models](https://docs.opencv.org/4.x/d0/dd4/tutorial_dnn_face.html)

1. Use 64-bit Raspberry Pi OS Desktop, with the camera packages under **Set up a Raspberry Pi** installed. From the project folder, create a virtual environment that can see Picamera2 and preserves the system NumPy version.

   ```bash
   sudo apt install -y python3-venv python3-numpy
   tracking_numpy=$(python3 -c 'import numpy; print("numpy==" + numpy.__version__)')
   python3 -m venv --system-site-packages .venv
   . .venv/bin/activate
   python -m pip install "$tracking_numpy" "opencv-python>=4.10" ultralytics "lap>=0.5.12"
   ```

   On Windows with a USB webcam, you can use Python 3.12 and a separate environment.

   ```powershell
   py -3.12 -m venv .venv
   .\.venv\Scripts\python.exe -m pip install "opencv-python>=4.10" ultralytics "lap>=0.5.12" tzdata
   ```

2. Keep the model files provided with this copy of the project. On a fresh checkout, download the checkpoints you need.

   ```bash
   mkdir -p models
   wget -O models/yolo11n-pose.pt 'https://github.com/ultralytics/assets/releases/download/v8.3.0/yolo11n-pose.pt'
   wget -O models/face_detection_yunet_2023mar.onnx 'https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx'
   # For YOLO-World mode
   wget -O models/yolov8s-worldv2.pt 'https://github.com/ultralytics/assets/releases/download/v8.3.0/yolov8s-worldv2.pt'
   # For recognition
   wget -O models/face_recognition_sface_2021dec.onnx 'https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx'
   ```

3. Launch the preview with one of the following commands. On Windows, replace `python` with `.\.venv\Scripts\python.exe`.

   ```bash
   python -m desk_monitor track
   python -m desk_monitor track --backend usb
   python -m desk_monitor track --detector world
   ```

   The preview uses `config.json` if present. Otherwise, it opens Camera Module 0 on Linux or webcam 0 on Windows. Use `--device 1` for a second camera, `--imgsz 320` if inference feels slow, or `--people-only` to skip face detection. Press **Q** or **Esc** to close the window.

4. To enable recognition, give each consenting participant a subfolder under `data/faces`. Use a short display alias in Latin letters for the subfolder name. Add one or more JPG or PNG photos to each subfolder. Each photo should contain one clear face.

   ```text
   data/faces/
     Alex/front.jpg
     Alex/second.jpg
     Sam/front.jpg
   ```

   ```bash
   python -m desk_monitor track --faces data/faces
   ```

   A clear match shows the enrolled alias. **Unknown** means the visible face did not produce a reliable match. **Face not confirmed** means the preview could not confidently associate a face with that body. Try walking into view, turning away, then facing the camera again. The body track can persist while the name disappears. Ceiling angles, caps, and small faces can prevent a match. Recognition requires a face at least 40 pixels wide and tall. If faces are too small, move closer or try `--resolution 1280 720` to request more detail from the camera.

To take a reference photo on the Pi, start `python -m desk_monitor track --enroll Alex --resolution 1280 720` on its desktop. Stand alone in frame, face the camera, and press **F** in the preview. A successful capture saves a local face crop and enables recognition. Use `--faces data/faces` on later runs to load saved references.

The preview compares faces on the device. The reference photos stay in the gallery, and the preview keeps their face templates in memory for the session. Face recognition results and track IDs appear only in the desktop tracking window.

### Use the tracking preview with the occupancy dashboard

Start the tracking preview and dashboard together from the Pi desktop.

```bash
python -m desk_monitor track --dashboard --resolution 1280 720
```

Open [Desk Occupancy](http://127.0.0.1:8765) on the Pi. Keep the preview open while collecting observations. Use the existing SSH tunnel when viewing the dashboard from another computer.

When the preview asks for desk zones, sit at the first desk and look for the white dot on the person box. Press **A**, then click two opposite corners of a small rectangle around the dot. Allow room for normal seated movement and keep a gap between adjacent zones. Repeat for each desk and press **S** to save and start reporting. Press **E** to edit zones later. If the camera moves, check the zones again before collecting data.

After saving, sit in each seat and then leave it to check **Occupied** and **Available** in the dashboard. The default settings check every two seconds and require four seconds of consistent occupancy or six seconds of consistent vacancy. The dashboard stores per-desk time and provides daily reports and CSV export.

### View live stats on a Vercel deployment

Set the Vercel **Root Directory** to `raspberry-pi` when deploying from this repository. Open the HTTPS URL for your deployment and enter the dashboard password to view live status, open reports, or download Excel and CSV files. A sign-in lasts up to 12 hours. Use **Sign out** when leaving a shared device. The cloud functions use private report storage in Upstash Redis through the connection settings supplied by the Vercel Marketplace integration.

Set `DESK_DASHBOARD_PASSWORD` (8 to 128 characters) and a separate, randomly generated `DESK_DASHBOARD_SESSION_SECRET` (at least 32 characters) as production secrets in Vercel, then redeploy. Changing the password ends existing sign-ins. Five failed attempts from the same address pause further attempts for five minutes. Set the separate `DESK_INGEST_TOKEN` production secret for Pi uploads.

On the Pi, place a private JSON file at `data/vercel-sync.json` with the production `/api/ingest` HTTPS URL in `url` and the ingest token in `token`. Run the sync alongside the local camera dashboard.

```bash
python -m desk_monitor.sync --config data/vercel-sync.json
```

Sync sends current desk states and occupancy durations about every 30 seconds. On the first run and after an outage, it uploads all retained daily reports that Vercel has yet to acknowledge. After each successful batch, it records the acknowledged dates in `data/vercel-sync.state.json` alongside the sync configuration so a restart can resume the upload. Run the sync as a user who can write to that folder. Add `--once` to send the current report and drain the retained backlog in one run.

If the Pi stops sending fresh readings, the hosted dashboard shows **Camera offline** and keeps its recorded durations available. Upgrade and restart the Pi monitor and sync process together so sync can discover all retained report dates. The existing Vercel ingest endpoint accepts the replay batches.

### Start monitoring and sync at boot

After calibrating the camera and creating `data/vercel-sync.json`, stop any monitor or sync processes you started manually. Run the installer from the `raspberry-pi/` directory as the Pi user who owns the project and can access the camera.

If you use an RTSP camera, save the URL in a private environment file so the boot service can read it. Create the file and set its permissions before adding the URL.

```bash
sudo touch /etc/desk-occupancy-camera.env
sudo chmod 600 /etc/desk-occupancy-camera.env
sudoedit /etc/desk-occupancy-camera.env
```

Add `DESK_CAMERA_RTSP_URL='rtsp://CAMERA_USER:CAMERA_PASSWORD@CAMERA_IP:554/stream1'`, using your camera credentials and IP. If your config sets `camera.url_env`, use that variable name instead. Use the same percent-encoded credentials as in your manual RTSP setup.

Install and start both services with the Pi's system Python.

```bash
python3 -m desk_monitor.install_services
```

The monitor starts without a desktop session. Both services start on future boots and restart if their processes fail. Sync retries when Vercel or the local dashboard is temporarily unreachable. The installer uses port `8765` by default and matches `source_port` in your sync config if you use a different port.

Check status and follow logs from both services.

```bash
systemctl status desk-occupancy-monitor.service desk-occupancy-sync.service
sudo journalctl -u desk-occupancy-monitor.service -u desk-occupancy-sync.service -f
```

When recalibrating or using the desktop tracking preview with the same camera, stop both services first. Start them again when finished.

```bash
sudo systemctl stop desk-occupancy-monitor.service desk-occupancy-sync.service
sudo systemctl start desk-occupancy-monitor.service desk-occupancy-sync.service
```

### View the camera on Vercel

Set `DESK_CAMERA_VIEWER_KEY` as a production secret in Vercel. The key must be 8 to 128 characters using letters, numbers, hyphens, or underscores. It is case-sensitive and uses a separate value from the ingest token. The viewer endpoint temporarily limits repeated incorrect guesses. Redeploy the dashboard and add `"camera_preview": true` to the Pi's private sync configuration, then restart sync. The existing ingest token continues to authenticate the Pi.

Sign in to the hosted dashboard, then open **Show camera** and enter the viewer key. A private link ending in `#camera=YOUR_VIEWER_KEY` also opens the camera. Keep the link private. Allow one sync interval for the first frame. The hosted preview targets up to four frames per second while a viewer requests it. The actual rate depends on the Pi's capture and detection speed and the network. To apply the faster preview on an existing installation, update the code on the Pi and restart both its dashboard and sync process. The hosted cache expires each image after eight seconds.
