# Desk Occupancy

See which desks are free and how they were used throughout the day.

[Open the dashboard](https://satellaemilia.github.io/Desk-Occupancy/)

[Raspberry Pi source code and setup guide](raspberry-pi/README.md)

## Using the dashboard

- Check **Available now** for the count of free desks and **Desk status** for each desk.
- Pick a date to see hourly occupancy and the time each desk was monitored or occupied.
- Select **Download Excel** for a formatted daily report with durations in hours and minutes. Select **Raw CSV** for the original seconds values.
- See how productive of the worker

The public demo runs in your browser with six simulated desks and seven days of reports. Use **Pause simulation** to see how the dashboard handles a gap in readings.

## Preview locally

Download or clone this repository. From the repository folder, start a local server with Python 3.

```sh
python -m http.server 8000 --bind 127.0.0.1
```

Open [the local preview](http://127.0.0.1:8000/).
