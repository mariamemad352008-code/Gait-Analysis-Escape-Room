/* ==========================================================
   multiplayer.js - Many teams, one lobby, one shared start
   ----------------------------------------------------------
   Host page:  your-site-address/?host
   Team pages: your-site-address/?game=PIN   (or type the PIN)

   How it works
   ------------
   There is no server. Everyone talks through a public MQTT
   broker over one topic per game PIN:

     lockedlab-aiu/<pin>/host      the host's heartbeat
     lockedlab-aiu/<pin>/team/<id> one heartbeat per team
     lockedlab-aiu/<pin>/start     the start signal

   That broker does NOT keep messages for later listeners, so
   nothing may be published once and forgotten. Instead every
   client re-publishes its own state once a second: the host
   beats "I am here, and the game has/hasn't started", and each
   team beats its name, score and status. A team that arrives
   late hears the host and the other teams within a second, and
   a team that refreshes its page can find its way back in.

   The start carries the host's clock, so every team counts
   down to the same end time instead of each starting its own
   20:00 when the message happens to arrive.
   ========================================================== */
(() => {
  const BROKER = "wss://broker.emqx.io:8084/mqtt"; // free public relay, no account
  const LIB = "https://cdn.jsdelivr.net/npm/mqtt@5.10.1/dist/mqtt.min.js";
  const BEAT_MS = 1000;        // each side re-publishes its state this often
  const STALE_MS = 6000;       // a team that stops beating drops off the roster
  const HOST_WAIT_MS = 5000;   // how long a joining team listens for the host
  const START_LEAD_MS = 0;     // the shared clock starts the moment the host clicks
  const DURATION_MS = 20 * 60 * 1000;
  const MIN_TEAMS = 2;         // the host cannot start with fewer teams
  const MAX_TEAMS = 5;         // the sixth team is refused
  const SESSION_KEY = "lockedlab-mp-session";

  const params = new URLSearchParams(location.search);
  const isHost = params.has("host");

  let client = null, pin = "", base = "";
  let teams = {};              // id -> {name, score, time, status, seen}
  let started = false, startAt = 0, hostSeen = 0, lastHost = null;
  let me = null;               // {id, name, score, time, status, startedAt}
  let beatTimer = null, pruneTimer = null;
  let startOriginal = null;

  const $ = id => document.getElementById(id);
  const make = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  /* ---------- connection ---------- */
  const library = new Promise((ok, fail) => {
    const s = make("script");
    s.src = LIB; s.onload = ok; s.onerror = fail;
    document.head.appendChild(s);
  });

  async function connect(newPin) {
    await library;
    if (client) client.end(true);
    pin = newPin; base = "lockedlab-aiu/" + pin + "/";
    teams = {}; started = false; startAt = 0; hostSeen = 0;
    client = mqtt.connect(BROKER, {
      connectTimeout: 8000,
      clientId: "lockedlab-" + Math.random().toString(16).slice(2, 10)
    });
    client.on("message", onMessage);
    await new Promise((ok, fail) => {
      const t = setTimeout(() => fail(new Error("timeout")), 9000);
      client.once("connect", () => {
        clearTimeout(t);
        client.subscribe(base + "#", { qos: 1 }, ok);
      });
    });
  }

  const send = (topic, data, qos = 1) => {
    if (client && client.connected) client.publish(base + topic, JSON.stringify(data), { qos });
  };

  function onMessage(topic, payload) {
    let data;
    try { data = JSON.parse(payload.toString()); } catch { return; }
    const receivedAt = Date.now();
    const key = topic.slice(base.length);

    if (key === "host") {
      hostSeen = receivedAt;
      lastHost = { at: data.at, hostNow: data.hostNow, receivedAt, started: !!data.started };
      if (data.started && data.at) {
        started = true; startAt = data.at;
        // a team already in the lobby starts the moment the host does
        if (me && !me.startedAt) begin(data, receivedAt);
      }
      render();
      return;
    }

    if (key === "start") {
      if (data.at) {
        started = true; startAt = data.at;
        if (me && !me.startedAt) begin(data, receivedAt);
      }
      return;
    }

    if (key.startsWith("team/")) {
      const id = key.slice(5);
      if (me && id === me.id) return;          // our own beat
      teams[id] = Object.assign({}, data, { seen: Date.now() });
      render();
    }
  }

  /* ---------- roster ---------- */
  const clock = ms => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  };

  function roster() {
    const now = Date.now();
    Object.keys(teams).forEach(id => {
      if (now - teams[id].seen > STALE_MS) delete teams[id];
    });
    return Object.entries(teams)
      .map(([id, t]) => ({ id, name: t.name, score: t.score || 0, time: t.time, status: t.status || "Waiting" }))
      .sort((a, b) => (b.score - a.score) || ((a.time ?? Infinity) - (b.time ?? Infinity)) || a.name.localeCompare(b.name));
  }

  function render() {
    const list = roster();
    if (me && !list.some(t => t.id === me.id)) {
      list.push({ id: me.id, name: me.name + " (you)", score: me.score || 0, time: me.time, status: me.status });
      list.sort((a, b) => (b.score - a.score) || ((a.time ?? Infinity) - (b.time ?? Infinity)) || a.name.localeCompare(b.name));
    }

    document.querySelectorAll(".mp-board").forEach(board => {
      board.textContent = "";
      const table = make("table");
      const row = (cells, tag) => {
        const tr = make("tr");
        cells.forEach(c => tr.appendChild(make(tag, "", c)));
        table.appendChild(tr);
      };
      row(["#", "Team", "Score", "Time", "Status"], "th");
      list.forEach((t, i) => row([
        i + 1, t.name, t.score,
        t.time == null ? "--:--" : clock(t.time), t.status
      ], "td"));
      board.appendChild(table);
    });

    const count = $("mp-count");
    if (count) {
      const n = list.length;
      const short = MIN_TEAMS - n;
      let text = n + (n === 1 ? " team in" : " teams in");
      if (started) text += " - the game has started";
      else if (short > 0) text += " - " + short + (short === 1 ? " more team" : " more teams") + " needed to start";
      else if (n >= MAX_TEAMS) text += " - full (" + MAX_TEAMS + " teams maximum)";
      else text += " - ready to start";
      count.textContent = text;
    }

    const start = $("mp-host-start");
    if (start) {
      start.disabled = started || list.length < MIN_TEAMS;
      start.textContent = started
        ? "Game started"
        : "Start for all " + list.length + " team(s)";
    }
  }

  /* ---------- this team's heartbeat ---------- */
  function beat() {
    if (!me) return;
    me.score = Game.state.totalScore;
    send("team/" + me.id, {
      name: me.name, score: me.score, time: me.time,
      status: me.status, ts: Date.now()
    }, 0);
  }

  function report(status) {
    if (!me) return;
    if (status) me.status = status;
    if ((status === "Escaped" || status === "Locked out") && me.startedAt && me.time == null) {
      me.time = Date.now() - me.startedAt;
    }
    beat();
  }

  /* ---------- start, once, from the host's clock ---------- */
  function begin(data, receivedAt) {
    if (!me || me.startedAt) return;
    me.startedAt = Date.now();
    me.status = "Playing";
    // How much of the 20 minutes had already passed when the message was sent,
    // plus how long it has sat here since. Measured against the host's own clock,
    // so a device whose clock is a few seconds off still finishes at the same time.
    const sentAfter = Math.max(0, (data.hostNow || Date.now()) - data.at);
    const sinceThen = Math.max(0, Date.now() - (receivedAt || Date.now()));
    const elapsed = Math.min(DURATION_MS, sentAfter + sinceThen);
    const endAt = Date.now() + (DURATION_MS - elapsed);
    hideLobby();
    startOriginal(me.name, endAt);   // the normal game, timed to the shared end
    beat();
  }

  /* ---------- joining ---------- */
  function failJoin(text) {
    const error = $("team-error");
    const button = $("btn-start-mission");
    if (error) { error.textContent = text; error.classList.remove("hidden"); }
    if (button) button.disabled = false;
  }

  async function join(name) {
    const button = $("btn-start-mission");
    const code = ($("mp-pin").value || "").trim();
    if (!/^\d{4}$/.test(code)) return failJoin("Enter the 4-digit Game PIN from your host.");

    if (button) button.disabled = true;
    try {
      await connect(code);
    } catch {
      return failJoin("Could not connect. Check the internet and try again.");
    }

    // wait for the host's heartbeat (the broker keeps no history)
    const deadline = Date.now() + HOST_WAIT_MS;
    while (!hostSeen && Date.now() < deadline) await new Promise(r => setTimeout(r, 150));
    if (!hostSeen) return failJoin("No game found with this PIN. Check it with your host.");

    if (roster().length >= MAX_TEAMS) {
      return failJoin("This game is full, " + MAX_TEAMS + " teams maximum.");
    }

    const lower = name.toLowerCase();
    if (roster().some(t => t.name.toLowerCase() === lower)) {
      return failJoin("That team name is taken. Choose another.");
    }
    if (started) return failJoin("That game has already started. Ask your host for a new PIN.");

    me = { id: Math.random().toString(36).slice(2, 10), name, score: 0, time: null, status: "Waiting", startedAt: 0 };
    rememberSession();
    if (button) button.disabled = false;
    showLobby("Team " + name + " is in!", "Waiting for the host to start the game...");
    beat();
    startBeating();
  }

  /* ---------- refresh: find your way back in ---------- */
  function rememberSession() {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ pin, id: me.id, name: me.name }));
    } catch { /* private mode */ }
  }

  function clearSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
  }

  function savedSession() {
    try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch { return null; }
  }

  async function resume(session) {
    try {
      await connect(session.pin);
    } catch {
      clearSession();
      return;
    }
    const deadline = Date.now() + HOST_WAIT_MS;
    while (!hostSeen && Date.now() < deadline) await new Promise(r => setTimeout(r, 150));
    if (!hostSeen) { clearSession(); return; }   // that game is gone

    me = { id: session.id, name: session.name, score: 0, time: null, status: "Waiting", startedAt: 0 };
    startBeating();
    if (started) {
      begin(lastHost || { at: startAt, hostNow: Date.now() }, lastHost ? lastHost.receivedAt : Date.now());
    } else {
      showLobby("Team " + me.name + " is back in!", "Waiting for the host to start the game...");
      beat();
    }
  }

  /* ---------- host ---------- */
  async function hostScreen() {
    const saved = params.get("host");
    const code = /^\d{4}$/.test(saved || "") ? saved : String(Math.floor(1000 + Math.random() * 9000));
    history.replaceState(null, "", "?host=" + code);

    showLobby("Game PIN", "Connecting...");
    const pinBox = make("div", "mp-pin", code);
    const lobby = $("screen-lobby");
    const note = $("mp-note");
    note.before(pinBox);

    const link = make("p", "mp-link", "Teams open " + location.origin + location.pathname + "?game=" + code);
    lobby.insertBefore(link, lobby.querySelector(".mp-board"));

    const start = make("button", "btn btn-primary btn-large", "Start");
    start.id = "mp-host-start"; start.disabled = true;
    const fresh = make("button", "btn mp-secondary", "New round (new PIN)");
    fresh.id = "mp-host-fresh";
    fresh.addEventListener("click", () => {
      const next = String(Math.floor(1000 + Math.random() * 9000));
      location.search = "?host=" + next;
    });
    lobby.appendChild(start);
    lobby.appendChild(fresh);

    try {
      await connect(code);
    } catch {
      note.textContent = "Could not connect. Check the internet and refresh.";
      return;
    }

    const beatHost = () => send("host", {
      ts: Date.now(), started, at: started ? startAt : 0, hostNow: Date.now()
    }, 0);
    beatHost();
    clearInterval(beatTimer);
    beatTimer = setInterval(beatHost, BEAT_MS);

    note.textContent = "Waiting for teams. The game starts for everyone when you press Start.";
    start.addEventListener("click", () => {
      if (started) return;
      started = true;
      startAt = Date.now() + START_LEAD_MS;
      const signal = { at: startAt, hostNow: Date.now() };
      send("start", signal, 1);
      setTimeout(() => send("start", signal, 1), 400);   // one repeat for a shaky connection
      beatHost();
      render();
    });
    render();
  }

  /* ---------- screens ---------- */
  function showLobby(title, note) {
    const t = $("mp-title"), n = $("mp-note");
    if (t) t.textContent = title;
    if (n) n.textContent = note;
    Game.state.status = "lobby";
    Game.showScreen("lobby");
  }

  function hideLobby() {
    document.querySelectorAll(".screen").forEach(s => {
      if (s.id === "screen-lobby") s.classList.remove("active");
    });
  }

  function startBeating() {
    clearInterval(beatTimer);
    beatTimer = setInterval(() => { beat(); render(); }, BEAT_MS);
  }

  /* ---------- page setup ---------- */
  function addStyles() {
    const style = make("style");
    style.textContent =
      ".mp-board{width:100%;max-width:640px;margin:20px auto;overflow-x:auto}" +
      ".mp-board table{width:100%;border-collapse:collapse;background:#0b1220;color:#fff}" +
      ".mp-board th,.mp-board td{padding:8px 10px;border-bottom:1px solid #33415c;text-align:left}" +
      ".mp-board tr:nth-child(2) td{color:#ffd54a;font-weight:700}" +
      "#screen-lobby.active{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px;gap:10px}" +
      ".mp-pin{font-size:3rem;letter-spacing:.2em;font-weight:800}" +
      ".mp-link{font-size:.9rem;opacity:.85;word-break:break-all}" +
      "#mp-count{font-weight:700}" +
      "#screen-lobby .btn{margin-top:6px}" +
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

    // Team screen: add the PIN box
    const input = make("input");
    input.id = "mp-pin"; input.type = "text"; input.maxLength = 4; input.inputMode = "numeric";
    input.placeholder = "Game PIN"; input.autocomplete = "off";
    input.value = params.get("game") || "";
    $("btn-start-mission").before(input);
    $("btn-start-mission").textContent = "Join Game";
    document.querySelector("#screen-team p").textContent =
      "Enter your team name and the Game PIN from your host. The 20-minute countdown starts when the host starts the game.";

    // Hook into the existing game without rewriting it
    startOriginal = Game.startMission.bind(Game);
    Game.startMission = join;

    const after = (method, fn) => {
      const original = Game[method].bind(Game);
      Game[method] = (...args) => {
        const before = Game.state.status;
        original(...args);
        fn(before);
      };
    };
    after("loadRoom", () => report());
    after("codeAccepted", () => report(Game.state.status === "finale" ? "Escaped" : undefined));
    after("gameOver", before => { if (before === "mission") report("Locked out"); });
    after("victory", () => { report("Escaped"); clearSession(); });
    after("restart", () => { clearSession(); });

    pruneTimer = setInterval(() => { if (teams && Object.keys(teams).length) render(); }, STALE_MS);
    window.addEventListener("beforeunload", () => { if (client) client.end(true); });

    if (isHost) {
      hostScreen();
      return;
    }

    // A team that refreshed its page rejoins the game it was in
    const session = savedSession();
    if (session && session.pin && session.name) resume(session);
  });
})();
