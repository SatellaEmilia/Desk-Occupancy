import { copyFile, mkdir } from "node:fs/promises";

await mkdir("vercel-public", { recursive: true });
for (const name of ["style.css", "app.js", "report-source.js", "demo.js", "week.js"]) {
  await copyFile(`static/${name}`, `vercel-public/${name}`);
}
