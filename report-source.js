const requestTimeoutMs = 5000;

async function loadReport(path, signal) {
  const response = await fetch(path, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    cache: "no-store",
  });
  if (response.headers.get("X-Desk-Login-Required") === "1") window.location.replace("/");
  if (!response.ok) throw new Error(`Report request failed with ${response.status}`);
  return response.json();
}

const serverSource = {
  loadDay(date, signal) {
    const query = date ? `?date=${encodeURIComponent(date)}` : "";
    return loadReport(`/api/day${query}`, signal);
  },

  loadWeek(start, signal) {
    return loadReport(`/api/week?start=${encodeURIComponent(start)}`, signal);
  },

  async setPaused(paused) {
    const response = await fetch("/api/demo", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paused }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) throw new Error(`Simulator request failed with ${response.status}`);
  },

  csvLink({ date }) {
    return { href: `/api/day.csv?date=${encodeURIComponent(date)}` };
  },
};

export async function createReportSource(useBrowserDemo) {
  if (!useBrowserDemo) return serverSource;

  const { createDemo } = await import("./demo.js?v=63c9fef01d15");
  const demo = createDemo();
  return {
    loadDay: demo.dailyReport,
    setPaused: demo.setPaused,
    csvLink(report) {
      return {
        href: `data:text/csv;charset=utf-8,${encodeURIComponent(demo.toCsv(report))}`,
        filename: `desk-occupancy-${report.date}.csv`,
      };
    },
  };
}
