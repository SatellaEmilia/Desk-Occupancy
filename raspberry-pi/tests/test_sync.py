import json
import unittest
from contextlib import ExitStack
from datetime import date, timedelta
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from desk_monitor import sync


class SyncRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.today = date(2026, 11, 30)
        self.history = [self.today - timedelta(days=offset) for offset in (29, 21, *range(18, 0, -1))]
        self.endpoint = "https://dashboard.example/api/ingest"
        self.token = "test-token-" + "a" * 32
        self.port = 8765
        self.last_reading_at = None

        resources = ExitStack()
        self.addCleanup(resources.close)
        self.state_path = Path(resources.enter_context(TemporaryDirectory())) / "sync-state.json"
        self.report_dates = resources.enter_context(
            patch.object(sync, "local_report_dates", return_value=(self.today, self.history))
        )
        resources.enter_context(patch.object(sync, "local_report", side_effect=self.local_report))
        self.hosted_open = resources.enter_context(patch.object(sync.HOSTED, "open", side_effect=self.acknowledge))

    def local_report(self, port, day=None):
        self.assertEqual(port, self.port)
        day = day or self.today
        self.assertIn(day, [self.today, *self.history])
        hours = [{"label": f"{hour:02d}:00", "occupied_seconds": 30 if hour == 9 else 0,
                  "observed_seconds": 60 if hour == 9 else 0} for hour in range(24)]
        return {
            "date": day.isoformat(),
            "today": self.today.isoformat(),
            "timezone": "UTC",
            "mode": "camera",
            "source_status": "online" if self.last_reading_at else "offline",
            "last_reading_at": self.last_reading_at,
            "demo_paused": False,
            "desks": [{"id": "desk-1", "label": "Desk 1", "status": "unknown",
                       "occupied_seconds": 30, "observed_seconds": 60}],
            "hours": hours,
            "live_desks": [{"id": "desk-1", "label": "Desk 1", "status": "unknown"}],
        }

    @staticmethod
    def response(payload):
        response = BytesIO(json.dumps(payload).encode("utf-8"))
        response.status = 200
        return response

    def acknowledge(self, request, *, timeout):
        self.assertEqual(request.full_url, self.endpoint)
        reports = json.loads(request.data)["reports"]
        return self.response({"accepted": len(reports)})

    def run_once(self):
        sync._sync_reports(self.endpoint, self.token, self.port, 30, True, None, self.state_path)

    def batch_dates(self, calls):
        return [[date.fromisoformat(report["date"]) for report in json.loads(call.args[0].data)["reports"]]
                for call in calls]

    def test_recovers_retained_dates_beyond_seven_days_in_bounded_batches(self):
        self.run_once()

        batches = self.batch_dates(self.hosted_open.call_args_list)
        self.assertGreater(len(batches), 1)
        for batch in batches:
            self.assertEqual(batch[0], self.today)
            self.assertLessEqual(len(batch), 8)
        self.assertCountEqual([day for batch in batches for day in batch[1:]], self.history)

    def test_restart_resumes_after_last_acknowledged_batch(self):
        interrupted = False

        def acknowledge_first_batch(request, *, timeout):
            nonlocal interrupted
            if interrupted:
                raise OSError("Connection lost")
            interrupted = True
            return self.acknowledge(request, timeout=timeout)

        self.hosted_open.side_effect = acknowledge_first_batch
        with self.assertRaises(OSError):
            self.run_once()
        confirmed, unconfirmed = self.batch_dates(self.hosted_open.call_args_list)
        self.assertTrue(confirmed[1:])
        self.assertTrue(unconfirmed[1:])

        self.hosted_open.reset_mock(side_effect=True)
        self.hosted_open.side_effect = self.acknowledge
        self.run_once()

        retried = self.batch_dates(self.hosted_open.call_args_list)
        self.assertCountEqual([day for batch in retried for day in batch[1:]],
                              [day for day in self.history if day not in confirmed])

    def test_incorrect_acknowledgment_does_not_mark_history_uploaded(self):
        self.hosted_open.side_effect = lambda *args, **kwargs: self.response({"accepted": 0})
        with self.assertRaises(sync.SyncError):
            self.run_once()
        rejected, = self.batch_dates(self.hosted_open.call_args_list)
        self.assertTrue(rejected[1:])

        self.hosted_open.reset_mock(side_effect=True)
        self.hosted_open.side_effect = self.acknowledge
        self.run_once()

        batches = self.batch_dates(self.hosted_open.call_args_list)
        self.assertCountEqual([day for batch in batches for day in batch[1:]], self.history)

    def test_splits_batches_at_the_request_size_limit(self):
        current = self.local_report(self.port)
        previous = self.local_report(self.port, self.history[0])
        body_limit = len(sync._json_body({"reports": [current, previous]}))
        with patch.object(sync, "REPORT_BODY_LIMIT", body_limit):
            self.run_once()

        calls = self.hosted_open.call_args_list
        for call in calls:
            self.assertLessEqual(len(call.args[0].data), body_limit)
        batches = self.batch_dates(calls)
        self.assertCountEqual([day for batch in batches for day in batch[1:]], self.history)

    def test_resends_yesterday_after_the_first_reading_today(self):
        yesterday = self.today - timedelta(days=1)
        self.history = [yesterday]
        self.report_dates.return_value = self.today, self.history

        self.last_reading_at = f"{yesterday.isoformat()}T23:59:59Z"
        self.run_once()
        self.assertEqual(self.batch_dates(self.hosted_open.call_args_list), [[self.today, yesterday]])

        self.hosted_open.reset_mock()
        self.last_reading_at = f"{self.today.isoformat()}T00:00:01Z"
        self.run_once()
        self.assertEqual(self.batch_dates(self.hosted_open.call_args_list), [[self.today, yesterday]])

        self.hosted_open.reset_mock()
        self.run_once()
        self.assertEqual(self.batch_dates(self.hosted_open.call_args_list), [[self.today]])

    def test_changing_destination_replays_retained_dates(self):
        self.run_once()
        self.hosted_open.reset_mock()

        self.endpoint = "https://new-dashboard.example/api/ingest"
        self.run_once()

        batches = self.batch_dates(self.hosted_open.call_args_list)
        self.assertCountEqual([day for batch in batches for day in batch[1:]], self.history)


if __name__ == "__main__":
    unittest.main()
