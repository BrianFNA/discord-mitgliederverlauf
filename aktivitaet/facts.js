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

      const longest = maxBy(enriched, (s) => s.duration_seconds);
      add("voice", "🏆", "Längste Voice-Session", dur(longest.duration_seconds),
        `${nameOf(longest.user_id)} in „${longest.channel_name}“ am ${dayStr(longest.loc.day)}`, longest.user_id);

      const topVoice = maxBy(users, (u) => u.voice_seconds);
      if (topVoice && data.total_voice_seconds) {
        add("voice", "🎤", "Voice-König:in", cleanName(topVoice.username),
          `${hours(topVoice.voice_seconds)} insgesamt – ${(topVoice.voice_seconds / data.total_voice_seconds * 100).toFixed(0)} % aller Voice-Zeit`,
          topVoice.user_id);
      }

      const userDay = new Map();
      const userSessions = new Map();
      const userDays = new Map();
      const userChannels = new Map();
      const shortOnes = new Map();
      const nightVoice = new Map();
      const channelTime = new Map();
      const hourTime = new Array(24).fill(0);
      const weekdayTime = new Array(7).fill(0);
      for (const s of enriched) {
        addTo(userDay, `${s.user_id}|${s.loc.day}`, s.duration_seconds);
        addTo(userSessions, s.user_id, 1);
        if (!userDays.has(s.user_id)) userDays.set(s.user_id, new Set());
        userDays.get(s.user_id).add(s.loc.day);
        if (!userChannels.has(s.user_id)) userChannels.set(s.user_id, new Set());
        userChannels.get(s.user_id).add(s.channel_name);
        if (s.duration_seconds < 60) addTo(shortOnes, s.user_id, 1);
        if (s.loc.hour < 5) addTo(nightVoice, s.user_id, s.duration_seconds);
        addTo(channelTime, s.channel_name, s.duration_seconds);
        hourTime[s.loc.hour] += s.duration_seconds;
        weekdayTime[s.loc.weekday] += s.duration_seconds;
      }

      const [udKey, udSecs] = topEntry(userDay);
      const [udUser, udDay] = udKey.split("|");
      add("voice", "📞", "Meiste Voice-Zeit einer Person an einem Tag", dur(udSecs),
        `${nameOf(udUser)} am ${dayStr(udDay)}`, udUser);

      const [sessUser, sessCount] = topEntry(userSessions);
      add("voice", "🔁", "Meiste Voice-Sessions", `${num(sessCount)} Sessions`, nameOf(sessUser), sessUser);

      const [chan, chanSecs] = topEntry(channelTime);
      add("voice", "🛋️", "Beliebtester Voice-Channel", chan,
        `${hours(chanSecs)} – ${(chanSecs / data.total_voice_seconds * 100).toFixed(0)} % der gesamten Voice-Zeit`);

      // Max number of people in voice at the same time (whole server / one channel)
      function peak(list) {
        const ev = [];
        for (const s of list) { ev.push([s.start, 1]); ev.push([s.end, -1]); }
        ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        let cur = 0; let best = 0; let at = null;
        for (const [t, d] of ev) {
          cur += d;
          if (cur > best) { best = cur; at = t; }
        }
        return { best, at };
      }
      const serverPeak = peak(enriched);
      if (serverPeak.at) {
        const l = local(new Date(serverPeak.at).toISOString());
        add("voice", "🎉", "Volle Hütte", `${serverPeak.best} Leute gleichzeitig im Voice`,
          `erstmals erreicht am ${dayStr(l.day)} um ${l.time} Uhr`);
      }

      const byChannel = new Map();
      for (const s of enriched) {
        if (!byChannel.has(s.channel_name)) byChannel.set(s.channel_name, []);
        byChannel.get(s.channel_name).push(s);
      }
      let roomPeak = { best: 0 };
      for (const [name, list] of byChannel) {
        const p = peak(list);
        if (p.best > roomPeak.best) roomPeak = { ...p, name };
      }
      if (roomPeak.at) {
        const l = local(new Date(roomPeak.at).toISOString());
        add("voice", "🗣️", "Größte Runde in einem Channel", `${roomPeak.best} Leute`,
          `in „${roomPeak.name}“ am ${dayStr(l.day)}`);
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

      const night = topEntry(nightVoice);
      if (night) {
        add("voice", "🌙", "Voice-Nachteule", nameOf(night[0]),
          `${hours(night[1])} in Sessions, die zwischen 0 und 5 Uhr begonnen haben`, night[0]);
      }

      const real = enriched.filter((s) => s.duration_seconds >= 60);
      const avg = real.reduce((sum, s) => sum + s.duration_seconds, 0) / Math.max(1, real.length);
      add("voice", "⏱️", "Durchschnittliche Voice-Session", dur(avg),
        `über ${num(real.length)} Sessions (ab 1 Minute)`);

      const shorty = topEntry(shortOnes);
      if (shorty) {
        add("voice", "👋", "Nur kurz reingeschaut", nameOf(shorty[0]),
          `${num(shorty[1])} Voice-Besuche unter einer Minute`, shorty[0]);
      }

      const explorer = maxBy([...userChannels], ([, set]) => set.size);
      add("voice", "🧭", "Channel-Hopper", nameOf(explorer[0]),
        `war in ${explorer[1].size} verschiedenen Voice-Channels`, explorer[0]);

      const first = enriched.reduce((a, b) => (a.start <= b.start ? a : b));
      add("voice", "🥇", "Die allererste Voice-Session", nameOf(first.user_id),
        `in „${first.channel_name}“ am ${dayStr(first.loc.day)} um ${first.loc.time} Uhr`, first.user_id);

      const primeHour = hourTime.indexOf(Math.max(...hourTime));
      add("voice", "🕗", "Voice-Primetime", `${String(primeHour).padStart(2, "0")}–${String((primeHour + 1) % 24).padStart(2, "0")} Uhr`,
        "die Stunde, in der die meisten Voice-Sessions starten (nach Dauer gewichtet)");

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
        `am ${dayStr(maxVoiceDay[0])} – alle zusammengezählt`);

      const months = new Map();
      for (const [d, , v] of days) addTo(months, d.slice(0, 7), v);
      const [vm, vmSecs] = topEntry(months);
      add("voice", "🗓️", "Voice-Rekordmonat", `${MONTHS[+vm.slice(5) - 1]} ${vm.slice(0, 4)}`, hours(vmSecs));

      const maxMsgDay = maxBy(days, (d) => d[1]);
      add("messages", "📈", "Meiste Nachrichten an einem Tag", `${num(maxMsgDay[1])} Nachrichten`,
        `am ${dayStr(maxMsgDay[0])} – der ganze Server zusammen`);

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
      add("messages", "👑", "Schreib-König:in", cleanName(top.username),
        `${num(top.message_count)} Nachrichten – ${(top.message_count / data.total_messages * 100).toFixed(0)} % aller Nachrichten`, top.user_id);
      const top10 = sortedMsg.slice(0, 10).reduce((s, u) => s + u.message_count, 0);
      add("messages", "🔟", "Die Top 10 schreiben…", `${(top10 / data.total_messages * 100).toFixed(0)} %`,
        `aller Nachrichten auf dem Server`);

      const talkers = users.filter((u) => u.voice_seconds >= 10 * 3600);
      const talker = maxBy(talkers, (u) => u.voice_seconds / (u.message_count + 1));
      if (talker) {
        add("messages", "🎧", "Redet lieber als zu schreiben", cleanName(talker.username),
          `${hours(talker.voice_seconds)} im Voice, aber ${talker.message_count ? `nur ${num(talker.message_count)} Nachrichten` : "keine einzige Nachricht"}`, talker.user_id);
      }
      const writers = users.filter((u) => u.voice_seconds < 3600);
      const writer = maxBy(writers, (u) => u.message_count);
      if (writer && writer.message_count > 0) {
        add("messages", "⌨️", "Schreibt lieber als zu reden", cleanName(writer.username),
          `${num(writer.message_count)} Nachrichten, aber unter einer Stunde im Voice`, writer.user_id);
      }

      // Allrounder: best combined rank in messages + voice
      const rankMsg = new Map(sortedMsg.map((u, i) => [u.user_id, i + 1]));
      const sortedVoice = [...users].sort((a, b) => b.voice_seconds - a.voice_seconds);
      const rankVoice = new Map(sortedVoice.map((u, i) => [u.user_id, i + 1]));
      const allround = maxBy(users, (u) => -(rankMsg.get(u.user_id) + rankVoice.get(u.user_id)));
      add("members", "⭐", "Allrounder:in", cleanName(allround.username),
        `Platz ${rankMsg.get(allround.user_id)} bei Nachrichten und Platz ${rankVoice.get(allround.user_id)} im Voice`, allround.user_id);

      const silent = users.filter((u) => !u.message_count && !u.voice_seconds).length;
      add("members", "🤫", "Stille Beobachter", `${num(silent)} Mitglieder`,
        `ohne eine einzige Nachricht oder Voice-Minute (${(silent / users.length * 100).toFixed(0)} %)`);
    }

    // ----- Members -----
    const joined = users.filter((u) => u.joined_at).map((u) => ({ u, t: parseUtc(u.joined_at).getTime() }));
    if (joined.length) {
      joined.sort((a, b) => a.t - b.t);
      const oldest = joined[0].u;
      add("members", "🦕", "Dienstältestes Mitglied", cleanName(oldest.username),
        `dabei seit ${dayStr(local(oldest.joined_at).day)}`, oldest.user_id);
      const newest = joined[joined.length - 1].u;
      add("members", "🐣", "Neuestes Mitglied", cleanName(newest.username),
        `beigetreten am ${dayStr(local(newest.joined_at).day)}`, newest.user_id);
    }

    const events = (data.member_events || []).filter((e) => e.timestamp);
    if (events.length) {
      const joinsPerDay = new Map();
      const joinsPerYear = new Map();
      const joinsByName = new Map();
      let joins = 0; let leaves = 0;
      for (const e of events) {
        const l = local(e.timestamp);
        if (e.event_type === "join") {
          joins++;
          addTo(joinsPerDay, l.day, 1);
          addTo(joinsPerYear, String(l.year), 1);
          addTo(joinsByName, e.username, 1);
        } else if (e.event_type === "leave") {
          leaves++;
        }
      }
      const [jd, jdCount] = topEntry(joinsPerDay);
      add("members", "🚪", "Tag mit den meisten Beitritten", `${jdCount} neue Leute`, `am ${dayStr(jd)}`);
      const [jy, jyCount] = topEntry(joinsPerYear);
      add("members", "📊", "Wachstums-Rekordjahr", jy, `${num(jyCount)} Beitritte`);
      add("members", "⚖️", "Kommen und Gehen", `${num(joins)} Beitritte · ${num(leaves)} Austritte`,
        `${(leaves / Math.max(1, joins) * 100).toFixed(0)} % der Beitritte endeten (bisher) wieder mit einem Austritt`);

      const boomerang = topEntry(joinsByName);
      if (boomerang && boomerang[1] > 1) {
        const u = byName.get(boomerang[0]);
        add("members", "🪃", "Bumerang", cleanName(boomerang[0]),
          `ist ${boomerang[1]}× beigetreten`, u && u.user_id);
      }

      // Shortest stay: a join followed by a leave of the same user
      const lastJoin = new Map();
      let shortest = null;
      for (const e of [...events].sort((a, b) => parseUtc(a.timestamp) - parseUtc(b.timestamp))) {
        const t = parseUtc(e.timestamp).getTime();
        if (e.event_type === "join") lastJoin.set(e.username, t);
        else if (e.event_type === "leave" && lastJoin.has(e.username)) {
          const stay = (t - lastJoin.get(e.username)) / 1000;
          if (stay >= 0 && (!shortest || stay < shortest.stay)) shortest = { name: e.username, stay, t };
          lastJoin.delete(e.username);
        }
      }
      if (shortest) {
        const short = shortest.stay < 60 ? `${Math.round(shortest.stay)} Sekunden` : dur(shortest.stay);
        add("members", "💨", "Kürzester Besuch", short,
          `${cleanName(shortest.name)} – rein und wieder raus am ${dayStr(local(new Date(shortest.t).toISOString()).day)}`);
      }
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
