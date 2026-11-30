import { copyFile, mkdir } from "node:fs/promises";

await mkdir("vercel-public", { recursive: true });
for (const name of [
  "favicon.png", "style.css", "calendar.css", "app.js", "calendar.js", "report-source.js", "demo.js", "week.js",
  "excel-report.js", "zip.js",
]) {
  await copyFile(`static/${name}`, `vercel-public/${name}`);
}
