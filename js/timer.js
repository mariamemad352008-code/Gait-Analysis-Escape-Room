/* ==========================================================
   timer.js - The 20-minute global countdown
   ----------------------------------------------------------
   Used by app.js:
     Timer.start(onExpire, endAtMs) -> starts the countdown at 20:00,
                                       or counts down to endAtMs when a
                                       multi-team game shares one start
     Timer.stop()           -> stops it (time left is kept)
     Timer.reset()          -> sets the display back to 20:00
   The timer is NOT reset between rooms. It only starts once,
   when the mission begins.
   ========================================================== */

const Timer = {

  DURATION_SECONDS: 20 * 60,   // 20 minutes
  WARNING_SECONDS: 60,         // turns red in the last minute

  intervalId: null,
  endTime: 0,                  // the clock time when the countdown hits zero
  secondsLeft: 20 * 60,
  onExpire: null,
  running: false,

  /* Start the countdown from the full 20 minutes, or from a shared
     end time when several teams must finish together. */
  start(onExpire, endAtMs) {
    this.stop();                         // make sure no old timer is running
    this.onExpire = onExpire;
    const now = Date.now();
    if (endAtMs && endAtMs > now) {
      this.endTime = endAtMs;
      this.secondsLeft = Math.ceil((endAtMs - now) / 1000);
    } else if (endAtMs) {
      this.endTime = now + 1000;         // shared clock already ran out
      this.secondsLeft = 1;
    } else {
      this.secondsLeft = this.DURATION_SECONDS;
      this.endTime = now + this.DURATION_SECONDS * 1000;
    }
    this.running = true;

    this.render();
    this.intervalId = setInterval(() => this.tick(), 250);
  },

  /* Runs 4 times a second and works out the time left from the real clock */
  tick() {
    if (!this.running) return;

    const msLeft = this.endTime - Date.now();
    this.secondsLeft = Math.max(0, Math.ceil(msLeft / 1000));
    this.render();

    if (msLeft <= 0) {
      const callback = this.onExpire;
      this.stop();
      if (typeof callback === "function") callback();
    }
  },

  /* Stop the countdown (the display keeps the last time shown) */
  stop() {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.running = false;
  },

  /* Put everything back to the starting state */
  reset() {
    this.stop();
    this.onExpire = null;
    this.secondsLeft = this.DURATION_SECONDS;
    this.render();
  },

  /* Show the time in the top bar as MM:SS */
  render() {
    const display = document.getElementById("hud-timer");
    if (!display) return;

    const minutes = Math.floor(this.secondsLeft / 60);
    const seconds = this.secondsLeft % 60;
    display.textContent =
      String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0");

    // Red + pulsing during the last minute (style is in style.css)
    const box = display.parentElement;
    const lowTime = this.secondsLeft <= this.WARNING_SECONDS && this.secondsLeft > 0;
    box.classList.toggle("warning", lowTime || (this.secondsLeft === 0 && this.running));
  }
};