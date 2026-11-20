"""
Exportiert die gesammelten Aktivitätsdaten aus activity.db als JSON für die
Website (docs/data.json) und veröffentlicht sie per Git-Push.

Eigenständig nutzbar:  python export_stats.py
Wird außerdem von bot.py importiert und alle 6 Stunden automatisch aufgerufen.
"""

import datetime
import json
import os
import subprocess
import sqlite3
from collections import Counter, defaultdict
from zoneinfo import ZoneInfo

DB_PATH = os.path.join(os.path.dirname(__file__), "activity.db")
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_PATH = os.path.join(REPO_ROOT, "aktivitaet", "data.json")
VOICELOG_OUT_PATH = os.path.join(REPO_ROOT, "aktivitaet", "voicelog.json")
DAILY_OUT_PATH = os.path.join(REPO_ROOT, "aktivitaet", "daily.json")
FACTS_OUT_PATH = os.path.join(REPO_ROOT, "aktivitaet", "facts.json")
LOCAL_TZ = ZoneInfo("Europe/Berlin")


def fetch_all(con, query):
    cur = con.cursor()
    cur.execute(query)
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, row)) for row in cur.fetchall()]


def build_export():
    con = sqlite3.connect(DB_PATH)

    members = fetch_all(con, "SELECT * FROM members")
    msg_counts = fetch_all(
        con, "SELECT user_id, COUNT(*) AS cnt FROM messages GROUP BY user_id"
    )
    voice_totals = fetch_all(
        con, "SELECT user_id, SUM(duration_seconds) AS secs FROM voice_sessions GROUP BY user_id"
    )
    member_events = fetch_all(
        con,
        "SELECT username, event_type, timestamp FROM member_events ORDER BY timestamp ASC"
    )
    # A user whose latest join/leave event is a leave is no longer on the server
    # (the members table keeps former members too).
    last_events = con.execute(
        "SELECT user_id, event_type FROM member_events e WHERE timestamp = "
        "(SELECT MAX(timestamp) FROM member_events WHERE user_id = e.user_id)"
    ).fetchall()
    con.close()
    left_ids = {uid for uid, ev in last_events if ev == "leave"}

    member_map = {m["user_id"]: m for m in members}
    msg_map = {r["user_id"]: r["cnt"] for r in msg_counts}
    voice_map = {r["user_id"]: r["secs"] for r in voice_totals}

    # Nur bekannte Mitglieder (mit Eintrag in der members-Tabelle) - Nachrichten/
    # Voice-Sessions von User-IDs ohne Mitgliedsdatensatz ("Unbekannt") werden
    # nicht als eigene Zeile aufgeführt, fließen aber weiter in die Gesamt-
    # summen (total_messages/total_voice_seconds) ein.
    users = []
    for uid, m in member_map.items():
        users.append({
            "user_id": uid,
            "username": m.get("username", "Unbekannt"),
            "avatar_url": m.get("avatar_url"),
            "message_count": msg_map.get(uid, 0),
            "voice_seconds": voice_map.get(uid, 0),
            "joined_at": m.get("joined_at"),
            "in_server": uid not in left_ids,
        })

    export = {
        "generated_at": datetime.datetime.utcnow().isoformat() + "Z",
        "total_messages": sum(msg_map.values()),
        "total_voice_seconds": sum(voice_map.values()),
        "member_count": len(members),
        "users": users,
        "member_events": member_events,
    }

    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(export, f, ensure_ascii=False, indent=2)

    print(f"Export geschrieben nach {OUT_PATH} ({len(users)} User erfasst).")
    return export


def build_voicelog():
    """Exportiert jede einzelne Voice-Session (für das versteckte Voice-Log-Panel)."""
    con = sqlite3.connect(DB_PATH)
    members = fetch_all(con, "SELECT user_id, username, avatar_url FROM members")
    sessions = fetch_all(
        con,
        "SELECT user_id, channel_name, joined_at, left_at, duration_seconds "
        "FROM voice_sessions ORDER BY joined_at ASC"
    )
    con.close()

    # Nur bekannte Mitglieder - Sessions von User-IDs ohne Mitgliedsdatensatz
    # ("Unbekannt") werden komplett verworfen, nicht nur unbenannt angezeigt.
    users = {m["user_id"]: {"username": m["username"], "avatar_url": m["avatar_url"]} for m in members}
    sessions = [s for s in sessions if s["user_id"] in users]

    voicelog = {
        "generated_at": datetime.datetime.utcnow().isoformat() + "Z",
        "users": users,
        "sessions": sessions,
    }

    os.makedirs(os.path.dirname(VOICELOG_OUT_PATH), exist_ok=True)
    with open(VOICELOG_OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(voicelog, f, ensure_ascii=False, indent=2)

    print(f"Voice-Log geschrieben nach {VOICELOG_OUT_PATH} ({len(sessions)} Sessions).")
    return voicelog


def build_daily():
    """Nachrichten und Voice-Sekunden pro Tag (UTC) für den Aktivitäts-Graphen."""
    con = sqlite3.connect(DB_PATH)
    msgs = con.execute(
        "SELECT substr(timestamp, 1, 10), COUNT(*) FROM messages GROUP BY 1"
    ).fetchall()
    voice = con.execute(
        "SELECT substr(joined_at, 1, 10), SUM(duration_seconds) FROM voice_sessions GROUP BY 1"
    ).fetchall()
    con.close()

    days = {}
    for day, count in msgs:
        days.setdefault(day, [0, 0])[0] = count
    for day, secs in voice:
        days.setdefault(day, [0, 0])[1] = int(secs)

    daily = {
        "generated_at": datetime.datetime.utcnow().isoformat() + "Z",
        "days": [[d, m, v] for d, (m, v) in sorted(days.items())],
    }

    os.makedirs(os.path.dirname(DAILY_OUT_PATH), exist_ok=True)
    with open(DAILY_OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(daily, f, ensure_ascii=False, separators=(",", ":"))

    print(f"Tagesaktivität geschrieben nach {DAILY_OUT_PATH} ({len(days)} Tage).")
    return daily


def _to_local(ts):
    """Stored timestamps are naive UTC ISO strings -> aware Europe/Berlin datetime."""
    dt = datetime.datetime.fromisoformat(ts.replace("Z", ""))
    return dt.replace(tzinfo=datetime.timezone.utc).astimezone(LOCAL_TZ)


def _longest_streak(dates):
    """Longest run of consecutive calendar days -> (length, first_day, last_day)."""
    best = (0, None, None)
    run_start = prev = None
    for d in sorted(dates):
        if prev is not None and (d - prev).days == 1:
            pass
        else:
            run_start = d
        length = (d - run_start).days + 1
        if length > best[0]:
            best = (length, run_start, d)
        prev = d
    return best


def build_facts():
    """Message-based facts for the "Fakten" tab.

    These need per-message data that only exists in activity.db, so they are
    computed here. All other facts (voice, daily totals, members) are computed
    in the browser from the other JSON exports (aktivitaet/facts.js).
    Only known members are named, consistent with build_export().
    """
    con = sqlite3.connect(DB_PATH)
    members = {r[0]: r[1] for r in con.execute("SELECT user_id, username FROM members")}
    rows = con.execute(
        "SELECT user_id, channel_name, char_length, timestamp FROM messages ORDER BY timestamp ASC"
    ).fetchall()
    con.close()

    rows = [r for r in rows if r[0] in members]
    facts = []

    def add(fid, icon, title, value, detail="", user_id=None):
        facts.append({
            "id": fid, "icon": icon, "category": "messages", "title": title,
            "value": value, "detail": detail, "user_id": user_id,
        })

    def fmt_day(d):
        return d.strftime("%d.%m.%Y")

    def num(n):
        return f"{n:,}".replace(",", ".")

    if not rows:
        facts_out = {"generated_at": datetime.datetime.utcnow().isoformat() + "Z", "facts": []}
    else:
        per_user_day = Counter()
        per_user_hour = Counter()
        per_user_days = defaultdict(set)
        per_user_channels = defaultdict(set)
        per_user_chars = Counter()
        per_user_count = Counter()
        per_channel = Counter()
        per_user_month = Counter()
        early = Counter()
        longest = None

        for uid, channel, length, ts in rows:
            lt = _to_local(ts)
            day = lt.date()
            per_user_day[(uid, day)] += 1
            per_user_hour[(uid, lt.strftime("%Y-%m-%d %H"))] += 1
            per_user_days[uid].add(day)
            per_user_channels[uid].add(channel)
            per_user_chars[uid] += length or 0
            per_user_count[uid] += 1
            per_channel[channel] += 1
            per_user_month[(uid, lt.strftime("%Y-%m"))] += 1
            if 5 <= lt.hour < 8:
                early[uid] += 1
            if longest is None or (length or 0) > longest[2]:
                longest = (uid, channel, length or 0, lt)

        (uid, day), cnt = per_user_day.most_common(1)[0]
        add("msg_user_day", "🔥", "Meiste Nachrichten einer Person an einem Tag",
            f"{num(cnt)} Nachrichten", f"{members[uid]} am {fmt_day(day)}", uid)

        (uid, hour), cnt = per_user_hour.most_common(1)[0]
        add("msg_user_hour", "⚡", "Schnellste Tastatur",
            f"{num(cnt)} Nachrichten in einer Stunde",
            f"{members[uid]} am {hour[8:10]}.{hour[5:7]}.{hour[:4]} zwischen {hour[11:13]} und {int(hour[11:13]) + 1:02d} Uhr", uid)

        uid, channel, length, lt = longest
        add("msg_longest", "📜", "Längste Nachricht", f"{num(length)} Zeichen",
            f"{members[uid]} in #{channel} am {fmt_day(lt)}", uid)

        avg = {u: per_user_chars[u] / c for u, c in per_user_count.items() if c >= 100}
        if avg:
            uid = max(avg, key=avg.get)
            add("msg_avg_len", "✍️", "Schreibt die längsten Nachrichten",
                f"Ø {avg[uid]:.0f} Zeichen", f"{members[uid]} (ab 100 Nachrichten)", uid)
            uid = min(avg, key=avg.get)
            add("msg_short", "💨", "Fasst sich am kürzesten",
                f"Ø {avg[uid]:.0f} Zeichen", f"{members[uid]} (ab 100 Nachrichten)", uid)

        channel, cnt = per_channel.most_common(1)[0]
        add("msg_channel", "#️⃣", "Beliebtester Text-Channel", f"#{channel}",
            f"{num(cnt)} Nachrichten ({cnt / len(rows) * 100:.0f} % aller Nachrichten)")

        (uid, month), cnt = per_user_month.most_common(1)[0]
        month_names = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli",
                       "August", "September", "Oktober", "November", "Dezember"]
        add("msg_user_month", "📝", "Meiste Nachrichten einer Person in einem Monat",
            f"{num(cnt)} Nachrichten", f"{members[uid]} im {month_names[int(month[5:]) - 1]} {month[:4]}", uid)
        if early:
            uid, cnt = early.most_common(1)[0]
            add("msg_early", "🌅", "Frühaufsteher", members[uid],
                f"{num(cnt)} Nachrichten zwischen 5 und 8 Uhr", uid)

        streaks = {u: _longest_streak(days) for u, days in per_user_days.items()}
        uid = max(streaks, key=lambda u: streaks[u][0])
        length, start, end = streaks[uid]
        add("msg_streak", "📆", "Längste Schreib-Serie", f"{length} Tage am Stück",
            f"{members[uid]} vom {fmt_day(start)} bis {fmt_day(end)}", uid)

        uid = max(per_user_channels, key=lambda u: len(per_user_channels[u]))
        add("msg_channels", "🧭", "Überall unterwegs", members[uid],
            f"hat in {len(per_user_channels[uid])} verschiedenen Text-Channels geschrieben", uid)

        uid, channel, length, ts = rows[0]
        add("msg_first", "🥚", "Die allererste Nachricht", members[uid],
            f"in #{channel} am {fmt_day(_to_local(ts))}", uid)

        facts_out = {"generated_at": datetime.datetime.utcnow().isoformat() + "Z", "facts": facts}

    os.makedirs(os.path.dirname(FACTS_OUT_PATH), exist_ok=True)
    with open(FACTS_OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(facts_out, f, ensure_ascii=False, indent=2)

    print(f"Fakten geschrieben nach {FACTS_OUT_PATH} ({len(facts_out['facts'])} Nachrichten-Fakten).")
    return facts_out


def push_to_github():
    timestamp = datetime.datetime.utcnow().strftime("%Y-%m-%d %H:%M UTC")
    try:
        subprocess.run(
            ["git", "add", "aktivitaet/data.json", "aktivitaet/voicelog.json", "aktivitaet/daily.json", "aktivitaet/facts.json"],
            cwd=REPO_ROOT, check=True, capture_output=True, text=True,
        )
        commit = subprocess.run(
            ["git", "commit", "-m", f"Aktivitäts-Update {timestamp}"],
            cwd=REPO_ROOT, capture_output=True, text=True,
        )
        if commit.returncode != 0 and "nothing to commit" not in commit.stdout:
            print(f"git commit: {commit.stdout}{commit.stderr}")
            return
        # Falls zwischendurch (z.B. vom PC) Code gepusht wurde, sonst würde der Push
        # abgelehnt. "-X theirs" bevorzugt beim Rebase unseren frisch erzeugten Export.
        pull = subprocess.run(
            ["git", "pull", "--rebase", "--autostash", "-X", "theirs", "--no-edit"],
            cwd=REPO_ROOT, capture_output=True, text=True,
        )
        if pull.returncode != 0:
            subprocess.run(["git", "rebase", "--abort"], cwd=REPO_ROOT, capture_output=True, text=True)
            print(f"git pull --rebase fehlgeschlagen: {pull.stdout}{pull.stderr}")
            return
        push = subprocess.run(
            ["git", "push"],
            cwd=REPO_ROOT, capture_output=True, text=True,
        )
        if push.returncode != 0:
            print(f"git push fehlgeschlagen: {push.stderr}")
        else:
            print("Erfolgreich zu GitHub gepusht.")
    except subprocess.CalledProcessError as e:
        print(f"Git-Fehler: {e.stderr}")


if __name__ == "__main__":
    build_export()
    build_voicelog()
    build_daily()
    build_facts()
