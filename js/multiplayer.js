/* ==========================================================
   multiplayer.js - Two ways to play
   ----------------------------------------------------------
   1. Play alone: the original game, untouched. One team on
      this device, its own 20:00, no network at all.
   2. Play as teams: every device types a team name and the
      devices that share a name play ONE game together - the
      same room, the same score, the same clock. If any device
      of the team enters the right code, the whole team moves on.

   How it works
   ------------
   No server. Every browser talks through a public MQTT broker
   on one fixed room:

     lockedlab-aiu/room/team/<device>     who is here
     lockedlab-aiu/room/state/<team>      that team's game state
                                          (room, score, start, status)

   The broker keeps no history, so each device re-publishes its
   own presence and its team's state once a second. A device that
   joins or refreshes late hears the team's state within a second
   and lands in the team's current room with the time that is
   left.

   The room opens when the first player arrives. A 90-second
   countdown runs; if two or more different teams are in when it
   ends, the game starts for everyone at that same instant, and
   it also starts early once five teams are in. With only one
   team the countdown simply restarts.
   ========================================================== */
(() => {
  const BROKER = "wss://broker.hivemq.com:8884/mqtt";
  const LIB = "https://cdn.jsdelivr.net/npm/mqtt@5.10.1/dist/mqtt.min.js";
  const ROOM = "lockedlab-aiu/room/";
  const BEAT_MS = 1000;
  const STALE_MS = 6000;
  const MIN_TEAMS = 2;
  const MAX_TEAMS = 5;
  const COUNTDOWN_MS = 90 * 1000;
  const START_LEAD_MS = 1500;
  const DURATION_MS = 20 * 60 * 1000;
  const SESSION_KEY = "lockedlab-teams";

  let client = null, connected = false, library = null;
  let devices = {};        // deviceId -> {team, status, seen}
  let teamState = {};      // teamKey  -> {name, room, score, startAt, status, ts}
  let me = null;           // {id, team, key, room, score, status, startedAt}
  let mode = "single";
  let room = { round: 0, openedAt: 0, startAt: 0 };
  let beatTimer = null, beginTimer = null, tickTimer = null;
  let startOriginal = null;

  const $ = id => document.getElementById(id);
  const make = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const keyOf = name => encodeURIComponent(String(name).trim().replace(/\s+/g, " ").toLowerCase());

  /* ---------- connection ---------- */
  function loadLibrary() {
    if (!library) {
      library = new Promise((ok, fail) => {
        const s = make("script");
        s.src = LIB; s.onload = ok; s.onerror = fail;
        document.head.appendChild(s);
      });
    }
    return library;
  }

  async function connect() {
    await loadLibrary();
    if (connected) return;
    client = mqtt.connect(BROKER, {
      connectTimeout: 8000,
      clientId: "lockedlab-" + Math.random().toString(16).slice(2, 10)
    });
    client.on("message", onMessage);
    await new Promise((ok, fail) => {
      const t = setTimeout(() => fail(new Error("timeout")), 9000);
      client.once("connect", () => {
        clearTimeout(t);
        client.subscribe(ROOM + "#", { qos: 1 }, () => { connected = true; ok(); });
      });
    });
  }

  const send = (topic, data) => {
    if (client && client.connected) client.publish(ROOM + topic, JSON.stringify(data), { qos: 0 });
  };

  /* ---------- what arrives from the relay ---------- */
  function onMessage(topic, payload) {
    let data;
    try { data = JSON.parse(payload.toString()); } catch { return; }
    const key = topic.slice(ROOM.length);

    if (key.startsWith("team/")) {
      const id = key.slice(5);
      if (me && id === me.id) return;
      devices[id] = { team: data.team || "Team", status: data.status || "Waiting", seen: Date.now() };
      mergeRoom(data);
      render();
      checkSchedule();
      return;
    }

    if (key.startsWith("state/")) {
      const teamKey = key.slice(6);
      const prev = teamState[teamKey];
      const next = {
        name: data.name || "Team", room: Number(data.room) || 0,
        score: Number(data.score) || 0, startAt: Number(data.startAt) || 0,
        status: data.status || "", ts: Number(data.ts) || 0
      };
      if (!prev || next.room > prev.room || (next.room === prev.room && next.ts > prev.ts)) {
        teamState[teamKey] = next;
        if (me && teamKey === me.key) applyTeamState(next);
      }
      if (next.startAt && !room.startAt) { room.startAt = next.startAt; checkSchedule(); }
      render();
    }
  }

  function mergeRoom(data) {
    const round = Number(data.round) || 0;
    const openedAt = Number(data.openedAt) || 0;
    if (round > room.round) { room.round = round; room.openedAt = openedAt; }
    else if (round === room.round && openedAt && (!room.openedAt || openedAt < room.openedAt)) room.openedAt = openedAt;
    const startAt = Number(data.startAt) || 0;
    if (startAt && (!room.startAt || startAt < room.startAt)) room.startAt = startAt;
  }

  /* ---------- the team's shared game ---------- */
  function applyTeamState(st) {
    if (!me) return;
    if (st.startAt && !room.startAt) room.startAt = st.startAt;
    if (!me.startedAt) {
      if (room.startAt) begin();     // the round is already running: join it
      return;
    }

    const inMission = Game.state.status === "mission";
    if (st.room > me.room && inMission) {
      me.room = Math.min(st.room, Game.TOTAL_ROOMS + 1);
      me.score = st.score;
      Game.state.totalScore = st.score;
      if (st.room > Game.TOTAL_ROOMS) {
        Game.state.status = "finale";
        Game.playFinale();
      } else {
        Game.loadRoom(me.room);
      }
    } else if (st.room === me.room && st.score !== me.score && inMission) {
      me.score = st.score;
      Game.state.totalScore = st.score;
      Game.updateHUD();
    }
  }

  function publishTeam() {
    if (!me) return;
    send("state/" + me.key, {
      name: me.team, room: me.room, score: Game.state.totalScore,
      startAt: room.startAt, status: me.status, ts: Date.now()
    });
  }

  /* ---------- who is in the room ---------- */
  function teamsNow() {
    const now = Date.now();
    const byTeam = {};
    Object.keys(devices).forEach(id => {
      const d = devices[id];
      if (now - d.seen > STALE_MS) { delete devices[id]; return; }
      const k = keyOf(d.team);
      if (!byTeam[k]) byTeam[k] = { key: k, name: d.team, devices: 0, status: "Waiting" };
      byTeam[k].devices += 1;
      if (d.status === "Playing") byTeam[k].status = "Playing";
    });
    if (me) {
      const k = me.key;
      if (!byTeam[k]) byTeam[k] = { key: k, name: me.team, devices: 0, status: "Waiting" };
      byTeam[k].devices += 1;
      byTeam[k].mine = true;
      if (me.status === "Playing") byTeam[k].status = "Playing";
    }
    return Object.values(byTeam);
  }

  const clock = ms => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  };

  function render() {
    const list = teamsNow();
    list.forEach(t => {
      const st = teamState[t.key];
      t.room = st ? st.room : 0;
      t.score = st ? st.score : 0;
      t.status = st && st.status ? st.status : (st && st.room ? "Playing" : t.status);
    });
    list.sort((a, b) => (b.score - a.score) || a.name.localeCompare(b.name));

    document.querySelectorAll(".mp-board").forEach(board => {
      board.textContent = "";
      const table = make("table");
      const row = (cells, tag) => {
        const tr = make("tr");
        cells.forEach(c => tr.appendChild(make(tag, "", c)));
        table.appendChild(tr);
      };
      row(["#", "Team", "Devices", "Room", "Score", "Status"], "th");
      list.forEach((t, i) => row([
        i + 1, t.name + (t.mine ? " (you)" : ""), t.devices,
        t.room ? Math.min(t.room, Game.TOTAL_ROOMS) + " / " + Game.TOTAL_ROOMS : "-",
        t.score, t.status
      ], "td"));
      board.appendChild(table);
    });

    const count = $("mp-count");
    if (count) {
      const n = list.length;
      let text = "Waiting for teams (" + n + "/" + MAX_TEAMS + ")";
      if (room.startAt) text = n + (n === 1 ? " team" : " teams") + " in - starting...";
      else if (n >= MAX_TEAMS) text += " - room full, starting now";
      else if (n >= MIN_TEAMS && room.openedAt) text += " - starts in " + clock(room.openedAt + COUNTDOWN_MS - Date.now());
      else if (room.openedAt) {
        text += " - " + clock(room.openedAt + COUNTDOWN_MS - Date.now()) +
                " left, needs " + (MIN_TEAMS - n) + " more team" + (MIN_TEAMS - n === 1 ? "" : "s");
      }
      count.textContent = text;
    }
  }

  /* ---------- heartbeats ---------- */
  function beat() {
    if (!me) return;
    send("team/" + me.id, {
      team: me.team, status: me.status,
      round: room.round, openedAt: room.openedAt, startAt: room.startAt, ts: Date.now()
    });
    publishTeam();
  }

  function report(status) {
    if (!me) return;
    if (status) me.status = status;
    beat();
  }

  /* ---------- when does the round start? ---------- */
  function checkSchedule() {
    if (!me || !connected || me.startedAt) return;
    const now = Date.now();
    const n = teamsNow().length;

    if (!room.startAt && n >= MAX_TEAMS) { room.startAt = now + START_LEAD_MS; beat(); render(); }
    if (!room.startAt && room.openedAt && now >= room.openedAt + COUNTDOWN_MS) {
      if (n >= MIN_TEAMS) room.startAt = room.openedAt + COUNTDOWN_MS;
      else { room.round += 1; room.openedAt = now; say("Not enough teams yet - the 90 seconds start again."); }
      beat(); render();
    }
    if (room.startAt) scheduleBegin();
  }

  function scheduleBegin() {
    if (!room.startAt || me.startedAt) return;
    clearTimeout(beginTimer);
    beginTimer = setTimeout(begin, Math.max(0, room.startAt - Date.now()));
  }

  /* ---------- the start, once, on one shared instant ---------- */
  function begin() {
    if (!me || me.startedAt || !room.startAt) return;
    me.startedAt = Date.now();
    me.status = "Playing";
    const elapsed = Math.max(0, Math.min(DURATION_MS, Date.now() - room.startAt));
    const endAt = Date.now() + (DURATION_MS - elapsed);
    hideLobby();
    clearInterval(beatTimer);
    beatTimer = setInterval(() => { beat(); render(); checkSchedule(); }, BEAT_MS);
    startOriginal(me.team, endAt);

    // a team that is already further in: land in its current room
    const st = teamState[me.key];
    if (st && st.room > 1 && st.room <= Game.TOTAL_ROOMS) {
      me.room = st.room;
      me.score = st.score;
      Game.state.totalScore = st.score;
      Game.loadRoom(st.room);
    } else {
      me.room = 1;
    }
    publishTeam();
  }

  function say(text) {
    const note = $("mp-note");
    if (note) note.textContent = text;
  }

  /* ---------- joining ---------- */
  function failJoin(text) {
    const error = $("teams-error");
    const button = $("btn-teams-join");
    if (error) { error.textContent = text; error.classList.remove("hidden"); }
    if (button) button.disabled = false;
  }

  async function join(teamName) {
    const button = $("btn-teams-join");
    if (button) button.disabled = true;
    try {
      await connect();
    } catch {
      return failJoin("Could not connect. Check the internet and try again.");
    }

    await new Promise(r => setTimeout(r, 1200));   // listen to the room first

    const key = keyOf(teamName);
    const known = teamsNow();
    const sameTeam = known.find(t => t.key === key);
    if (!sameTeam && known.length >= MAX_TEAMS) {
      return failJoin("This game is full, " + MAX_TEAMS + " teams maximum.");
    }
    const st = teamState[key];
    const running = st && st.startAt && st.room >= 1;

    me = {
      id: Math.random().toString(36).slice(2, 10), team: teamName.trim().replace(/\s+/g, " "),
      key, room: st ? st.room : 0, score: st ? st.score : 0, status: "Waiting", startedAt: 0
    };
    if (st && st.startAt) room.startAt = st.startAt;

    if (!room.openedAt) { room.round = Math.max(1, room.round); room.openedAt = Date.now(); }
    rememberSession();
    if (button) button.disabled = false;

    if (running) {
      // the team is already playing: join its game, not a new one
      begin();
      return;
    }

    showLobby();
    beat();
    clearInterval(beatTimer);
    beatTimer = setInterval(() => { beat(); render(); checkSchedule(); }, BEAT_MS);
    checkSchedule();
    render();
  }

  /* ---------- a refreshed page finds its way back ---------- */
  function rememberSession() {
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ id: me.id, team: me.team })); } catch { /* private mode */ }
  }
  function clearSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
  }
  function savedSession() {
    try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch { return null; }
  }

  async function resume(session) {
    mode = "teams";
    try {
      await connect();
    } catch {
      clearSession();
      return;
    }
    const key = keyOf(session.team);
    const deadline = Date.now() + 6000;
    while (!teamState[key] && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
    const st = teamState[key];
    me = {
      id: session.id, team: session.team, key,
      room: st ? st.room : 0, score: st ? st.score : 0, status: "Waiting", startedAt: 0
    };
    if (st && st.startAt) room.startAt = st.startAt;
    if (!room.openedAt) { room.round = Math.max(1, room.round); room.openedAt = Date.now(); }
    clearInterval(beatTimer);
    beatTimer = setInterval(() => { beat(); render(); checkSchedule(); }, BEAT_MS);
    if (st && st.startAt) { begin(); return; }
    showLobby();
    beat();
    checkSchedule();
    render();
  }

  /* ---------- screens ---------- */
  function showLobby() {
    const t = $("mp-title");
    if (t) t.textContent = "Waiting room";
    say("The game starts for every team at the same moment.");
    Game.state.status = "lobby";
    Game.showScreen("lobby");
  }

  function hideLobby() {
    document.querySelectorAll(".screen").forEach(s => {
      if (s.id === "screen-lobby") s.classList.remove("active");
    });
  }

  /* ---------- page setup ---------- */
  function addStyles() {
    const style = make("style");
    style.textContent =
      ".mp-board{width:100%;max-width:700px;margin:20px auto;overflow-x:auto}" +
      ".mp-board table{width:100%;border-collapse:collapse;background:#0b1220;color:#fff}" +
      ".mp-board th,.mp-board td{padding:8px 10px;border-bottom:1px solid #33415c;text-align:left}" +
      ".mp-board tr:nth-child(2) td{color:#ffd54a;font-weight:700}" +
      "#screen-lobby.active{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px;gap:10px}" +
      "#mp-count{font-weight:700;font-size:1.1rem}" +
      ".mode-note{max-width:560px;margin:14px auto 0;font-size:.95rem;opacity:.85}" +
      "#screen-welcome .mode-buttons{display:flex;gap:14px;justify-content:center;flex-wrap:wrap}" +
      ".mp-secondary{background:#1b2b47;color:#cfe0ff;border:1px solid #3a5a86}";
    document.head.appendChild(style);
  }

  document.addEventListener("DOMContentLoaded", () => {
    addStyles();

    const lobby = make("section", "screen");
    lobby.id = "screen-lobby";
    const title = make("h2"); title.id = "mp-title";
    const note = make("p"); note.id = "mp-note";
    const count = make("p", "", ""); count.id = "mp-count";
    lobby.append(title, note, count, make("div", "mp-board"));
    $("game").appendChild(lobby);

    ["victory", "gameover"].forEach(n =>
      document.querySelector("#screen-" + n + " .result-content")
        .appendChild(make("div", "mp-board")));

    // Single player keeps the original path
    startOriginal = Game.startMission.bind(Game);
    Game.startMission = function (teamName, endAtMs) {
      if (mode === "teams") return join(teamName);
      return startOriginal(teamName, endAtMs);
    };

    // Both modes start with the intro story. When the story ends it calls
    // Game.showTeamCreation(); in teams mode that opens the name screen.
    const showTeamCreationOriginal = Game.showTeamCreation.bind(Game);
    Game.showTeamCreation = function () {
      if (mode === "teams") {
        Game.state.status = "teams";
        Game.showScreen("teams");
        const input = $("teams-name");
        if (input) input.focus();
        return;
      }
      return showTeamCreationOriginal();
    };

    const soloBtn = $("btn-start");
    if (soloBtn) soloBtn.addEventListener("click", () => { mode = "single"; });

    const teamsBtn = $("btn-teams");
    if (teamsBtn) {
      teamsBtn.addEventListener("click", () => {
        mode = "teams";
        Game.startStory();     // same intro story as solo, then the name screen
      });
    }

    const joinBtn = $("btn-teams-join");
    const nameInput = $("teams-name");
    if (joinBtn && nameInput) {
      const submit = () => {
        const name = nameInput.value.trim().replace(/\s+/g, " ").slice(0, 30);
        const error = $("teams-error");
        if (!name) {
          if (error) { error.textContent = "Please enter a team name."; error.classList.remove("hidden"); }
          nameInput.focus();
          return;
        }
        if (error) error.classList.add("hidden");
        join(name);
      };
      joinBtn.addEventListener("click", submit);
      nameInput.addEventListener("keydown", e => { if (e.key === "Enter") submit(); });
      nameInput.addEventListener("input", () => { const e = $("teams-error"); if (e) e.classList.add("hidden"); });
    }

    // Hook into the existing game without rewriting it
    const after = (method, fn) => {
      const original = Game[method].bind(Game);
      Game[method] = (...args) => {
        const before = Game.state.status;
        original(...args);
        fn(before);
      };
    };
    after("loadRoom", () => {
      if (me) { me.room = Game.state.currentRoom; publishTeam(); }
      render();
    });
    after("codeAccepted", () => report(Game.state.status === "finale" ? "Escaped" : undefined));
    after("gameOver", before => { if (before === "mission") report("Locked out"); });
    after("victory", () => { report("Escaped"); clearSession(); });
    after("restart", () => { clearSession(); });

    tickTimer = setInterval(() => {
      if (mode === "teams" && me) { render(); if (!me.startedAt) checkSchedule(); }
    }, 1000);
    window.addEventListener("beforeunload", () => { if (client) client.end(true); });

    const session = savedSession();
    if (session && session.team) resume(session);
  });
})();
