"""Entry point for the bundled Windows application."""
import os
import sys
from pathlib import Path

from flask.cli import ScriptInfo


def main():
    if getattr(sys, "frozen", False):
        local_data = Path(os.environ.get("LOCALAPPDATA", Path.home()))
        os.environ.setdefault("PIXINT_DATA", str(local_data / "PIXINT"))
    from app import app

    app.cli.main(args=sys.argv[1:] or ["launch"], prog_name="PIXINT",
                 obj=ScriptInfo(create_app=lambda: app))


if __name__ == "__main__":
    main()
