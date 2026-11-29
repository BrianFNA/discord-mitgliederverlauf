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
    Every fact carries a "more" object with a top-10 table for the detail view:
    {"note": str, "head": [col, ...], "rows": [{"u": user_id, "c": [cell, ...]}, ...]}.
    Only known members are named, consistent with build_export().
    """
    con = sqlite3.connect(DB_PATH)
    members = {r[0]: r[1] for r in con.execute("SELECT user_id, username FROM members")}
    rows = con.execute(
        "SELECT user_id, channel_name, char_length, timestamp FROM messages ORDER BY timestamp ASC"
    ).fetchall()
    con.close()

    # Server-wide numbers (channel totals, shares, writer counts) count every
    # message, so they match Discord's search and total_messages in data.json.
    # Only per-person rankings are limited to known members - messages from
    # deleted accounts ("Deleted User") would otherwise have no name to show.
    all_rows = rows
    rows = [r for r in rows if r[0] in members]
    facts = []
    top_n = 10
    month_names = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli",
                   "August", "September", "Oktober", "November", "Dezember"]

    def add(fid, icon, title, value, detail, user_id, more):
        facts.append({
            "id": fid, "icon": icon, "category": "messages", "title": title,
            "value": value, "detail": detail, "user_id": user_id, "more": more,
        })

    def fmt_day(d):
        return d.strftime("%d.%m.%Y")

    def num(n):
        return f"{round(n):,}".replace(",", ".")

    def pct(a, b):
        return f"{a / b * 100:.1f} %".replace(".", ",") if b else "0 %"

    def name(uid):
        return members[uid].removesuffix("#0")

    def ranked(items, cells):
        """items: list of (user_id or None, payload) -> numbered table rows."""
        return [{"u": uid, "c": [f"#{i + 1}"] + cells(uid, payload)}
                for i, (uid, payload) in enumerate(items[:top_n])]

    if rows:
        total = len(all_rows)
        per_user_day = Counter()
        per_user_hour = Counter()
        per_user_month = Counter()
        per_user_days = defaultdict(set)
        per_user_channels = defaultdict(Counter)
        per_user_chars = Counter()
        per_user_count = Counter()
        per_channel = Counter()
        channel_writers = defaultdict(set)
        early = Counter()
        longest = []

        for uid, channel, length, ts in rows:
            lt = _to_local(ts)
            day = lt.date()
            length = length or 0
            per_user_day[(uid, day)] += 1
            per_user_hour[(uid, lt.strftime("%Y-%m-%d %H"))] += 1
            per_user_month[(uid, lt.strftime("%Y-%m"))] += 1
            per_user_days[uid].add(day)
            per_user_channels[uid][channel] += 1
            per_user_chars[uid] += length
            per_user_count[uid] += 1
            if 5 <= lt.hour < 8:
                early[uid] += 1
            longest.append((length, uid, channel, lt))

        for uid, channel, _, _ in all_rows:
            per_channel[channel] += 1
            channel_writers[channel].add(uid)

        # Most messages by one person in one day
        items = [(uid, (day, cnt)) for (uid, day), cnt in per_user_day.most_common(top_n)]
        uid, (day, cnt) = items[0]
        add("msg_user_day", "🔥", "Meiste Nachrichten einer Person an einem Tag",
            f"{num(cnt)} Nachrichten", f"{name(uid)} am {fmt_day(day)}", uid,
            {"head": ["#", "Person", "Tag", "Nachrichten"],
             "rows": ranked(items, lambda u, p: [name(u), fmt_day(p[0]), num(p[1])])})

        # Most messages by one person in one hour
        def hour_label(h):
            return f"{h[8:10]}.{h[5:7]}.{h[:4]}, {h[11:13]}–{int(h[11:13]) + 1:02d} Uhr"
        items = [(uid, (hour, cnt)) for (uid, hour), cnt in per_user_hour.most_common(top_n)]
        uid, (hour, cnt) = items[0]
        add("msg_user_hour", "⚡", "Schnellste Tastatur", f"{num(cnt)} Nachrichten in einer Stunde",
            f"{name(uid)} am {hour_label(hour)}", uid,
            {"head": ["#", "Person", "Stunde", "Nachrichten"],
             "rows": ranked(items, lambda u, p: [name(u), hour_label(p[0]), num(p[1])])})

        # Most messages by one person in one month
        def month_label(m):
            return f"{month_names[int(m[5:]) - 1]} {m[:4]}"
        items = [(uid, (month, cnt)) for (uid, month), cnt in per_user_month.most_common(top_n)]
        uid, (month, cnt) = items[0]
        add("msg_user_month", "📝", "Meiste Nachrichten einer Person in einem Monat",
            f"{num(cnt)} Nachrichten", f"{name(uid)} im {month_label(month)}", uid,
            {"head": ["#", "Person", "Monat", "Nachrichten"],
             "rows": ranked(items, lambda u, p: [name(u), month_label(p[0]), num(p[1])])})

        # Longest single messages
        longest.sort(key=lambda x: -x[0])
        items = [(uid, (length, channel, lt)) for length, uid, channel, lt in longest[:top_n]]
        uid, (length, channel, lt) = items[0]
        add("msg_longest", "📜", "Längste Nachricht", f"{num(length)} Zeichen",
            f"{name(uid)} in #{channel} am {fmt_day(lt)}", uid,
            {"head": ["#", "Person", "Zeichen", "Channel", "Datum"],
             "rows": ranked(items, lambda u, p: [name(u), num(p[0]), f"#{p[1]}", fmt_day(p[2])])})

        # Average message length (at least 100 messages)
        avg = sorted(((u, per_user_chars[u] / c) for u, c in per_user_count.items() if c >= 100),
                     key=lambda x: -x[1])
        if avg:
            note = "Nur Personen mit mindestens 100 Nachrichten."
            head = ["#", "Person", "Ø Zeichen", "Nachrichten"]
            cells = lambda u, a: [name(u), f"{a:.0f}", num(per_user_count[u])]
            uid, a = avg[0]
            add("msg_avg_len", "✍️", "Schreibt die längsten Nachrichten", f"Ø {a:.0f} Zeichen",
                f"{name(uid)} (ab 100 Nachrichten)", uid,
                {"note": note, "head": head, "rows": ranked(avg, cells)})
            shortest = avg[::-1]
            uid, a = shortest[0]
            add("msg_short", "💨", "Fasst sich am kürzesten", f"Ø {a:.0f} Zeichen",
                f"{name(uid)} (ab 100 Nachrichten)", uid,
                {"note": note, "head": head, "rows": ranked(shortest, cells)})

        # Channels
        items = [(None, (ch, cnt)) for ch, cnt in per_channel.most_common()]
        ch, cnt = items[0][1]
        add("msg_channel", "#️⃣", "Beliebtester Text-Channel", f"#{ch}",
            f"{num(cnt)} Nachrichten ({pct(cnt, total)} aller Nachrichten)", None,
            {"head": ["#", "Channel", "Nachrichten", "Anteil", "Schreibende"],
             "rows": ranked(items, lambda u, p: [f"#{p[0]}", num(p[1]), pct(p[1], total), num(len(channel_writers[p[0]]))])})

        # Early birds
        if early:
            items = early.most_common(top_n)
            uid, cnt = items[0]
            add("msg_early", "🌅", "Frühaufsteher", name(uid),
                f"{num(cnt)} Nachrichten zwischen 5 und 8 Uhr", uid,
                {"head": ["#", "Person", "Nachrichten 5–8 Uhr", "Anteil an eigenen"],
                 "rows": ranked(items, lambda u, c: [name(u), num(c), pct(c, per_user_count[u])])})

        # Longest writing streak per person
        streaks = sorted(((u, _longest_streak(days)) for u, days in per_user_days.items()),
                         key=lambda x: -x[1][0])
        uid, (length, start, end) = streaks[0]
        add("msg_streak", "📆", "Längste Schreib-Serie", f"{length} Tage am Stück",
            f"{name(uid)} vom {fmt_day(start)} bis {fmt_day(end)}", uid,
            {"note": "Pro Person die längste Serie aufeinanderfolgender Tage mit mindestens einer Nachricht.",
             "head": ["#", "Person", "Tage", "Zeitraum"],
             "rows": ranked(streaks, lambda u, s: [name(u), num(s[0]), f"{fmt_day(s[1])} – {fmt_day(s[2])}"])})

        # Most different channels
        explorers = sorted(per_user_channels.items(), key=lambda x: -len(x[1]))
        uid, chans = explorers[0]
        add("msg_channels", "🧭", "Überall unterwegs", name(uid),
            f"hat in {len(chans)} verschiedenen Text-Channels geschrieben", uid,
            {"head": ["#", "Person", "Channels", "Lieblings-Channel"],
             "rows": ranked(explorers, lambda u, c: [name(u), num(len(c)), f"#{c.most_common(1)[0][0]}"])})

        # First messages ever
        items = [(uid, (channel, _to_local(ts))) for uid, channel, _, ts in rows[:top_n]]
        uid, (channel, lt) = items[0]
        add("msg_first", "🥚", "Die allererste Nachricht", name(uid),
            f"in #{channel} am {fmt_day(lt)}", uid,
            {"head": ["#", "Person", "Channel", "Zeitpunkt"],
             "rows": ranked(items, lambda u, p: [name(u), f"#{p[0]}", p[1].strftime("%d.%m.%Y, %H:%M")])})

    facts_out = {"generated_at": datetime.datetime.utcnow().isoformat() + "Z", "facts": facts}

    os.makedirs(os.path.dirname(FACTS_OUT_PATH), exist_ok=True)
    with open(FACTS_OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(facts_out, f, ensure_ascii=False, indent=2)

    print(f"Fakten geschrieben nach {FACTS_OUT_PATH} ({len(facts)} Nachrichten-Fakten).")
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
