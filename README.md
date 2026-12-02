# Desk Occupancy

See which desks are free and how they were used throughout the day.

[Open the dashboard](https://satellaemilia.github.io/Desk-Occupancy/)

[View the desk occupancy workflow diagram](https://satellaemilia.github.io/Desk-Occupancy/desk-occupancy.html)

[Raspberry Pi source code and setup guide](raspberry-pi/README.md)

## Using the dashboard

- Check **Available now** for the count of free desks and **Desk status** for each desk.
- Pick a date to see hourly occupancy and the time each desk was monitored or occupied.
- Select **Download Excel** for a formatted daily report with durations in hours and minutes. Select **Raw CSV** for the original seconds values.

Occupancy describes how desks are used. An unknown state indicates that a desk has no confirmed current reading.

The public demo runs in your browser with six simulated desks and seven days of reports. Use **Pause simulation** to see how the dashboard handles a gap in readings.

## Preview locally

From the repository folder, export the browser demo and serve it with Python 3.10 or later.

```sh
cd raspberry-pi
python -m desk_monitor export-pages pages
python -m http.server 8000 --bind 127.0.0.1 --directory pages
```

Open [the local preview](http://127.0.0.1:8000/).

## Publish the demo

The [GitHub Pages workflow](.github/workflows/pages.yml) builds the demo from `raspberry-pi/static/` and includes the workflow diagram at `desk-occupancy.html`. Edit the shared source in that directory when changing the dashboard. Pull requests build the demo, and pushes to `main` deploy it.

To activate this workflow for the repository, open **Settings → Pages**, select **GitHub Actions** under **Build and deployment → Source**, and run **Publish the dashboard demo** from `main` in the **Actions** tab.
