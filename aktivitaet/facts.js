/* "Fakten" tab: fun records and statistics.
 *
 * Most facts are computed here in the browser from the existing exports
 * (data.json, daily.json, voicelog.json), so they stay current automatically.
 * Facts that need per-message data come pre-computed from facts.json
 * (built by activity-bot/export_stats.py -> build_facts()); if that file
 * does not exist yet, those facts are simply left out.
 */
(function () {
  const MAX_FACTS = 50;
  const TZ = "Europe/Berlin";
  const WEEKDAYS = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"];
  const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni",
    "Juli", "August", "September", "Oktober", "November", "Dezember"];
  const CATEGORIES = [
    { id: "voice", label: "🎙️ Voice" },
    { id: "messages", label: "💬 Nachrichten" },
    { id: "members", label: "👥 Mitglieder" },
  ];

  const wrapEl = document.getElementById("facts-wrap");
  let loadPromise = null;

  // ---------- helpers ----------

  const partsFmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  });
  const WD_INDEX = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

  function parseUtc(iso) {
    if (!iso) return null;
    return new Date(/[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : iso + "Z");
  }

  // Calendar parts of a timestamp in Berlin time.
  function local(iso) {
    const d = parseUtc(iso);
    const p = {};
    for (const part of partsFmt.formatToParts(d)) p[part.type] = part.value;
    return {
      date: d,
      day: `${p.year}-${p.month}-${p.day}`,
      year: +p.year, month: +p.month, hour: +p.hour, minute: +p.minute,
      weekday: WD_INDEX[p.weekday],
      time: `${p.hour}:${p.minute}`,
    };
  }

  // "2021-10-10" -> "10.10.2021"
  function dayStr(day) {
    const [y, m, d] = day.split("-");
    return `${d}.${m}.${y}`;
  }

  function dayToNum(day) {
    return Math.round(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) / 86400000);
  }

  function num(n) {
    return Math.round(n).toLocaleString("de-DE");
  }

  function dur(seconds) {
    return window.formatDuration ? window.formatDuration(seconds) : `${Math.round(seconds / 3600)}h`;
  }

  function hours(seconds) {
    return `${num(seconds / 3600)} Stunden`;
  }

  function cleanName(name) {
    return (name || "Unbekannt").replace(/#0$/, "");
  }

  // Known genders for titles like "König" / "Königin"; everyone else gets the neutral form.
  const GENDER = { brian_fna: "m", ellen2511: "f" };

  function title(user, male, female, neutral) {
    const g = user && GENDER[cleanName(user.username).toLowerCase()];
    return g === "m" ? male : g === "f" ? female : neutral;
  }

  function maxBy(items, fn) {
    let best = null;
    let bestVal = -Infinity;
    for (const it of items) {
      const v = fn(it);
      if (v > bestVal) { bestVal = v; best = it; }
    }
    return best;
  }

  function topEntry(map) {
    let bestKey = null;
    let bestVal = -Infinity;
    for (const [k, v] of map) if (v > bestVal) { bestVal = v; bestKey = k; }
    return bestKey === null ? null : [bestKey, bestVal];
  }

  function addTo(map, key, val) {
    map.set(key, (map.get(key) || 0) + val);
  }

  // Longest run of consecutive days -> {len, start, end}
  function longestStreak(daySet) {
    const nums = [...daySet].map(dayToNum).sort((a, b) => a - b);
    let best = { len: 0, start: 0, end: 0 };
    let runStart = null;
    for (let i = 0; i < nums.length; i++) {
      if (i === 0 || nums[i] - nums[i - 1] !== 1) runStart = nums[i];
      const len = nums[i] - runStart + 1;
      if (len > best.len) best = { len, start: runStart, end: nums[i] };
    }
    return best;
  }

  function numToDayStr(n) {
    const d = new Date(n * 86400000);
    return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
  }

  // ---------- fact computation ----------

  function computeFacts(data, daily, vlog) {
    const facts = [];
    const users = data.users || [];
    const byId = new Map(users.map((u) => [u.user_id, u]));
    const byName = new Map(users.map((u) => [u.username, u]));
    const vUsers = (vlog && vlog.users) || {};
    const nameOf = (id) => cleanName((byId.get(id) || vUsers[id] || {}).username);
    const add = (category, icon, title, value, detail, userId) =>
      facts.push({ category, icon, title, value, detail: detail || "", user_id: userId || null });

    // ----- Voice -----
    const sessions = ((vlog && vlog.sessions) || []).filter((s) => s.duration_seconds > 0);
    if (sessions.length) {
      const enriched = sessions.map((s) => ({
        ...s,
        start: parseUtc(s.joined_at).getTime(),
        end: parseUtc(s.left_at).getTime(),
        loc: local(s.joined_at),
      }));
      const byChannel = new Map();
      for (const s of enriched) {
        if (!byChannel.has(s.channel_name)) byChannel.set(s.channel_name, []);
        byChannel.get(s.channel_name).push(s);
      }

      // "Company time": only the time a person shared a channel with at least one
      // other person. Sessions where someone stayed connected alone (crashed client,
      // missing leave event - the bot then keeps up to 24h) no longer distort records.
      const company = new Map(); // user_id -> [[start, end, channel], ...]
      let roomPeak = { best: 0 };
      for (const [name, list] of byChannel) {
        const ev = [];
        for (const s of list) { ev.push([s.start, 1, s.user_id]); ev.push([s.end, -1, s.user_id]); }
        ev.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
        const present = new Map();
        let prev = null;
        for (const [t, d, uid] of ev) {
          if (prev !== null && t > prev && present.size >= 2) {
            for (const u of present.keys()) {
              if (!company.has(u)) company.set(u, []);
              const iv = company.get(u);
              const last = iv[iv.length - 1];
              if (last && last[1] === prev && last[2] === name) last[1] = t;
              else iv.push([prev, t, name]);
            }
          }
          const c = (present.get(uid) || 0) + d;
          if (c > 0) present.set(uid, c); else present.delete(uid);
          if (present.size > roomPeak.best) roomPeak = { best: present.size, at: t, name };
          prev = t;
        }
      }

      // Longest stretch with company per person (gaps up to 2 minutes are bridged)
      // and company time per person and calendar day (Berlin) / month.
      const GAP = 2 * 60 * 1000;
      let bestRun = null;
      const userDay = new Map();
      const userMonth = new Map();
      for (const [uid, ivs] of company) {
        ivs.sort((a, b) => a[0] - b[0]);
        let run = null;
        const merged = [];
        for (const [a, b, ch] of ivs) {
          if (run && a <= run.end + GAP) run.end = Math.max(run.end, b);
          else { if (run) merged.push(run); run = { start: a, end: b, channel: ch }; }
        }
        if (run) merged.push(run);
        for (const r of merged) {
          if (!bestRun || r.end - r.start > bestRun.end - bestRun.start) bestRun = { ...r, uid };
        }
        // exact union (no bridging) for daily totals, split at Berlin midnight
        let cur = null;
        const exact = [];
        for (const [a, b] of ivs) {
          if (cur && a <= cur[1]) cur[1] = Math.max(cur[1], b);
          else { if (cur) exact.push(cur); cur = [a, b]; }
        }
        if (cur) exact.push(cur);
        for (let [a, b] of exact) {
          while (a < b) {
            const l = local(new Date(a).toISOString());
            let next = a + ((24 - l.hour) * 60 - l.minute) * 60000 - (a % 60000);
            while (local(new Date(next).toISOString()).day === l.day) next += 3600000;
            while (next - 3600000 > a && local(new Date(next - 3600000).toISOString()).day !== l.day) next -= 3600000;
            const e = Math.min(b, next);
            addTo(userDay, `${uid}|${l.day}`, (e - a) / 1000);
            addTo(userMonth, `${uid}|${l.day.slice(0, 7)}`, (e - a) / 1000);
            a = e;
          }
        }
      }

      if (bestRun) {
        const l = local(new Date(bestRun.start).toISOString());
        add("voice", "🏆", "Längste Voice-Session", dur((bestRun.end - bestRun.start) / 1000),
          `${nameOf(bestRun.uid)} in „${bestRun.channel}“ ab ${dayStr(l.day)}, ${l.time} Uhr – gezählt nur mit mindestens einer weiteren Person im Channel`, bestRun.uid);
      }

      const topVoice = maxBy(users, (u) => u.voice_seconds);
      if (topVoice && data.total_voice_seconds) {
        add("voice", "🎤", title(topVoice, "Voice-König", "Voice-Königin", "Voice-König:in"), cleanName(topVoice.username),
          `${hours(topVoice.voice_seconds)} insgesamt – ${(topVoice.voice_seconds / data.total_voice_seconds * 100).toFixed(0)} % aller Voice-Zeit`,
          topVoice.user_id);
      }

      const ud = topEntry(userDay);
      if (ud) {
        const [udUser, udDay] = ud[0].split("|");
        add("voice", "📞", "Meiste Voice-Zeit einer Person an einem Tag", dur(ud[1]),
          `${nameOf(udUser)} am ${dayStr(udDay)} (0–24 Uhr, nur Zeit mit anderen im Channel)`, udUser);
      }

      const um = topEntry(userMonth);
      if (um) {
        const [umUser, umMonth] = um[0].split("|");
        add("voice", "🗣️", "Gesprächigster Monat einer Person", hours(um[1]),
          `${nameOf(umUser)} im ${MONTHS[+umMonth.slice(5) - 1]} ${umMonth.slice(0, 4)}`, umUser);
      }

      const userSessions = new Map();
      const userDays = new Map();
      const channelTime = new Map();
      const hourCount = new Array(24).fill(0);
      const weekdayTime = new Array(7).fill(0);
      const thisYear = String(local(new Date().toISOString()).year);
      const yearVoice = new Map();
      for (const s of enriched) {
        addTo(channelTime, s.channel_name, s.duration_seconds);
        weekdayTime[s.loc.weekday] += s.duration_seconds;
        if (String(s.loc.year) === thisYear) addTo(yearVoice, s.user_id, s.duration_seconds);
        if (s.duration_seconds < 60) continue;
        addTo(userSessions, s.user_id, 1);
        hourCount[s.loc.hour]++;
        if (!userDays.has(s.user_id)) userDays.set(s.user_id, new Set());
        userDays.get(s.user_id).add(s.loc.day);
      }

      const [sessUser, sessCount] = topEntry(userSessions);
      add("voice", "🔁", "Meiste Voice-Sessions", `${num(sessCount)} Sessions`, `${nameOf(sessUser)} (ab 1 Minute)`, sessUser);

      const [regular, regDays] = maxBy([...userDays], ([, set]) => set.size);
      add("voice", "🏠", "Stammgast", nameOf(regular),
        `an ${num(regDays.size)} verschiedenen Tagen im Voice`, regular);

      const star = topEntry(yearVoice);
      if (star) {
        add("voice", "🌟", `Voice-Star ${thisYear}`, nameOf(star[0]),
          `${hours(star[1])} im Voice seit Jahresbeginn`, star[0]);
      }

      const [chan, chanSecs] = topEntry(channelTime);
      add("voice", "🛋️", "Beliebtester Voice-Channel", chan,
        `${hours(chanSecs)} – ${(chanSecs / data.total_voice_seconds * 100).toFixed(0)} % der gesamten Voice-Zeit`);

      if (roomPeak.at) {
        const l = local(new Date(roomPeak.at).toISOString());
        add("voice", "🎉", "Größte Runde", `${roomPeak.best} Leute gleichzeitig`,
          `in „${roomPeak.name}“ am ${dayStr(l.day)} um ${l.time} Uhr`);
      }

      // Best duo: most time spent together in the same channel
      const pairTime = new Map();
      for (const list of byChannel.values()) {
        list.sort((a, b) => a.start - b.start);
        let active = [];
        for (const s of list) {
          active = active.filter((a) => a.end > s.start);
          for (const a of active) {
            if (a.user_id === s.user_id) continue;
            const overlap = (Math.min(a.end, s.end) - s.start) / 1000;
            if (overlap <= 0) continue;
            const key = a.user_id < s.user_id ? `${a.user_id}|${s.user_id}` : `${s.user_id}|${a.user_id}`;
            addTo(pairTime, key, overlap);
          }
          active.push(s);
        }
      }
      const duo = topEntry(pairTime);
      if (duo) {
        const [a, b] = duo[0].split("|");
        add("voice", "👯", "Bestes Voice-Duo", `${nameOf(a)} & ${nameOf(b)}`,
          `${hours(duo[1])} gemeinsam im selben Channel`, a);
      }

      let streakUser = null; let streak = { len: 0 };
      for (const [uid, days] of userDays) {
        const st = longestStreak(days);
        if (st.len > streak.len) { streak = st; streakUser = uid; }
      }
      add("voice", "📆", "Längste Voice-Serie", `${streak.len} Tage am Stück`,
        `${nameOf(streakUser)} vom ${numToDayStr(streak.start)} bis ${numToDayStr(streak.end)}`, streakUser);

      const real = enriched.filter((s) => s.duration_seconds >= 60);
      const avg = real.reduce((sum, s) => sum + s.duration_seconds, 0) / Math.max(1, real.length);
      add("voice", "⏱️", "Durchschnittliche Voice-Session", dur(avg),
        `über ${num(real.length)} Sessions ab 1 Minute`);

      const first = enriched.reduce((a, b) => (a.start <= b.start ? a : b));
      add("voice", "🥇", "Die allererste Voice-Session", nameOf(first.user_id),
        `in „${first.channel_name}“ am ${dayStr(first.loc.day)} um ${first.loc.time} Uhr`, first.user_id);

      const primeHour = hourCount.indexOf(Math.max(...hourCount));
      add("voice", "🕗", "Voice-Primetime", `${String(primeHour).padStart(2, "0")}–${String((primeHour + 1) % 24).padStart(2, "0")} Uhr`,
        "in dieser Stunde starten die meisten Voice-Sessions");

      const wd = weekdayTime.indexOf(Math.max(...weekdayTime));
      add("voice", "📅", "Liebster Voice-Wochentag", WEEKDAYS[wd],
        `${(weekdayTime[wd] / weekdayTime.reduce((a, b) => a + b, 0) * 100).toFixed(0)} % der gesamten Voice-Zeit`);
    }

    if (data.total_voice_seconds) {
      const years = data.total_voice_seconds / (365.25 * 86400);
      add("voice", "🌍", "Voice-Zeit in Perspektive", `${years.toLocaleString("de-DE", { maximumFractionDigits: 1 })} Jahre`,
        `alle Voice-Zeiten aneinandergereiht – ${num(data.total_voice_seconds / 3600)} Stunden`);
    }

    // ----- Daily totals (server-wide, UTC days) -----
    const days = (daily && daily.days) || [];
    if (days.length) {
      const maxVoiceDay = maxBy(days, (d) => d[2]);
      add("voice", "🔊", "Voice-Rekordtag des Servers", dur(maxVoiceDay[2]),
        `am ${dayStr(maxVoiceDay[0])} – die Voice-Zeit aller Personen zusammengezählt`);

      const months = new Map();
      for (const [d, , v] of days) addTo(months, d.slice(0, 7), v);
      const [vm, vmSecs] = topEntry(months);
      add("voice", "🗓️", "Voice-Rekordmonat", `${MONTHS[+vm.slice(5) - 1]} ${vm.slice(0, 4)}`, hours(vmSecs));

      if (data.total_messages) {
        const firstMsgDay = days.find((d) => d[1] > 0);
        const span = Math.floor(Date.now() / 86400000) - dayToNum(firstMsgDay[0]) + 1;
        add("messages", "💬", "Alle Nachrichten zusammen", `${num(data.total_messages)} Nachrichten`,
          `seit dem ${dayStr(firstMsgDay[0])} – im Schnitt ${num(data.total_messages / span)} pro Tag`);
      }

      const maxMsgDay = maxBy(days, (d) => d[1]);
      add("messages", "📈", "Meiste Nachrichten an einem Tag", `${num(maxMsgDay[1])} Nachrichten`,
        `am ${dayStr(maxMsgDay[0])} – der ganze Server zusammen`);

      // Busiest Monday-to-Sunday week
      const weeks = new Map();
      for (const [d, m] of days) {
        const n = dayToNum(d);
        const monday = n - ((new Date(n * 86400000).getUTCDay() + 6) % 7);
        addTo(weeks, monday, m);
      }
      const [wk, wkCount] = topEntry(weeks);
      add("messages", "🚀", "Aktivste Woche", `${num(wkCount)} Nachrichten`,
        `vom ${numToDayStr(wk)} bis ${numToDayStr(wk + 6)}`);

      const msgMonths = new Map();
      const msgYears = new Map();
      const msgWeekday = new Array(7).fill(0);
      for (const [d, m] of days) {
        addTo(msgMonths, d.slice(0, 7), m);
        addTo(msgYears, d.slice(0, 4), m);
        msgWeekday[(new Date(d + "T12:00:00Z").getUTCDay() + 6) % 7] += m;
      }
      const [mm, mmCount] = topEntry(msgMonths);
      add("messages", "🗓️", "Aktivster Monat", `${MONTHS[+mm.slice(5) - 1]} ${mm.slice(0, 4)}`,
        `${num(mmCount)} Nachrichten`);
      const [my, myCount] = topEntry(msgYears);
      add("messages", "🏅", "Rekordjahr", my, `${num(myCount)} Nachrichten in einem Jahr`);
      const mwd = msgWeekday.indexOf(Math.max(...msgWeekday));
      add("messages", "📅", "Schreibfreudigster Wochentag", WEEKDAYS[mwd],
        `${(msgWeekday[mwd] / msgWeekday.reduce((a, b) => a + b, 0) * 100).toFixed(0)} % aller Nachrichten`);

      const msgDays = days.filter((d) => d[1] > 0).map((d) => dayToNum(d[0]));
      let gap = { len: 0 };
      for (let i = 1; i < msgDays.length; i++) {
        const g = msgDays[i] - msgDays[i - 1] - 1;
        if (g > gap.len) gap = { len: g, from: msgDays[i - 1] + 1, to: msgDays[i] - 1 };
      }
      if (gap.len > 0) {
        add("messages", "🤐", "Längste Funkstille", `${gap.len} Tage ohne Nachricht`,
          `vom ${numToDayStr(gap.from)} bis ${numToDayStr(gap.to)}`);
      }
      const msgStreak = longestStreak(new Set(days.filter((d) => d[1] > 0).map((d) => d[0])));
      add("messages", "🔗", "Längste Serie mit Nachrichten", `${msgStreak.len} Tage am Stück`,
        `vom ${numToDayStr(msgStreak.start)} bis ${numToDayStr(msgStreak.end)} wurde jeden Tag geschrieben`);

      const firstDay = days[0][0];
      const age = Math.floor(Date.now() / 86400000) - dayToNum(firstDay);
      add("members", "🎂", "Server-Alter", `${num(age)} Tage`, `erste Aktivität am ${dayStr(firstDay)}`);
    }

    // ----- Per-user totals -----
    if (users.length && data.total_messages) {
      const sortedMsg = [...users].sort((a, b) => b.message_count - a.message_count);
      const top = sortedMsg[0];
      add("messages", "👑", title(top, "Schreib-König", "Schreib-Königin", "Schreib-König:in"), cleanName(top.username),
        `${num(top.message_count)} Nachrichten – ${(top.message_count / data.total_messages * 100).toFixed(0)} % aller Nachrichten`, top.user_id);
      const top10 = sortedMsg.slice(0, 10).reduce((s, u) => s + u.message_count, 0);
      add("messages", "🔟", "Die Top 10 schreiben…", `${(top10 / data.total_messages * 100).toFixed(0)} %`,
        `${num(top10)} von ${num(data.total_messages)} Nachrichten auf dem Server`);

      let acc = 0; let half = 0;
      for (const u of sortedMsg) { acc += u.message_count; half++; if (acc >= data.total_messages / 2) break; }
      const writers = users.filter((u) => u.message_count > 0).length;
      add("messages", "⚖️", "Die Hälfte aller Nachrichten", `von nur ${half} Personen`,
        `von insgesamt ${num(writers)} Mitgliedern, die je etwas geschrieben haben`);

      // Allrounder: best combined rank in messages + voice
      const rankMsg = new Map(sortedMsg.map((u, i) => [u.user_id, i + 1]));
      const sortedVoice = [...users].sort((a, b) => b.voice_seconds - a.voice_seconds);
      const rankVoice = new Map(sortedVoice.map((u, i) => [u.user_id, i + 1]));
      const allround = maxBy(users, (u) => -(rankMsg.get(u.user_id) + rankVoice.get(u.user_id)));
      add("members", "⭐", title(allround, "Allrounder", "Allrounderin", "Allrounder:in"), cleanName(allround.username),
        `Platz ${rankMsg.get(allround.user_id)} bei Nachrichten und Platz ${rankVoice.get(allround.user_id)} im Voice`, allround.user_id);

      const silent = users.filter((u) => !u.message_count && !u.voice_seconds).length;
      add("members", "🤫", "Stille Beobachter", `${num(silent)} Mitglieder`,
        `ohne eine einzige Nachricht oder Voice-Minute (${(silent / users.length * 100).toFixed(0)} %)`);
    }

    // ----- Members -----
    // data.json also lists former members. Newer exports carry an exact in_server flag;
    // for older ones, a user whose last join/leave event (matched by name) is a leave counts as gone.
    const lastEvent = new Map();
    for (const e of [...(data.member_events || [])].sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1))) {
      lastEvent.set(e.username, e.event_type);
    }
    const inServer = (u) => (typeof u.in_server === "boolean" ? u.in_server : lastEvent.get(u.username) !== "leave");

    const now = Date.now();
    const joined = users.filter((u) => u.joined_at && inServer(u)).map((u) => ({ u, t: parseUtc(u.joined_at).getTime() }));
    if (joined.length) {
      joined.sort((a, b) => a.t - b.t);
      const oldest = joined[0].u;
      add("members", "🦕", "Dienstältestes Mitglied", cleanName(oldest.username),
        `dabei seit ${dayStr(local(oldest.joined_at).day)}`, oldest.user_id);
      const newest = joined[joined.length - 1].u;
      add("members", "🐣", "Neuestes Mitglied", cleanName(newest.username),
        `beigetreten am ${dayStr(local(newest.joined_at).day)}`, newest.user_id);

      const veterans = joined.filter((j) => now - j.t >= 3 * 365.25 * 86400000).length;
      add("members", "🎖️", "Veteranen", `${num(veterans)} Mitglieder`,
        `sind seit über 3 Jahren auf dem Server`);

      const avgDays = joined.reduce((s, j) => s + (now - j.t), 0) / joined.length / 86400000;
      add("members", "⏳", "Durchschnittliche Mitgliedschaft", `${num(avgDays)} Tage`,
        `so lange sind die aktuellen Mitglieder im Schnitt schon dabei`);
    }

    const events = (data.member_events || []).filter((e) => e.timestamp);
    if (events.length) {
      const joinsPerDay = new Map();
      const joinsPerYear = new Map();
      for (const e of events) {
        if (e.event_type !== "join") continue;
        const l = local(e.timestamp);
        addTo(joinsPerDay, l.day, 1);
        addTo(joinsPerYear, String(l.year), 1);
      }
      const [jd, jdCount] = topEntry(joinsPerDay);
      add("members", "🚪", "Tag mit den meisten Beitritten", `${jdCount} neue Leute`, `am ${dayStr(jd)}`);
      const [jy, jyCount] = topEntry(joinsPerYear);
      add("members", "📊", "Wachstums-Rekordjahr", jy, `${num(jyCount)} Beitritte`);
      const thisYear = String(local(new Date().toISOString()).year);
      add("members", "🆕", `Neuzugänge ${thisYear}`, `${num(joinsPerYear.get(thisYear) || 0)} Leute`,
        `sind seit Jahresbeginn neu dazugekommen`);
    }

    return facts;
  }

  // ---------- rendering ----------

  function avatarHtml(userId, users) {
    const u = userId && users.get(userId);
    if (!u) return "";
    if (u.avatar_url) return `<img class="fact-avatar" src="${u.avatar_url}" alt="" loading="lazy">`;
    return "";
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function render(facts, data) {
    const users = new Map((data.users || []).map((u) => [u.user_id, u]));
    const list = facts.slice(0, MAX_FACTS);
    let html = `<p class="facts-intro">${list.length} Fakten &amp; Rekorde aus der Server-Geschichte · Uhrzeiten in deutscher Zeit</p>`;
    for (const cat of CATEGORIES) {
      const items = list.filter((f) => f.category === cat.id);
      if (!items.length) continue;
      html += `<h3 class="facts-heading">${cat.label}</h3><div class="facts-grid">`;
      for (const f of items) {
        html += `
          <article class="fact-card">
            <div class="fact-top"><span class="fact-icon">${f.icon}</span><span class="fact-title">${esc(f.title)}</span></div>
            <div class="fact-value">${esc(f.value)}</div>
            <div class="fact-detail">${avatarHtml(f.user_id, users)}<span>${esc(f.detail)}</span></div>
          </article>`;
      }
      html += "</div>";
    }
    wrapEl.innerHTML = html;
  }

  function fetchJson(url, optional) {
    return fetch(url, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(url))))
      .catch((err) => (optional ? null : Promise.reject(err)));
  }

  window.showFacts = function () {
    if (loadPromise) return loadPromise;
    wrapEl.innerHTML = '<p class="facts-intro">Fakten werden berechnet…</p>';
    loadPromise = Promise.all([
      fetchJson("data.json"),
      fetchJson("daily.json", true),
      fetchJson("voicelog.json", true),
      fetchJson("facts.json", true),
    ]).then(([data, daily, vlog, extra]) => {
      const facts = computeFacts(data, daily, vlog);
      // Message facts from the bot export go in the messages section, ahead of the rest.
      const fromBot = (extra && extra.facts) || [];
      const firstMsg = facts.findIndex((f) => f.category === "messages");
      facts.splice(firstMsg < 0 ? facts.length : firstMsg + 1, 0, ...fromBot);
      render(facts, data);
    }).catch((err) => {
      console.error(err);
      loadPromise = null;
      wrapEl.innerHTML = '<p class="facts-intro">Fakten konnten nicht geladen werden.</p>';
    });
    return loadPromise;
  };
})();
