"""Page-open records: site/sw.js keeps and sends them, nginx logs them, and
scripts/rum-report.py sums them up. All data here is invented."""

import gzip
import importlib.util
import io
import json
import re
import shutil
import subprocess
import urllib.parse
from pathlib import Path

import pytest

REPO = Path(__file__).parent.parent
spec = importlib.util.spec_from_file_location("rum_report", REPO / "scripts" / "rum-report.py")
rum = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rum)

IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15"


def line(records, ua=IPHONE, who="reader@example.com"):
    d = urllib.parse.quote(json.dumps(records, separators=(",", ":")))
    return json.dumps({"time": "2026-01-02T03:04:05+00:00", "who": who, "ua": ua, "d": d}) + "\n"


@pytest.mark.skipif(not shutil.which("node"), reason="node is not installed")
def test_the_worker_records_page_opens_and_sends_them():
    result = subprocess.run(
        ["node", str(REPO / "tests" / "sw_rum_check.mjs")], capture_output=True, text=True, timeout=60
    )
    assert result.returncode == 0, result.stderr + result.stdout


@pytest.mark.skipif(not shutil.which("node"), reason="node is not installed")
def test_the_page_asks_for_the_search_index_only_when_search_is_used():
    result = subprocess.run(
        ["node", str(REPO / "tests" / "search_gate_check.mjs")], capture_output=True, text=True, timeout=60
    )
    assert result.returncode == 0, result.stderr + result.stdout


def test_records_are_read_once_each_with_their_device():
    opened = {"k": "open", "t": 1_700_000_000_000, "c": "abcd1234", "p": "notes/idea/", "how": "saved"}
    lines = [
        line([opened]),
        line([opened]),  # sent again after a lost answer
        line([{"k": "sync", "t": 1_700_000_001_000, "bytes": 10}], ua="Mozilla/5.0 (Macintosh; Intel Mac OS X)"),
        "not json\n",
        json.dumps({"d": "%5Bnot%20json"}) + "\n",
        line({"k": "open"}),  # not a list
        line([{"k": "open"}]),  # no time
    ]
    recs = rum.records(lines)
    assert [(r["k"], r["device"]) for r in recs] == [("open", "iPhone"), ("sync", "Mac")]
    assert recs[0]["who"] == "reader@example.com"


def test_the_report_sums_opens_timings_and_syncs():
    t = 1_700_000_000_000
    lines = [
        line([
            {"k": "open", "t": t, "c": "aaaa", "p": "", "how": "saved", "fresh": "current", "vms": 120, "ms": 140, "st": 200},
            {"k": "page", "t": t, "c": "aaaa", "p": "", "app": True, "nav": "navigate", "ttfb": 150, "fcp": 300, "load": 400},
            {"k": "open", "t": t + 1, "c": "bbbb", "p": "notes/idea/", "how": "saved-slow", "fresh": "newer", "vms": 2400, "ms": 820, "st": 200},
            {"k": "page", "t": t + 1, "c": "bbbb", "p": "notes/idea/", "app": True, "nav": "navigate", "ttfb": 830, "fcp": 900, "load": 1000},
            {"k": "sync", "t": t + 2, "todo": 4, "where": {"notes": 3, "search": 1}, "files": 4, "bytes": 6_600_000, "search": 6_500_000, "ms": 9000, "end": "done"},
            {"k": "index", "t": t + 2, "how": "network", "fresh": "current", "ms": 1800, "st": 200},
            {"k": "index", "t": t + 4, "how": "saved", "fresh": "current", "ms": 40, "st": 200},
            {"k": "sync", "t": t + 3, "todo": 4, "files": 1, "bytes": 30_000, "search": 0, "ms": 500, "end": "failed", "err": "notes/idea/: 502"},
        ])
    ]
    out = io.StringIO()
    rum.report(rum.records(lines), out=out)
    text = out.getvalue()
    assert "2 page opens, 2 syncs" in text
    assert re.search(r"saved-slow\s+1", text)
    assert re.search(r"saved\s+1", text)
    assert "home-screen app" in text
    assert "downloaded 6.6 MB uncompressed in 5 files, of which search index 6.5 MB" in text
    assert "error x1: notes/idea/: 502" in text
    assert re.search(r"Search index requests: 2 .*'network': 1", text)
    assert "by folder: {'notes': 3, 'search': 1}" in text
    # First paint, split by how the page was served.
    assert re.search(r"saved-slow\s+median\s+900", text)


def test_the_report_reads_rotated_and_gzipped_logs(tmp_path):
    t = 1_700_000_000_000
    (tmp_path / "brain-rum.log").write_text(line([{"k": "open", "t": t, "how": "saved"}]))
    with gzip.open(tmp_path / "brain-rum.log.2.gz", "wt") as f:
        f.write(line([{"k": "open", "t": t - 1, "how": "network"}]))
    paths = sorted(str(p) for p in tmp_path.iterdir())
    assert len(rum.records(rum.read_lines(paths))) == 2


def test_an_empty_log_says_so():
    out = io.StringIO()
    rum.report([], out=out)
    assert out.getvalue().strip() == "No records yet."


def test_the_beacon_is_where_nginx_logs_it_and_the_worker_leaves_it_alone():
    nginx = (REPO / "gateway" / "deploy" / "nginx.conf").read_text()
    worker = (REPO / "site" / "sw.js").read_text()
    name = re.search(r'const BEACON = "([^"]+)"', worker).group(1)
    assert re.search(rf"location = /site/{name} \{{[^}}]*access_log /var/log/nginx/brain-rum\.log brain_rum;[^}}]*return 204;", nginx)
    assert "url.href.startsWith(at(BEACON))) return;" in worker
    assert str(rum.DEFAULT_LOGS).startswith("/var/log/nginx/brain-rum.log")


def test_the_page_reports_its_timings_to_the_worker():
    template = (REPO / "site" / "overrides" / "main.html").read_text()
    assert 'brain: "rum"' in template
    assert "first-contentful-paint" in template
