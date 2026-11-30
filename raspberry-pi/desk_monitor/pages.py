"""Export the simulated dashboard as static files for GitHub Pages."""

from hashlib import sha256
from pathlib import Path
from shutil import copyfile

from .server import STATIC_DIR


ASSETS = (
    "app.js", "calendar.js", "report-source.js", "demo.js", "style.css", "calendar.css", "excel-report.js", "zip.js",
)


def export_pages(destination):
    destination = Path(destination).resolve()
    if destination == STATIC_DIR:
        raise ValueError("Choose an export directory outside the source assets")

    assets = {name: (STATIC_DIR / name).read_text(encoding="utf-8") for name in ASSETS}
    version = sha256("\0".join(assets.values()).encode("utf-8")).hexdigest()[:12]

    def version_links(content):
        # Keep HTML and module imports on the same release across browser caches.
        for asset in assets:
            content = content.replace(f'"./{asset}"', f'"./{asset}?v={version}"')
        return content

    html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    html = html.replace('<html lang="en">', '<html lang="en" data-source="demo">', 1)
    destination.mkdir(parents=True, exist_ok=True)
    for name, content in {"index.html": html, **assets}.items():
        (destination / name).write_text(version_links(content), encoding="utf-8", newline="\n")
    copyfile(STATIC_DIR / "favicon.png", destination / "favicon.png")
    (destination / ".nojekyll").touch()
