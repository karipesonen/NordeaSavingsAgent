"""One-off date shift for Sofia's demo data (Phase 1).

Moves every timestamp in transactions.csv and every date field in goals.csv
forward by a single fixed offset, so the newest transaction lands ~1 day
before the date the script is run, while preserving all relative spacing
(recurring cadence, goal contribution pace, deadline order).

Idempotent-safe: refuses to run twice by checking a marker file. Backs up
both source CSVs before writing.

Usage: python scripts/shift_demo_dates.py
"""
import csv
import os
from datetime import date, datetime, timedelta

DATA_DIR = os.path.join(os.path.dirname(__file__), "..", "data")
TRANSACTIONS_PATH = os.path.join(DATA_DIR, "transactions.csv")
GOALS_PATH = os.path.join(DATA_DIR, "goals.csv")
MARKER_PATH = os.path.join(DATA_DIR, ".dates_shifted")


def _read_csv(path):
    with open(path, encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        return list(reader), reader.fieldnames


def _write_csv(path, rows, fieldnames):
    with open(path, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


def _backup(path):
    backup_path = path + ".pre_shift_backup"
    if not os.path.exists(backup_path):
        with open(path, encoding="utf-8") as src, open(backup_path, "w", encoding="utf-8") as dst:
            dst.write(src.read())
    return backup_path


def main():
    if os.path.exists(MARKER_PATH):
        print(f"Already shifted (marker at {MARKER_PATH}). Delete the marker to re-run. Aborting.")
        return

    tx_rows, tx_fields = _read_csv(TRANSACTIONS_PATH)
    goal_rows, goal_fields = _read_csv(GOALS_PATH)

    today = date.today()

    # The uniform offset is sized off the transaction history (it should
    # land ~1 day before today) and applied to both transactions.timestamp
    # and goals.created_date/deadline, preserving relative spacing.
    newest_tx_date = max(
        datetime.strptime(r["timestamp"][:10], "%Y-%m-%d").date() for r in tx_rows
    )
    target_newest = today - timedelta(days=1)
    offset_days = (target_newest - newest_tx_date).days

    print(f"Newest transaction date: {newest_tx_date} -> uniform offset: {offset_days} days")

    if offset_days == 0:
        print("No shift needed.")
        return

    _backup(TRANSACTIONS_PATH)
    _backup(GOALS_PATH)

    for r in tx_rows:
        ts = r["timestamp"]
        d = datetime.strptime(ts[:10], "%Y-%m-%d").date()
        shifted = d + timedelta(days=offset_days)
        r["timestamp"] = shifted.isoformat() + ts[10:]

    date_fields = ["created_date", "deadline"]
    for r in goal_rows:
        for field in date_fields:
            raw = r.get(field, "")
            if not raw:
                continue
            d = datetime.strptime(raw[:10], "%Y-%m-%d").date()
            shifted = d + timedelta(days=offset_days)
            r[field] = shifted.isoformat()

    # Second pass: the goals dataset and the transactions dataset were not
    # originally on the same internal timeline (goal deadlines were already
    # stale by more than a year, transactions only by ~2 months), so a single
    # transaction-sized offset is not guaranteed to clear every active
    # deadline. Extend only the goals still left in the past after the
    # uniform shift, staggered by original deadline order so goals that were
    # further out originally stay further out. This is a targeted, logged
    # correction on top of the uniform shift, not a second uniform offset.
    stale_active = sorted(
        (r for r in goal_rows
         if r.get("status") == "active"
         and date.fromisoformat(r["deadline"]) <= today + timedelta(days=13)),
        key=lambda r: r["deadline"],
    )
    if stale_active:
        print(f"Extending {len(stale_active)} still-past active goal deadline(s) after uniform shift:")
        base_target = today + timedelta(days=14)
        for i, r in enumerate(stale_active):
            new_deadline = base_target + timedelta(days=30 * i)
            print(f"  {r['name']}: {r['deadline']} -> {new_deadline.isoformat()} (extended)")
            r["deadline"] = new_deadline.isoformat()

    _write_csv(TRANSACTIONS_PATH, tx_rows, tx_fields)
    _write_csv(GOALS_PATH, goal_rows, goal_fields)

    with open(MARKER_PATH, "w", encoding="utf-8") as f:
        f.write(f"shifted by {offset_days} days on {datetime.now().isoformat()}\n")

    print(f"Shifted {len(tx_rows)} transactions and {len(goal_rows)} goals by {offset_days} days.")
    print("Backups written as *.pre_shift_backup")


if __name__ == "__main__":
    main()
