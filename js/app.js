/* ==========================================================
   app.js - Shared game state, screens, code entry, endings
   ----------------------------------------------------------
   Other files used by this one (we will create them next):
     Timer   (timer.js)   -> Timer.start(onExpire), Timer.stop(), Timer.reset()
     Scoring (scoring.js) -> Scoring.startRoom(), Scoring.wrongAttempt(),
                             Scoring.completeRoom()
     Codes   (codes.js)   -> Codes.check(roomNumber, enteredText)
     Story   (story.js)   -> Story.start(), Story.playFinale(onDone), Story.reset()
   Room files (room1.js ... room5.js) call Game.registerRoom(...).
   ========================================================== */

const Game = {

  /* ---------- Game rules (from the specification) ---------- */
  TOTAL_ROOMS: 5,
  POINTS_PER_ROOM: 30,
  PENALTY_PER_WRONG_CODE: 10,
  MAX_ATTEMPTS: 3,
  UNLOCK_DELAY_MS: 1600,

  /* ---------- Shared state ---------- */
  state: null,   // filled in by freshState()
  rooms: {},     // room definitions, added by registerRoom()
  busy: false,   // true while the "door unlocked" animation plays
  el: {},        // shortcuts to page elements

  /* A brand-new, empty game state */
  freshState() {
    return {
      status: "welcome",   // welcome, story, team, mission, finale, victory, gameover
      teamName: "",
      currentRoom: 0,
      roomPoints: this.POINTS_PER_ROOM,
      totalScore: 0,
      attemptsUsed: 0,
      roomScores: []
    };
  },

  /* ==========================================================
     START-UP
     ========================================================== */
  init() {
    // Find the page elements we need
    const ids = [
      "hud", "hud-team", "hud-room", "hud-room-points", "hud-total", "hud-attempts",
      "btn-start", "btn-finish-challenge", "btn-submit-code", "btn-restart", "btn-play-again",
      "room-number", "room-title", "room-instructions", "room-challenge",
      "code-panel", "code-input", "code-message",
      "unlock-overlay", "unlock-text",
      "team-name", "team-error",
      "victory-team", "victory-score", "gameover-reason"
    ];
    ids.forEach(id => { this.el[id] = document.getElementById(id); });

    this.state = this.freshState();

    // Buttons
    this.el["btn-start"].addEventListener("click", () => this.startStory());
    this.el["btn-finish-challenge"].addEventListener("click", () => this.finishChallenge());
    this.el["btn-submit-code"].addEventListener("click", () => this.submitCode());
    this.el["btn-restart"].addEventListener("click", () => this.restart());
    this.el["btn-play-again"].addEventListener("click", () => this.restart());

    // The code is filled in automatically, but the team can also edit it
    this.el["code-input"].readOnly = false;

    // Pressing Enter in the keypad also submits the code
    this.el["code-input"].addEventListener("keydown", (event) => {
      if (event.key === "Enter") this.submitCode();
    });

    // If an answer changes while the keypad is open, refresh the code
    const challenge = this.el["room-challenge"];
    challenge.addEventListener("click", () => this.refreshCode());
    challenge.addEventListener("change", () => this.refreshCode());
    challenge.addEventListener("drop", () => setTimeout(() => this.refreshCode(), 0));

    this.showScreen("welcome");
  },

  /* ==========================================================
     SCREENS
     ========================================================== */
  showScreen(name) {
    document.querySelectorAll(".screen").forEach(s => s.classList.remove("active"));
    document.getElementById("screen-" + name).classList.add("active");
  },

  showHUD(visible) {
    this.el["hud"].classList.toggle("hidden", !visible);
  },

  updateHUD() {
    const s = this.state;
    this.el["hud-team"].textContent = s.teamName || "-";
    this.el["hud-room"].textContent = s.currentRoom + " / " + this.TOTAL_ROOMS;
    this.el["hud-room-points"].textContent = s.roomPoints + " / " + this.POINTS_PER_ROOM;
    this.el["hud-total"].textContent = s.totalScore + " / " + (this.TOTAL_ROOMS * this.POINTS_PER_ROOM);
    this.el["hud-attempts"].textContent = this.MAX_ATTEMPTS - s.attemptsUsed;
  },

  /* ==========================================================
     FLOW: Welcome -> Story -> Team -> Mission
     ========================================================== */
  startStory() {
    this.state.status = "story";
    this.showScreen("story");
    Story.start();                 // story.js calls Game.showTeamCreation() when it ends
  },

  showTeamCreation() {
    this.state.status = "team";
    this.showScreen("team");
    this.el["team-name"].focus();
  },

  /* Called by team.js after a valid team name is entered.
     The 20-minute timer starts HERE. In a multi-team game the
     host passes the shared end time so every team finishes together. */
  startMission(teamName, endAtMs) {
    this.state = this.freshState();
    this.state.status = "mission";
    this.state.teamName = teamName;
    this.busy = false;

    this.showHUD(true);
    Timer.start(() => this.gameOver("time"), endAtMs);
    this.loadRoom(1);
  },

  /* ==========================================================
     ROOMS
     ========================================================== */

  /* Room files call this to describe themselves:
     Game.registerRoom(1, { title, instructions, render(container) }) */
  registerRoom(number, definition) {
    this.rooms[number] = definition;
  },

  loadRoom(number) {
    this.state.currentRoom = number;
    Scoring.startRoom();           // 30 points, 0 attempts used

    const room = this.rooms[number];
    const challenge = this.el["room-challenge"];
    challenge.innerHTML = "";

    this.el["room-number"].textContent = "Room " + number;

    if (room) {
      this.el["room-title"].textContent = room.title;
      this.el["room-instructions"].textContent = room.instructions;
      room.render(challenge);
    } else {
      this.el["room-title"].textContent = "Room " + number;
      this.el["room-instructions"].textContent = "";
      challenge.textContent = "Room " + number + " has not been created yet.";
      console.error("Room " + number + " is not registered. Is room" + number + ".js loaded?");
    }

    // Reset the keypad for this room
    this.el["code-panel"].classList.add("hidden");
    this.el["code-panel"].classList.remove("wrong");
    this.el["code-input"].value = "";
    this.setCodeMessage("", "");
    this.el["btn-finish-challenge"].classList.remove("hidden");

    this.updateHUD();
    this.showScreen("room");
    window.scrollTo(0, 0);
  },

  /* "Finish Challenge" button: show the keypad.
     Answers are NOT checked here (no feedback is allowed),
     and they stay editable so the team can fix them and re-derive the code. */
  finishChallenge() {
    if (this.state.status !== "mission") return;
    this.el["btn-finish-challenge"].classList.add("hidden");
    this.el["code-panel"].classList.remove("hidden");
    this.fillCode();
    this.el["btn-submit-code"].focus();
    this.el["code-panel"].scrollIntoView({ behavior: "smooth", block: "center" });
  },

  /* ==========================================================
     CODE ENTRY
     ========================================================== */

       setCodeMessage(text, type) {
    const msg = this.el["code-message"];
    msg.textContent = text;
    msg.classList.remove("error", "success");
    if (type) msg.classList.add(type);
  },
  /* Build the code from the team's current answers.
     Rooms 3 and 4 will provide their own getCode(). Rooms 1, 2 and 5
     use this default: the selected letter of each question card
     ("?" means that question is not answered yet). */
  getCurrentCode() {
    const room = this.rooms[this.state.currentRoom];
    if (room && typeof room.getCode === "function") return room.getCode();

    let code = "";
    this.el["room-challenge"].querySelectorAll(".question-card").forEach(card => {
      const mc = card.querySelector(".option-btn.selected .option-letter");
      const tf = card.querySelector(".tf-btn.selected");
      if (mc) code += mc.textContent;
      else if (tf) code += tf.textContent.charAt(0);
      else code += "?";
    });
    return code;
  },

  fillCode() {
    this.el["code-input"].value = this.getCurrentCode();
  },

  refreshCode() {
    const panelOpen = !this.el["code-panel"].classList.contains("hidden");
    if (panelOpen && this.state.status === "mission") this.fillCode();
  },

  submitCode() {
    if (this.state.status !== "mission" || this.busy) return;

    const entered = this.el["code-input"].value.trim();
    if (entered === "") {
      // Empty entry: no penalty, just a reminder
      this.setCodeMessage("Please type a code first.", "error");
      return;
    }

    if (Codes.check(this.state.currentRoom, entered)) {
      this.codeAccepted();
    } else {
      this.codeRejected();
    }
  },

  codeRejected() {
    const result = Scoring.wrongAttempt();   // deducts 10, counts the attempt
    this.updateHUD();

    if (result.gameOver) {
      this.gameOver("codes");
      return;
    }

    const left = result.attemptsLeft;
    this.setCodeMessage(
      "Wrong code! -" + this.PENALTY_PER_WRONG_CODE + " points. " +
      left + (left === 1 ? " attempt" : " attempts") + " left.",
      "error"
    );

    // Shake the keypad
    const panel = this.el["code-panel"];
    panel.classList.remove("wrong");
    void panel.offsetWidth;                  // restarts the animation
    panel.classList.add("wrong");
    setTimeout(() => panel.classList.remove("wrong"), 500);

    this.fillCode();
    this.el["btn-submit-code"].focus();
  },

  codeAccepted() {
    this.busy = true;
    const room = this.state.currentRoom;
    const isFinalRoom = (room === this.TOTAL_ROOMS);

    Scoring.completeRoom();                  // adds the room's points to the total
    this.updateHUD();

    if (isFinalRoom) {
      Timer.stop();                          // finished in time: freeze the clock
      this.state.status = "finale";
    }

    // "Door unlocked" animation
    this.el["unlock-text"].textContent = isFinalRoom
      ? "Final exit unlocked!"
      : "Code accepted! Door " + room + " unlocked.";
    this.el["unlock-overlay"].classList.remove("hidden");

    setTimeout(() => {
      this.el["unlock-overlay"].classList.add("hidden");
      this.busy = false;

      // If the game ended or restarted in the meantime, do nothing
      if (this.state.status === "mission") {
        this.loadRoom(room + 1);
      } else if (this.state.status === "finale") {
        this.playFinale();
      }
    }, this.UNLOCK_DELAY_MS);
  },

  /* ==========================================================
     ENDINGS
     ========================================================== */
  playFinale() {
    this.showHUD(false);
    this.showScreen("story");
    Story.playFinale(() => this.victory());   // story.js calls back when the final scene ends
  },

  victory() {
    this.state.status = "victory";
    this.el["victory-team"].textContent = this.state.teamName;
    this.el["victory-score"].textContent = this.state.totalScore;
    this.showScreen("victory");
  },

  gameOver(reason) {
    if (this.state.status !== "mission") return;   // only possible during the mission

    this.state.status = "gameover";
    Timer.stop();
    this.busy = false;
    this.el["unlock-overlay"].classList.add("hidden");
    this.showHUD(false);

    this.el["gameover-reason"].textContent = (reason === "time")
      ? "Time ran out before your team could escape."
      : "Three wrong codes were entered in Room " + this.state.currentRoom + ". The lab stays locked.";

    this.showScreen("gameover");
  },

  /* ==========================================================
     FULL RESTART (back to the very beginning)
     ========================================================== */
  restart() {
    Timer.stop();
    Timer.reset();
    Story.reset();

    this.state = this.freshState();
    this.busy = false;

    this.el["unlock-overlay"].classList.add("hidden");
    this.el["team-name"].value = "";
    this.el["team-error"].classList.add("hidden");
    this.el["code-input"].value = "";
    this.setCodeMessage("", "");
    this.showHUD(false);

    this.showScreen("welcome");
  }
};

/* Start the game once the page has loaded */
document.addEventListener("DOMContentLoaded", () => Game.init());