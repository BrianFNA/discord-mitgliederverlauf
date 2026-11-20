/* "Fakten" tab: fun records and statistics.
 *
 * Most facts are computed here in the browser from the existing exports
 * (data.json, daily.json, voicelog.json), so they stay current automatically.
 * Facts that need per-message data come pre-computed from facts.json
 * (built by activity-bot/export_stats.py -> build_facts()); if that file
 * does not exist yet, those facts are simply left out.
 *
 * Every fact carries a "more" object with drill-down details that is shown
 * in a modal when the card is clicked:
 *   more = { note?: string, head: [col, ...], rows: [{ u?: user_id, c: [cell, ...] }, ...] }
 */
(function () {
  const MAX_FACTS = 50;
  const TOP = 10;
  const TZ = "Europe/Berlin";
  const WEEKDAYS = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"];
  const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni",
    "Juli", "August", "September", "Oktober", "November", "Dezember"];
  const CATEGORIES = [
    { id: "voice", label: "🎙️ Voice" },
    { id: "messages", label: "💬 Nachrichten" },
    { id: "members", label: "👥 Mitglieder" },
  ];
  // Known genders for titles like "König" / "Königin"; everyone else gets the neutral form.
  const GENDER = { brian_fna: "m", ellen2511: "f" };

  const wrapEl = document.getElementById("facts-wrap");
  let loadPromise = null;
  let currentFacts = [];
  let userMap = new Map();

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

  // Calendar parts of a timestamp (ISO string or epoch ms) in Berlin time.
  function local(t) {
    const d = typeof t === "number" ? new Date(t) : parseUtc(t);
    const p = {};
    for (const part of partsFmt.formatToParts(d)) p[part.type] = part.value;
    return {
      day: `${p.year}-${p.month}-${p.day}`,
      year: +p.year, month: +p.month, hour: +p.hour, minute: +p.minute,
      weekday: WD_INDEX[p.weekday],
      time: `${p.hour}:${p.minute}`,
    };
  }

  const dayStr = (day) => { const [y, m, d] = day.split("-"); return `${d}.${m}.${y}`; };
  const monthStr = (ym) => `${MONTHS[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`;
  const dayToNum = (day) => Math.round(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) / 86400000);
  function numToDayStr(n) {
    const d = new Date(n * 86400000);
    return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
  }
  const num = (n) => Math.round(n).toLocaleString("de-DE");
  const pct = (a, b) => `${(b ? (a / b) * 100 : 0).toLocaleString("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %`;
  const dur = (s) => (window.formatDuration ? window.formatDuration(s) : `${Math.round(s / 3600)}h`);
  const hours = (s) => `${num(s / 3600)} Stunden`;
  const hrs = (s) => `${(s / 3600).toLocaleString("de-DE", { maximumFractionDigits: 1 })} h`;
  const cleanName = (name) => (name || "Unbekannt").replace(/#0$/, "");
  const hourLabel = (h) => `${String(h).padStart(2, "0")}–${String((h + 1) % 24).padStart(2, "0")} Uhr`;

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

  // Map -> entries sorted by value desc
  const sortedEntries = (map) => [...map].sort((a, b) => b[1] - a[1]);
  const addTo = (map, key, val) => map.set(key, (map.get(key) || 0) + val);

  // All runs of consecutive days -> [{len, start, end}] (day numbers)
  function streaks(daySet) {
    const nums = [...daySet].map(dayToNum).sort((a, b) => a - b);
    const runs = [];
    let runStart = null;
    for (let i = 0; i < nums.length; i++) {
      if (i === 0 || nums[i] - nums[i - 1] !== 1) {
        if (i > 0) runs.push({ len: nums[i - 1] - runStart + 1, start: runStart, end: nums[i - 1] });
        runStart = nums[i];
      }
    }
    if (nums.length) runs.push({ len: nums[nums.length - 1] - runStart + 1, start: runStart, end: nums[nums.length - 1] });
    return runs.sort((a, b) => b.len - a.len);
  }

  const rankRows = (list, fn) => list.slice(0, TOP).map((it, i) => {
    const r = fn(it, i);
    return { u: r.u, c: [`#${i + 1}`, ...r.c] };
  });

  // ---------- fact computation ----------

  function computeFacts(data, daily, vlog) {
    const facts = [];
    const users = data.users || [];
    const byId = new Map(users.map((u) => [u.user_id, u]));
    const vUsers = (vlog && vlog.users) || {};
    const nameOf = (id) => cleanName((byId.get(id) || vUsers[id] || {}).username);
    const add = (category, icon, factTitle, value, detail, userId, more) =>
      facts.push({ category, icon, title: factTitle, value, detail: detail || "", user_id: userId || null, more: more || null });
    const totalMsg = data.total_messages || 0;
    const totalVoice = data.total_voice_seconds || 0;
    const thisYear = String(local(Date.now()).year);
    const now = Date.now();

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
      const channelPeaks = new Map(); // channel -> {best, at, who}
      for (const [name, list] of byChannel) {
        const ev = [];
        for (const s of list) { ev.push([s.start, 1, s.user_id]); ev.push([s.end, -1, s.user_id]); }
        ev.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
        const present = new Map();
        let peak = { best: 0 };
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
          if (present.size > peak.best) peak = { best: present.size, at: t, who: [...present.keys()] };
          prev = t;
        }
        channelPeaks.set(name, peak);
      }

      // Longest stretch with company per person (gaps up to 2 minutes are bridged)
      const GAP = 2 * 60 * 1000;
      const bestRuns = [];
      const userMonth = new Map();
      for (const [uid, ivs] of company) {
        ivs.sort((a, b) => a[0] - b[0]);
        let run = null;
        let best = null;
        for (const [a, b, ch] of ivs) {
          if (run && a <= run.end + GAP) run.end = Math.max(run.end, b);
          else {
            if (run && (!best || run.end - run.start > best.end - best.start)) best = run;
            run = { start: a, end: b, channel: ch };
          }
          addTo(userMonth, `${uid}|${local(a).day.slice(0, 7)}`, (b - a) / 1000);
        }
        if (run && (!best || run.end - run.start > best.end - best.start)) best = run;
        if (best) bestRuns.push({ ...best, uid, secs: (best.end - best.start) / 1000 });
      }
      bestRuns.sort((a, b) => b.secs - a.secs);

      if (bestRuns.length) {
        const r = bestRuns[0];
        const l = local(r.start);
        add("voice", "🏆", "Längste Voice-Session", dur(r.secs),
          `${nameOf(r.uid)} in „${r.channel}“ ab ${dayStr(l.day)}, ${l.time} Uhr`, r.uid, {
            note: "Gezählt wird nur die Zeit, in der mindestens eine weitere Person im Channel war – so verfälschen hängengebliebene Verbindungen nichts. Pro Person die jeweils längste Session.",
            head: ["#", "Person", "Dauer", "Channel", "Beginn"],
            rows: rankRows(bestRuns, (x) => {
              const lx = local(x.start);
              return { u: x.uid, c: [nameOf(x.uid), dur(x.secs), x.channel, `${dayStr(lx.day)}, ${lx.time}`] };
            }),
          });
      }

      const voiceRank = [...users].filter((u) => u.voice_seconds > 0).sort((a, b) => b.voice_seconds - a.voice_seconds);
      if (voiceRank.length && totalVoice) {
        const top = voiceRank[0];
        add("voice", "🎤", title(top, "Voice-König", "Voice-Königin", "Voice-König:in"), cleanName(top.username),
          `${hours(top.voice_seconds)} insgesamt – ${pct(top.voice_seconds, totalVoice)} aller Voice-Zeit`, top.user_id, {
            head: ["#", "Person", "Voice-Zeit", "Anteil"],
            rows: rankRows(voiceRank, (u) => ({ u: u.user_id, c: [cleanName(u.username), hours(u.voice_seconds), pct(u.voice_seconds, totalVoice)] })),
          });
      }

      // Pairs: time spent together in the same channel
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

      const partners = new Map();
      for (const [key, secs] of pairTime) {
        if (secs < 600) continue;
        const [a, b] = key.split("|");
        addTo(partners, a, 1);
        addTo(partners, b, 1);
      }
      const partnerRank = sortedEntries(partners);
      if (partnerRank.length) {
        const [pu, pc] = partnerRank[0];
        add("voice", "🤝", "Meiste Gesprächspartner", nameOf(pu),
          `hat mit ${pc} verschiedenen Leuten im Voice gesessen`, pu, {
            note: "Als Gesprächspartner zählt, wer insgesamt mindestens 10 Minuten gemeinsam im selben Channel war.",
            head: ["#", "Person", "Gesprächspartner"],
            rows: rankRows(partnerRank, ([u, c]) => ({ u, c: [nameOf(u), `${c} Leute`] })),
          });
      }

      const monthRank = sortedEntries(userMonth);
      if (monthRank.length) {
        const [key, secs] = monthRank[0];
        const [mu, mm] = key.split("|");
        add("voice", "🗣️", "Gesprächigster Monat einer Person", hours(secs),
          `${nameOf(mu)} im ${monthStr(mm)}`, mu, {
            note: "Nur Zeit mit mindestens einer weiteren Person im Channel.",
            head: ["#", "Person", "Monat", "Voice-Zeit"],
            rows: rankRows(monthRank, ([k, s]) => {
              const [u, m] = k.split("|");
              return { u, c: [nameOf(u), monthStr(m), hours(s)] };
            }),
          });
      }

      const userSessions = new Map();
      const userDays = new Map();
      const channelTime = new Map();
      const channelSessions = new Map();
      const hourCount = new Array(24).fill(0);
      const weekdayTime = new Array(7).fill(0);
      const yearVoice = new Map();
      const voicePerYear = new Map();
      const buckets = [[600, "unter 10 Minuten"], [1800, "10–30 Minuten"], [3600, "30–60 Minuten"],
        [7200, "1–2 Stunden"], [14400, "2–4 Stunden"], [Infinity, "über 4 Stunden"]];
      const bucketCount = new Array(buckets.length).fill(0);
      for (const s of enriched) {
        addTo(channelTime, s.channel_name, s.duration_seconds);
        addTo(channelSessions, s.channel_name, 1);
        weekdayTime[s.loc.weekday] += s.duration_seconds;
        addTo(voicePerYear, String(s.loc.year), s.duration_seconds);
        if (String(s.loc.year) === thisYear) addTo(yearVoice, s.user_id, s.duration_seconds);
        if (s.duration_seconds < 60) continue;
        bucketCount[buckets.findIndex(([lim]) => s.duration_seconds < lim)]++;
        addTo(userSessions, s.user_id, 1);
        hourCount[s.loc.hour]++;
        if (!userDays.has(s.user_id)) userDays.set(s.user_id, new Set());
        userDays.get(s.user_id).add(s.loc.day);
      }
      const realCount = bucketCount.reduce((a, b) => a + b, 0);

      const sessRank = sortedEntries(userSessions);
      add("voice", "🔁", "Meiste Voice-Sessions", `${num(sessRank[0][1])} Sessions`, `${nameOf(sessRank[0][0])} (ab 1 Minute)`, sessRank[0][0], {
        head: ["#", "Person", "Sessions", "Anteil"],
        rows: rankRows(sessRank, ([u, c]) => ({ u, c: [nameOf(u), num(c), pct(c, realCount)] })),
      });

      const dayRank = [...userDays].map(([u, set]) => [u, set.size]).sort((a, b) => b[1] - a[1]);
      add("voice", "🏠", "Stammgast", nameOf(dayRank[0][0]), `an ${num(dayRank[0][1])} verschiedenen Tagen im Voice`, dayRank[0][0], {
        head: ["#", "Person", "Tage im Voice"],
        rows: rankRows(dayRank, ([u, c]) => ({ u, c: [nameOf(u), num(c)] })),
      });

      const starRank = sortedEntries(yearVoice);
      if (starRank.length) {
        const yearTotal = starRank.reduce((s, [, v]) => s + v, 0);
        add("voice", "🌟", `Voice-Star ${thisYear}`, nameOf(starRank[0][0]),
          `${hours(starRank[0][1])} im Voice seit Jahresbeginn`, starRank[0][0], {
            head: ["#", "Person", `Voice-Zeit ${thisYear}`, "Anteil"],
            rows: rankRows(starRank, ([u, s]) => ({ u, c: [nameOf(u), hours(s), pct(s, yearTotal)] })),
          });
      }

      const chanRank = sortedEntries(channelTime);
      add("voice", "🛋️", "Beliebtester Voice-Channel", chanRank[0][0],
        `${hours(chanRank[0][1])} – ${pct(chanRank[0][1], totalVoice)} der gesamten Voice-Zeit`, null, {
          head: ["#", "Channel", "Voice-Zeit", "Anteil", "Sessions"],
          rows: rankRows(chanRank, ([ch, s]) => ({ c: [ch, hours(s), pct(s, totalVoice), num(channelSessions.get(ch))] })),
        });

      const peakRank = [...channelPeaks].sort((a, b) => b[1].best - a[1].best);
      if (peakRank.length && peakRank[0][1].at) {
        const [pname, p] = peakRank[0];
        const l = local(p.at);
        add("voice", "🎉", "Größte Runde", `${p.best} Leute gleichzeitig`,
          `in „${pname}“ am ${dayStr(l.day)} um ${l.time} Uhr`, null, {
            note: `Diese ${p.best} Leute waren am ${dayStr(l.day)} um ${l.time} Uhr gleichzeitig in „${pname}“.`,
            head: ["Person"],
            rows: p.who.map((u) => ({ u, c: [nameOf(u)] })),
          });
      }

      const pairRank = sortedEntries(pairTime);
      if (pairRank.length) {
        const [a, b] = pairRank[0][0].split("|");
        add("voice", "👯", "Bestes Voice-Duo", `${nameOf(a)} & ${nameOf(b)}`,
          `${hours(pairRank[0][1])} gemeinsam im selben Channel`, a, {
            head: ["#", "Duo", "Gemeinsame Zeit"],
            rows: rankRows(pairRank, ([k, s]) => {
              const [x, y] = k.split("|");
              return { u: x, c: [`${nameOf(x)} & ${nameOf(y)}`, hours(s)] };
            }),
          });
      }

      const streakRank = [...userDays].map(([u, set]) => ({ u, ...streaks(set)[0] })).sort((a, b) => b.len - a.len);
      const st = streakRank[0];
      add("voice", "📆", "Längste Voice-Serie", `${st.len} Tage am Stück`,
        `${nameOf(st.u)} vom ${numToDayStr(st.start)} bis ${numToDayStr(st.end)}`, st.u, {
          note: "Pro Person die längste Serie aufeinanderfolgender Tage mit mindestens einer Voice-Session ab 1 Minute.",
          head: ["#", "Person", "Tage", "Zeitraum"],
          rows: rankRows(streakRank, (x) => ({ u: x.u, c: [nameOf(x.u), num(x.len), `${numToDayStr(x.start)} – ${numToDayStr(x.end)}`] })),
        });

      const realSum = enriched.filter((s) => s.duration_seconds >= 60).reduce((sum, s) => sum + s.duration_seconds, 0);
      add("voice", "⏱️", "Durchschnittliche Voice-Session", dur(realSum / Math.max(1, realCount)),
        `über ${num(realCount)} Sessions ab 1 Minute`, null, {
          note: "So verteilen sich die Sessions nach ihrer Länge.",
          head: ["Länge", "Sessions", "Anteil"],
          rows: buckets.map(([, label], i) => ({ c: [label, num(bucketCount[i]), pct(bucketCount[i], realCount)] })),
        });

      const chrono = [...enriched].sort((a, b) => a.start - b.start);
      const first = chrono[0];
      add("voice", "🥇", "Die allererste Voice-Session", nameOf(first.user_id),
        `in „${first.channel_name}“ am ${dayStr(first.loc.day)} um ${first.loc.time} Uhr`, first.user_id, {
          head: ["#", "Person", "Channel", "Beginn", "Dauer"],
          rows: rankRows(chrono, (s) => ({ u: s.user_id, c: [nameOf(s.user_id), s.channel_name, `${dayStr(s.loc.day)}, ${s.loc.time}`, dur(s.duration_seconds)] })),
        });

      const primeHour = hourCount.indexOf(Math.max(...hourCount));
      add("voice", "🕗", "Voice-Primetime", hourLabel(primeHour), "in dieser Stunde starten die meisten Voice-Sessions", null, {
        head: ["Uhrzeit", "Gestartete Sessions", "Anteil"],
        rows: hourCount.map((c, h) => ({ c: [hourLabel(h), num(c), pct(c, realCount)] })),
      });

      const wdTotal = weekdayTime.reduce((a, b) => a + b, 0);
      const wd = weekdayTime.indexOf(Math.max(...weekdayTime));
      add("voice", "📅", "Liebster Voice-Wochentag", WEEKDAYS[wd], `${pct(weekdayTime[wd], wdTotal)} der gesamten Voice-Zeit`, null, {
        head: ["Wochentag", "Voice-Zeit", "Anteil"],
        rows: WEEKDAYS.map((name, i) => ({ c: [name, hours(weekdayTime[i]), pct(weekdayTime[i], wdTotal)] })),
      });

      if (totalVoice) {
        const years = totalVoice / (365.25 * 86400);
        add("voice", "🌍", "Voice-Zeit in Perspektive", `${years.toLocaleString("de-DE", { maximumFractionDigits: 1 })} Jahre`,
          `alle Voice-Zeiten aneinandergereiht – ${num(totalVoice / 3600)} Stunden`, null, {
            note: "Voice-Zeit pro Jahr.",
            head: ["Jahr", "Voice-Zeit", "Anteil"],
            rows: [...voicePerYear].sort().map(([y, s]) => ({ c: [y, hours(s), pct(s, totalVoice)] })),
          });
      }
    }

    // ----- Daily totals (server-wide, UTC days) -----
    const days = (daily && daily.days) || [];
    if (days.length) {
      const voiceDays = [...days].sort((a, b) => b[2] - a[2]);
      add("voice", "🔊", "Voice-Rekordtag des Servers", dur(voiceDays[0][2]),
        `am ${dayStr(voiceDays[0][0])} – die Voice-Zeit aller Personen zusammengezählt`, null, {
          head: ["#", "Tag", "Voice-Zeit (alle zusammen)"],
          rows: rankRows(voiceDays, (d) => ({ c: [dayStr(d[0]), hours(d[2])] })),
        });

      const vMonths = new Map();
      for (const [d, , v] of days) addTo(vMonths, d.slice(0, 7), v);
      const vMonthRank = sortedEntries(vMonths);
      add("voice", "🗓️", "Voice-Rekordmonat", monthStr(vMonthRank[0][0]), hours(vMonthRank[0][1]), null, {
        head: ["#", "Monat", "Voice-Zeit"],
        rows: rankRows(vMonthRank, ([m, s]) => ({ c: [monthStr(m), hours(s)] })),
      });

      const msgMonths = new Map();
      const msgYears = new Map();
      const msgWeekday = new Array(7).fill(0);
      const weeks = new Map();
      for (const [d, m] of days) {
        addTo(msgMonths, d.slice(0, 7), m);
        addTo(msgYears, d.slice(0, 4), m);
        msgWeekday[(new Date(d + "T12:00:00Z").getUTCDay() + 6) % 7] += m;
        const n = dayToNum(d);
        addTo(weeks, n - ((new Date(n * 86400000).getUTCDay() + 6) % 7), m);
      }
      const msgSum = days.reduce((s, d) => s + d[1], 0);
      const activeDays = days.filter((d) => d[1] > 0);

      if (totalMsg && activeDays.length) {
        const firstMsgDay = activeDays[0][0];
        const span = Math.floor(now / 86400000) - dayToNum(firstMsgDay) + 1;
        const writers = users.filter((u) => u.message_count > 0).length;
        add("messages", "💬", "Alle Nachrichten zusammen", `${num(totalMsg)} Nachrichten`,
          `seit dem ${dayStr(firstMsgDay)} – im Schnitt ${num(totalMsg / span)} pro Tag`, null, {
            head: ["Kennzahl", "Wert"],
            rows: [
              { c: ["Nachrichten gesamt", num(totalMsg)] },
              { c: ["Erste Nachricht", dayStr(firstMsgDay)] },
              { c: ["Tage seit der ersten Nachricht", num(span)] },
              { c: ["Tage, an denen geschrieben wurde", `${num(activeDays.length)} (${pct(activeDays.length, span)})`] },
              { c: ["Ø pro Tag", num(totalMsg / span)] },
              { c: ["Ø pro Tag mit Nachrichten", num(msgSum / activeDays.length)] },
              { c: ["Mitglieder, die je geschrieben haben", num(writers)] },
              { c: ["Ø pro schreibendem Mitglied", num(totalMsg / Math.max(1, writers))] },
            ],
          });
      }

      const msgDayRank = [...days].sort((a, b) => b[1] - a[1]);
      add("messages", "📈", "Meiste Nachrichten an einem Tag", `${num(msgDayRank[0][1])} Nachrichten`,
        `am ${dayStr(msgDayRank[0][0])} – der ganze Server zusammen`, null, {
          head: ["#", "Tag", "Nachrichten", "Wochentag"],
          rows: rankRows(msgDayRank, (d) => ({ c: [dayStr(d[0]), num(d[1]), WEEKDAYS[(new Date(d[0] + "T12:00:00Z").getUTCDay() + 6) % 7]] })),
        });

      const weekRank = sortedEntries(weeks);
      add("messages", "🚀", "Aktivste Woche", `${num(weekRank[0][1])} Nachrichten`,
        `vom ${numToDayStr(weekRank[0][0])} bis ${numToDayStr(weekRank[0][0] + 6)}`, null, {
          head: ["#", "Woche (Mo–So)", "Nachrichten"],
          rows: rankRows(weekRank, ([w, c]) => ({ c: [`${numToDayStr(w)} – ${numToDayStr(w + 6)}`, num(c)] })),
        });

      const monthRank = sortedEntries(msgMonths);
      add("messages", "🗓️", "Aktivster Monat", monthStr(monthRank[0][0]), `${num(monthRank[0][1])} Nachrichten`, null, {
        head: ["#", "Monat", "Nachrichten"],
        rows: rankRows(monthRank, ([m, c]) => ({ c: [monthStr(m), num(c)] })),
      });

      const yearRank = sortedEntries(msgYears);
      add("messages", "🏅", "Rekordjahr", yearRank[0][0], `${num(yearRank[0][1])} Nachrichten in einem Jahr`, null, {
        head: ["Jahr", "Nachrichten", "Anteil"],
        rows: [...msgYears].sort().map(([y, c]) => ({ c: [y, num(c), pct(c, msgSum)] })),
      });

      const wdSum = msgWeekday.reduce((a, b) => a + b, 0);
      const mwd = msgWeekday.indexOf(Math.max(...msgWeekday));
      add("messages", "📅", "Schreibfreudigster Wochentag", WEEKDAYS[mwd], `${pct(msgWeekday[mwd], wdSum)} aller Nachrichten`, null, {
        head: ["Wochentag", "Nachrichten", "Anteil"],
        rows: WEEKDAYS.map((name, i) => ({ c: [name, num(msgWeekday[i]), pct(msgWeekday[i], wdSum)] })),
      });

      const msgDayNums = activeDays.map((d) => dayToNum(d[0]));
      const gaps = [];
      for (let i = 1; i < msgDayNums.length; i++) {
        const g = msgDayNums[i] - msgDayNums[i - 1] - 1;
        if (g > 0) gaps.push({ len: g, from: msgDayNums[i - 1] + 1, to: msgDayNums[i] - 1 });
      }
      gaps.sort((a, b) => b.len - a.len);
      if (gaps.length) {
        add("messages", "🤐", "Längste Funkstille", `${gaps[0].len} Tage ohne Nachricht`,
          `vom ${numToDayStr(gaps[0].from)} bis ${numToDayStr(gaps[0].to)}`, null, {
            head: ["#", "Tage ohne Nachricht", "Zeitraum"],
            rows: rankRows(gaps, (g) => ({ c: [num(g.len), `${numToDayStr(g.from)} – ${numToDayStr(g.to)}`] })),
          });
      }

      const msgStreaks = streaks(new Set(activeDays.map((d) => d[0])));
      add("messages", "🔗", "Längste Serie mit Nachrichten", `${msgStreaks[0].len} Tage am Stück`,
        `vom ${numToDayStr(msgStreaks[0].start)} bis ${numToDayStr(msgStreaks[0].end)} wurde jeden Tag geschrieben`, null, {
          head: ["#", "Tage", "Zeitraum"],
          rows: rankRows(msgStreaks, (s) => ({ c: [num(s.len), `${numToDayStr(s.start)} – ${numToDayStr(s.end)}`] })),
        });
    }

    // ----- Per-user totals -----
    if (users.length && totalMsg) {
      const sortedMsg = [...users].sort((a, b) => b.message_count - a.message_count);
      const msgRow = (u, cum) => ({ u: u.user_id, c: [cleanName(u.username), num(u.message_count), pct(u.message_count, totalMsg), ...(cum !== undefined ? [pct(cum, totalMsg)] : [])] });

      const top = sortedMsg[0];
      add("messages", "👑", title(top, "Schreib-König", "Schreib-Königin", "Schreib-König:in"), cleanName(top.username),
        `${num(top.message_count)} Nachrichten – ${pct(top.message_count, totalMsg)} aller Nachrichten`, top.user_id, {
          head: ["#", "Person", "Nachrichten", "Anteil"],
          rows: rankRows(sortedMsg, (u) => msgRow(u)),
        });

      let cum = 0;
      const cumRows = sortedMsg.map((u) => { cum += u.message_count; return { u, cum }; });
      const top10 = cumRows[Math.min(9, cumRows.length - 1)].cum;
      add("messages", "🔟", "Die Top 10 schreiben…", pct(top10, totalMsg),
        `${num(top10)} von ${num(totalMsg)} Nachrichten auf dem Server`, null, {
          head: ["#", "Person", "Nachrichten", "Anteil", "Zusammen"],
          rows: rankRows(cumRows, (x) => msgRow(x.u, x.cum)),
        });

      const halfIdx = cumRows.findIndex((x) => x.cum >= totalMsg / 2);
      const half = cumRows.slice(0, halfIdx + 1);
      const writers = users.filter((u) => u.message_count > 0).length;
      add("messages", "⚖️", "Die Hälfte aller Nachrichten", `von nur ${half.length} Personen`,
        `von insgesamt ${num(writers)} Mitgliedern, die je etwas geschrieben haben`, null, {
          note: `Diese ${half.length} Personen haben zusammen ${num(half[half.length - 1].cum)} von ${num(totalMsg)} Nachrichten geschrieben (${pct(half[half.length - 1].cum, totalMsg)}).`,
          head: ["#", "Person", "Nachrichten", "Anteil", "Zusammen"],
          rows: half.map((x, i) => ({ u: x.u.user_id, c: [`#${i + 1}`, ...msgRow(x.u, x.cum).c] })),
        });
    }

    // ----- Members -----
    if (days.length) {
      const firstDay = days[0][0];
      const age = Math.floor(now / 86400000) - dayToNum(firstDay);
      const firstMsg = days.find((d) => d[1] > 0);
      const firstVoice = days.find((d) => d[2] > 0);
      add("members", "🎂", "Server-Alter", `${num(age)} Tage`, `erste Aktivität am ${dayStr(firstDay)}`, null, {
        head: ["Meilenstein", "Datum"],
        rows: [
          { c: ["Erste Aktivität", dayStr(firstDay)] },
          ...(firstMsg ? [{ c: ["Erste Nachricht", dayStr(firstMsg[0])] }] : []),
          ...(firstVoice ? [{ c: ["Erste Voice-Session", dayStr(firstVoice[0])] }] : []),
          { c: ["Alter in Jahren", (age / 365.25).toLocaleString("de-DE", { maximumFractionDigits: 1 })] },
        ],
      });
    }

    if (users.length) {
      const rankOf = (key) => new Map([...users].sort((a, b) => b[key] - a[key]).map((u, i) => [u.user_id, i + 1]));
      const rankMsg = rankOf("message_count");
      const rankVoice = rankOf("voice_seconds");
      const allRank = [...users].sort((a, b) =>
        (rankMsg.get(a.user_id) + rankVoice.get(a.user_id)) - (rankMsg.get(b.user_id) + rankVoice.get(b.user_id)));
      const ar = allRank[0];
      add("members", "⭐", title(ar, "Allrounder", "Allrounderin", "Allrounder:in"), cleanName(ar.username),
        `Platz ${rankMsg.get(ar.user_id)} bei Nachrichten und Platz ${rankVoice.get(ar.user_id)} im Voice`, ar.user_id, {
          note: "Rangplatz bei Nachrichten und im Voice addiert – je kleiner die Summe, desto besser.",
          head: ["#", "Person", "Platz Nachrichten", "Platz Voice", "Summe"],
          rows: rankRows(allRank, (u) => ({ u: u.user_id, c: [cleanName(u.username), rankMsg.get(u.user_id), rankVoice.get(u.user_id), rankMsg.get(u.user_id) + rankVoice.get(u.user_id)] })),
        });

      const silent = users.filter((u) => !u.message_count && !u.voice_seconds)
        .sort((a, b) => (a.joined_at || "").localeCompare(b.joined_at || ""));
      add("members", "🤫", "Stille Beobachter", `${num(silent.length)} Mitglieder`,
        `ohne eine einzige Nachricht oder Voice-Minute (${pct(silent.length, users.length)})`, null, {
          head: ["Person", "Beigetreten"],
          rows: silent.map((u) => ({ u: u.user_id, c: [cleanName(u.username), u.joined_at ? dayStr(local(u.joined_at).day) : "–"] })),
        });
    }

    // data.json also lists former members. Newer exports carry an exact in_server flag;
    // for older ones, a user whose last join/leave event (matched by name) is a leave counts as gone.
    const lastEvent = new Map();
    for (const e of [...(data.member_events || [])].sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1))) {
      lastEvent.set(e.username, e.event_type);
    }
    const inServer = (u) => (typeof u.in_server === "boolean" ? u.in_server : lastEvent.get(u.username) !== "leave");
    const joined = users.filter((u) => u.joined_at && inServer(u))
      .map((u) => ({ u, t: parseUtc(u.joined_at).getTime() }))
      .sort((a, b) => a.t - b.t);
    if (joined.length) {
      const joinRow = (j) => ({ u: j.u.user_id, c: [cleanName(j.u.username), dayStr(local(j.t).day)] });
      add("members", "🦕", "Dienstältestes Mitglied", cleanName(joined[0].u.username),
        `dabei seit ${dayStr(local(joined[0].t).day)}`, joined[0].u.user_id, {
          head: ["#", "Person", "Dabei seit"],
          rows: rankRows(joined, joinRow),
        });
      const newestFirst = [...joined].reverse();
      add("members", "🐣", "Neuestes Mitglied", cleanName(newestFirst[0].u.username),
        `beigetreten am ${dayStr(local(newestFirst[0].t).day)}`, newestFirst[0].u.user_id, {
          head: ["#", "Person", "Beigetreten"],
          rows: rankRows(newestFirst, joinRow),
        });

      // Best newcomer: first joined this year (returning members with older voice
      // history are excluded), ranked by messages + voice time since joining.
      const voiceBefore = new Set();
      const voiceSince = new Map();
      const joinTime = new Map(joined.map((j) => [j.u.user_id, j.t]));
      for (const s of sessions) {
        const jt = joinTime.get(s.user_id);
        if (jt === undefined) continue;
        if (parseUtc(s.joined_at).getTime() < jt) voiceBefore.add(s.user_id);
        else addTo(voiceSince, s.user_id, s.duration_seconds);
      }
      const newcomers = joined.filter((j) => String(local(j.t).year) === thisYear && !voiceBefore.has(j.u.user_id))
        .map((j) => {
          const v = voiceSince.get(j.u.user_id) || 0;
          return { ...j, v, score: j.u.message_count + v / 3600 * 10 };
        })
        .filter((j) => j.score > 0)
        .sort((a, b) => b.score - a.score);
      if (newcomers.length) {
        const n = newcomers[0];
        add("members", "🌱", `Bester Neuzugang ${thisYear}`, cleanName(n.u.username),
          `${num(n.u.message_count)} Nachrichten und ${hrs(n.v)} Voice seit dem Beitritt am ${dayStr(local(n.t).day)}`, n.u.user_id, {
            note: `Alle, die ${thisYear} zum ersten Mal beigetreten sind, sortiert nach Aktivität (Nachrichten + 10 Punkte pro Voice-Stunde). Rückkehrer zählen nicht.`,
            head: ["#", "Person", "Beigetreten", "Nachrichten", "Voice"],
            rows: rankRows(newcomers, (j) => ({ u: j.u.user_id, c: [cleanName(j.u.username), dayStr(local(j.t).day), num(j.u.message_count), hrs(j.v)] })),
          });
      }
    }

    // Recently active in voice (last 30 days)
    if (sessions.length) {
      const since = now - 30 * 86400000;
      const recent = new Map();
      for (const s of sessions) {
        const t = parseUtc(s.joined_at).getTime();
        if (t >= since && s.duration_seconds >= 60) addTo(recent, s.user_id, s.duration_seconds);
      }
      const recentRank = sortedEntries(recent);
      add("members", "🔥", "Zuletzt im Voice aktiv", `${recentRank.length} Leute`,
        "waren in den letzten 30 Tagen im Voice", recentRank.length ? recentRank[0][0] : null, {
          head: ["#", "Person", "Voice-Zeit (30 Tage)"],
          rows: recentRank.map(([u, s], i) => ({ u, c: [`#${i + 1}`, nameOf(u), hrs(s)] })),
        });
    }

    const events = (data.member_events || []).filter((e) => e.timestamp);
    if (events.length) {
      const joinsPerDay = new Map();
      const perYear = new Map();
      const joinedThisYear = [];
      for (const e of events) {
        const l = local(e.timestamp);
        const y = String(l.year);
        if (!perYear.has(y)) perYear.set(y, [0, 0]);
        if (e.event_type === "join") {
          addTo(joinsPerDay, l.day, 1);
          perYear.get(y)[0]++;
          if (y === thisYear) joinedThisYear.push({ name: e.username, l });
        } else if (e.event_type === "leave") {
          perYear.get(y)[1]++;
        }
      }
      const jdRank = sortedEntries(joinsPerDay);
      add("members", "🚪", "Tag mit den meisten Beitritten", `${jdRank[0][1]} neue Leute`, `am ${dayStr(jdRank[0][0])}`, null, {
        head: ["#", "Tag", "Beitritte"],
        rows: rankRows(jdRank, ([d, c]) => ({ c: [dayStr(d), num(c)] })),
      });
      const yRank = [...perYear].sort((a, b) => b[1][0] - a[1][0]);
      add("members", "📊", "Wachstums-Rekordjahr", yRank[0][0], `${num(yRank[0][1][0])} Beitritte`, null, {
        head: ["Jahr", "Beitritte", "Austritte"],
        rows: [...perYear].sort().map(([y, [j, l]]) => ({ c: [y, num(j), num(l)] })),
      });
      const byName = new Map(users.map((u) => [u.username, u]));
      add("members", "🆕", `Neuzugänge ${thisYear}`, `${num(joinedThisYear.length)} Leute`,
        "sind seit Jahresbeginn neu dazugekommen", null, {
          head: ["Person", "Beigetreten"],
          rows: [...joinedThisYear].reverse().map((j) => ({ u: (byName.get(j.name) || {}).user_id, c: [cleanName(j.name), `${dayStr(j.l.day)}, ${j.l.time}`] })),
        });
    }

    return facts;
  }

  // ---------- rendering ----------

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function avatarHtml(userId, cls) {
    const u = userId && userMap.get(userId);
    if (!u || !u.avatar_url) return "";
    return `<img class="${cls}" src="${esc(u.avatar_url)}" alt="" loading="lazy" onerror="this.remove()">`;
  }

  function render(facts) {
    currentFacts = facts.slice(0, MAX_FACTS);
    let html = `<p class="facts-intro">${currentFacts.length} Fakten &amp; Rekorde aus der Server-Geschichte · Karte anklicken für Details · Uhrzeiten in deutscher Zeit</p>`;
    for (const cat of CATEGORIES) {
      const items = currentFacts.map((f, i) => [f, i]).filter(([f]) => f.category === cat.id);
      if (!items.length) continue;
      html += `<h3 class="facts-heading">${cat.label}</h3><div class="facts-grid">`;
      for (const [f, i] of items) {
        html += `
          <article class="fact-card${f.more ? " clickable" : ""}" data-idx="${i}" ${f.more ? 'tabindex="0" role="button"' : ""}>
            <div class="fact-top"><span class="fact-icon">${f.icon}</span><span class="fact-title">${esc(f.title)}</span></div>
            <div class="fact-value">${esc(f.value)}</div>
            <div class="fact-detail">${avatarHtml(f.user_id, "fact-avatar")}<span>${esc(f.detail)}</span></div>
          </article>`;
      }
      html += "</div>";
    }
    wrapEl.innerHTML = html;
  }

  // ---------- detail modal ----------

  const overlay = document.createElement("div");
  overlay.className = "fact-overlay";
  overlay.hidden = true;
  overlay.innerHTML = `
    <div class="fact-modal" role="dialog" aria-modal="true">
      <div class="fact-modal-head">
        <div class="fact-modal-title"></div>
        <button class="vlog-close fact-modal-close" type="button" aria-label="Schließen">✕</button>
      </div>
      <div class="fact-modal-body"></div>
    </div>`;
  document.body.appendChild(overlay);
  const modalTitle = overlay.querySelector(".fact-modal-title");
  const modalBody = overlay.querySelector(".fact-modal-body");

  function openDetail(f) {
    const m = f.more;
    modalTitle.innerHTML = `<span class="fact-icon">${f.icon}</span><span>${esc(f.title)}</span>`;
    let html = `<div class="fact-modal-summary"><div class="fact-value">${esc(f.value)}</div><div class="fact-detail">${avatarHtml(f.user_id, "fact-avatar")}<span>${esc(f.detail)}</span></div></div>`;
    if (m.note) html += `<p class="fact-modal-note">${esc(m.note)}</p>`;
    if (m.rows && m.rows.length) {
      // the column holding the person/name gets the avatar
      const nameCol = m.head.findIndex((h) => h === "Person" || h === "Duo");
      html += `<div class="fact-table-wrap"><table class="fact-table"><thead><tr>${m.head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>`;
      for (const r of m.rows) {
        html += "<tr>" + r.c.map((cell, i) => {
          const av = i === nameCol ? avatarHtml(r.u, "fact-row-avatar") : "";
          return `<td${/^#\d+$/.test(String(cell)) ? ' class="fact-rank"' : ""}>${av}${esc(cell)}</td>`;
        }).join("") + "</tr>";
      }
      html += "</tbody></table></div>";
    }
    modalBody.innerHTML = html;
    overlay.hidden = false;
    modalBody.scrollTop = 0;
  }

  function closeDetail() { overlay.hidden = true; }

  overlay.addEventListener("click", (e) => {
    if (e.target === overlay || e.target.closest(".fact-modal-close")) closeDetail();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !overlay.hidden) closeDetail();
  });
  wrapEl.addEventListener("click", (e) => {
    const card = e.target.closest(".fact-card.clickable");
    if (card) openDetail(currentFacts[+card.dataset.idx]);
  });
  wrapEl.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.closest(".fact-card.clickable");
    if (card) { e.preventDefault(); openDetail(currentFacts[+card.dataset.idx]); }
  });

  // ---------- loading ----------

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
      userMap = new Map((data.users || []).map((u) => [u.user_id, u]));
      for (const [id, u] of Object.entries((vlog && vlog.users) || {})) if (!userMap.has(id)) userMap.set(id, u);
      const facts = computeFacts(data, daily, vlog);
      // Message facts from the bot export go in the messages section, after the first one.
      const fromBot = (extra && extra.facts) || [];
      const firstMsg = facts.findIndex((f) => f.category === "messages");
      facts.splice(firstMsg < 0 ? facts.length : firstMsg + 1, 0, ...fromBot);
      render(facts);
    }).catch((err) => {
      console.error(err);
      loadPromise = null;
      wrapEl.innerHTML = '<p class="facts-intro">Fakten konnten nicht geladen werden.</p>';
    });
    return loadPromise;
  };
})();
