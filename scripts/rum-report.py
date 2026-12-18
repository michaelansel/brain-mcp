#!/usr/bin/env python3
"""Sums up what readers' phones report about opening the brain site.

site/sw.js keeps a record of every page open and every sync, and sends them
to /site/beacon, which nginx writes one request per line to brain-rum.log (see
gateway/deploy/nginx.conf). This reads those lines, rotated and gzipped ones
included, and prints how pages were served, how long they took to show, and
what syncing downloaded. Standard library only, so it runs on the server:

    scripts/rum-report.py [--days N] [log files...]

With no files it reads /var/log/nginx/brain-rum.log*.

Record kinds, as sw.js writes them:
  open  a page open, as the service worker saw it: how it was served ("saved",
        "network", "saved-offline", ...), what the freshness check found
        (fresh), how long version.txt took (vms) and the worker took (ms)
  page  the same open, as the page measured it: time to first byte (ttfb),
        first paint (fcp), DOM ready (dcl), load, and whether it ran as the
        home-screen app (app); joined to its open by client id (c)
  index the search index, asked for when search is first used on a page: how
        it was served ("saved", "network", "saved-slow") and how long it took
  sync  one background download: how many files the build changed (todo) and
        in which top-level folders (where), the files and bytes saved
        (uncompressed), the search index's share (search), how long, and how
        it ended (end)
"""

from __future__ import annotations

import argparse
import collections
import datetime as dt
import glob
import gzip
import json
import statistics
import sys
import urllib.parse
from typing import Iterable

DEFAULT_LOGS = "/var/log/nginx/brain-rum.log*"


def read_lines(paths: Iterable[str]) -> Iterable[str]:
    for path in paths:
        opener = gzip.open if path.endswith(".gz") else open
        with opener(path, "rt", encoding="utf-8", errors="replace") as f:
            yield from f


def records(lines: Iterable[str]) -> list[dict]:
    """Every record in the log lines, each with the sender's device and login,
    once: a batch whose answer was lost is sent again, and counted once."""
    seen = set()
    out = []
    for line in lines:
        try:
            entry = json.loads(line)
            batch = json.loads(urllib.parse.unquote(entry.get("d", "")))
        except ValueError:
            continue
        if not isinstance(batch, list):
            continue
        for rec in batch:
            if not isinstance(rec, dict) or not isinstance(rec.get("t"), (int, float)):
                continue
            key = (rec.get("k"), rec.get("t"), rec.get("c"), rec.get("p"))
            if key in seen:
                continue
            seen.add(key)
            rec["device"] = device(entry.get("ua", ""))
            rec["who"] = entry.get("who", "")
            out.append(rec)
    out.sort(key=lambda r: r["t"])
    return out


def device(ua: str) -> str:
    for name in ("iPhone", "iPad", "Android", "Macintosh", "Windows", "Linux"):
        if name in ua:
            return "Mac" if name == "Macintosh" else name
    return "other"


def when(rec: dict) -> dt.datetime:
    return dt.datetime.fromtimestamp(rec["t"] / 1000).astimezone()


def spread(values: list) -> str:
    """Median, 90th percentile and worst of some milliseconds."""
    values = sorted(v for v in values if isinstance(v, (int, float)))
    if not values:
        return "-"
    p90 = values[min(len(values) - 1, int(len(values) * 0.9))]
    return f"median {statistics.median(values):6.0f}  p90 {p90:6.0f}  max {values[-1]:6.0f}  (n={len(values)})"


def mb(n: float) -> str:
    return f"{n / 1e6:.1f} MB"


def report(recs: list[dict], out=sys.stdout) -> None:
    def say(*parts):
        print(*parts, file=out)

    if not recs:
        say("No records yet.")
        return
    opens = [r for r in recs if r.get("k") == "open"]
    pages = [r for r in recs if r.get("k") == "page"]
    syncs = [r for r in recs if r.get("k") == "sync"]
    say(f"{when(recs[0]):%Y-%m-%d %H:%M} to {when(recs[-1]):%Y-%m-%d %H:%M}: "
        f"{len(opens)} page opens, {len(syncs)} syncs")
    say("By device:", dict(collections.Counter(r["device"] for r in opens).most_common()))

    say("\nHow pages were served (sw.js):")
    for how, n in collections.Counter(r.get("how") for r in opens).most_common():
        say(f"  {how:<20} {n:4}")
    say("What the freshness check found (eventually):")
    for fresh, n in collections.Counter(r.get("fresh") for r in opens).most_common():
        say(f"  {fresh:<20} {n:4}")

    say("\nTimes, ms:")
    say("  version.txt answer   ", spread([r.get("vms") for r in opens]))
    say("  worker, tap to answer", spread([r.get("ms") for r in opens]))
    say("  first byte (page)    ", spread([r.get("ttfb") for r in pages]))
    say("  first paint (page)   ", spread([r.get("fcp") for r in pages]))
    say("  load (page)          ", spread([r.get("load") for r in pages]))

    by_client = {(r.get("c"), r.get("p")): r for r in opens if r.get("c")}
    joined = collections.defaultdict(list)
    for r in pages:
        o = by_client.get((r.get("c"), r.get("p")))
        if o:
            joined[o.get("how")].append(r.get("fcp") if r.get("fcp") is not None else r.get("dcl"))
    if joined:
        say("First paint (or DOM ready) by how the page was served:")
        for how, values in sorted(joined.items(), key=lambda kv: -len(kv[1])):
            say(f"  {how:<20}", spread(values))

    apps = collections.Counter("home-screen app" if r.get("app") else "browser tab" for r in pages)
    navs = collections.Counter(r.get("nav") for r in pages)
    say("\nOpened as:", dict(apps), " Navigation:", dict(navs))

    indexes = [r for r in recs if r.get("k") == "index"]
    if indexes:
        say(f"\nSearch index requests: {len(indexes)} (made when search is first used on a page), served as",
            dict(collections.Counter(r.get("how") for r in indexes)))
        say("  worker, request to answer", spread([r.get("ms") for r in indexes]))

    if syncs:
        say("\nSyncs:")
        say("  ended:", dict(collections.Counter(r.get("end") for r in syncs)))
        say(f"  downloaded {mb(sum(r.get('bytes') or 0 for r in syncs))} uncompressed in "
            f"{sum(r.get('files') or 0 for r in syncs)} files, of which search index "
            f"{mb(sum(r.get('search') or 0 for r in syncs))}")
        say("  time per sync       ", spread([r.get("ms") for r in syncs]))
        folders = collections.Counter()
        for r in syncs:
            if isinstance(r.get("where"), dict):
                folders.update({k or "(root)": v for k, v in r["where"].items() if isinstance(v, int)})
        if folders:
            say("  files to fetch, by folder:", dict(folders.most_common(12)))
        errors = collections.Counter(r.get("err") for r in syncs if r.get("err"))
        for err, n in errors.most_common(5):
            say(f"  error x{n}: {err}")

    say("\nPer day: opens, syncs, MB synced (uncompressed), of which search index")
    days = collections.defaultdict(lambda: [0, 0, 0, 0])
    for r in opens:
        days[when(r).date()][0] += 1
    for r in syncs:
        d = days[when(r).date()]
        d[1] += 1
        d[2] += r.get("bytes") or 0
        d[3] += r.get("search") or 0
    for day in sorted(days):
        o, s, b, idx = days[day]
        say(f"  {day}  {o:4} opens  {s:3} syncs  {b / 1e6:6.1f} MB  {idx / 1e6:6.1f} MB")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("logs", nargs="*")
    parser.add_argument("--days", type=float, help="only the last N days")
    args = parser.parse_args(argv)
    paths = args.logs or sorted(glob.glob(DEFAULT_LOGS))
    recs = records(read_lines(paths))
    if args.days:
        cutoff = (dt.datetime.now().timestamp() - args.days * 86400) * 1000
        recs = [r for r in recs if r["t"] >= cutoff]
    report(recs)


if __name__ == "__main__":
    main()
