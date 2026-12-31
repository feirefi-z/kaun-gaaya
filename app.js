import { isMatch } from "./match.js";

// One player hosts: their browser picks the songs, judges guesses and publishes
// the game state. Messages travel through a public MQTT relay, so it works
// across any networks that allow an outgoing WebSocket.
// ponytail: one free public broker with no login, on port 8084. Anyone who knows
// a room code could spoof messages, and the room dies if the host leaves. Move
// to a relay you own if either bites.

const BROKER = "wss://broker.emqx.io:8084/mqtt";
const ROUND_MS = 30000;
const REVEAL_MS = 7000;
const ROUNDS = 10;
const STATE = (code) => `kaun-gaaya/${code}/state`; // host -> everyone, retained
const INBOX = (code) => `kaun-gaaya/${code}/host`; // everyone -> host
const SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";

// Current Bollywood and Punjabi voices, plus chart English acts.
const ARTISTS = [
  "Arijit Singh", "Shreya Ghoshal", "Jubin Nautiyal", "Vishal Mishra", "Sachet Tandon", "Darshan Raval", "B Praak",
  "Neha Kakkar", "Badshah", "Yo Yo Honey Singh", "Diljit Dosanjh", "Karan Aujla", "AP Dhillon", "Atif Aslam",
  "Armaan Malik", "Sunidhi Chauhan", "Shilpa Rao", "Jonita Gandhi", "Anirudh Ravichander", "Sid Sriram",
  "Mohit Chauhan", "Sonu Nigam", "Asees Kaur", "Dhvani Bhanushali", "Guru Randhawa", "Stebin Ben", "Amit Trivedi",
  "Vishal Dadlani", "Benny Dayal", "Nikhita Gandhi", "Anuv Jain", "Jasleen Royal", "Faheem Abdullah",
  "Taylor Swift", "Ed Sheeran", "The Weeknd", "Dua Lipa", "Justin Bieber", "Billie Eilish", "Ariana Grande",
  "Bruno Mars", "Coldplay", "Imagine Dragons", "Drake", "Post Malone", "Harry Styles", "Olivia Rodrigo",
  "Sabrina Carpenter", "Shawn Mendes", "Maroon 5", "Rihanna", "Eminem", "Adele", "Lady Gaga", "Charlie Puth",
  "Selena Gomez", "One Direction", "Doja Cat", "SZA", "Kendrick Lamar", "Travis Scott",
];
const SINCE = "2016"; // only songs released from this year on

const app = document.getElementById("app");
const audio = document.getElementById("audio");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pick = (list) => list[Math.floor(Math.random() * list.length)];

let client; // our connection to the relay
let isHost = false;
let room = "";
let myId = Math.random().toString(36).slice(2, 10);
let game = null; // latest state, as the host sent it
let shown = ""; // which screen is built, so typing is not wiped by updates
let notice = "";

// ---------- host ----------

const used = new Set();
let song = null;
let clock = 0;

function send() {
  const state = { ...game, left: game.endsAt - Date.now() };
  client.publish(STATE(room), JSON.stringify(state), { retain: true, qos: 1 });
  show(state);
}

async function pickSong() {
  for (let tries = 0; tries < 8; tries++) {
    const artist = pick(ARTISTS);
    try {
      const url = `https://itunes.apple.com/search?term=${encodeURIComponent(artist)}&country=IN&media=music&entity=song&limit=60`;
      const { results } = await (await fetch(url)).json();
      const key = artist.toLowerCase();
      // The search lists an artist's best-known songs first, so the top of it is the hits.
      const fits = results
        .filter((t) => t.previewUrl && t.artistName.toLowerCase().includes(key) && !used.has(t.trackId))
        .filter((t) => t.releaseDate >= SINCE && !/karaoke|instrumental|lo-?fi|remix|slowed/i.test(t.trackName))
        .slice(0, 25);
      if (!fits.length) continue;
      const t = pick(fits);
      used.add(t.trackId);
      return { title: t.trackName, artist: t.artistName, art: t.artworkUrl100, url: t.previewUrl };
    } catch {
      // network hiccup: try another artist
    }
  }
  return null;
}

async function startRound() {
  game.phase = "loading";
  game.reveal = null;
  game.feed = [];
  send();
  song = await pickSong();
  if (!song) {
    game.phase = "lobby";
    game.error = "Could not load a song. Check the host's internet and start again.";
    return send();
  }
  game.error = "";
  game.round++;
  game.phase = "playing";
  game.url = song.url;
  game.endsAt = Date.now() + ROUND_MS;
  send();
  clock = setTimeout(() => endRound(null), ROUND_MS);
}

function endRound(winner) {
  clearTimeout(clock);
  game.phase = "reveal";
  game.reveal = { title: song.title, artist: song.artist, art: song.art, winner };
  send();
  clock = setTimeout(() => {
    if (game.round >= ROUNDS) {
      game.phase = "over";
      send();
    } else startRound();
  }, REVEAL_MS);
}

function startGame() {
  for (const p of game.players) p.score = 0;
  game.round = 0;
  startRound();
}

// The host's own guesses come through here too, so arrival order is the order.
function onGuess(id, text) {
  const player = game.players.find((p) => p.id === id);
  if (!player || game.phase !== "playing" || typeof text !== "string") return;
  text = text.trim().slice(0, 60);
  if (!text) return;
  if (isMatch(text, song.artist)) {
    player.score++;
    return endRound(player.name);
  }
  game.feed = [...game.feed.slice(-4), `${player.name}: ${text}`];
  send();
}

const parse = (payload) => {
  try {
    return JSON.parse(payload.toString());
  } catch {
    return null;
  }
};

function hostRoom(name) {
  isHost = true;
  room = Array.from({ length: 4 }, () => pick("ABCDEFGHJKLMNPQRSTUVWXYZ")).join("");
  // If this tab dies, the relay tells everyone the room has closed.
  client = mqtt.connect(BROKER, { will: { topic: STATE(room), payload: JSON.stringify({ phase: "closed" }), retain: true, qos: 1 } });
  const giveUp = setTimeout(() => game || fail("Could not reach the game relay. Check your internet and try again."), 10000);
  client.on("connect", () => {
    client.subscribe(INBOX(room), { qos: 1 });
    if (game) return send(); // reconnected mid-game
    clearTimeout(giveUp);
    game = { code: room, phase: "lobby", players: [{ id: myId, name, score: 0 }], round: 0, total: ROUNDS, url: "", endsAt: 0, reveal: null, feed: [], error: "" };
    history.replaceState(null, "", `?room=${room}`);
    send();
  });
  client.on("message", (_, payload) => {
    const msg = parse(payload);
    if (!msg || typeof msg.id !== "string") return;
    if (msg.type === "join") {
      if (!game.players.some((p) => p.id === msg.id)) {
        game.players.push({ id: msg.id, name: String(msg.name || "Player").trim().slice(0, 16) || "Player", score: 0 });
      }
      send();
    } else if (msg.type === "guess") onGuess(msg.id, msg.text);
    else if (msg.type === "leave") {
      game.players = game.players.filter((p) => p.id !== msg.id);
      send();
    }
  });
}

// ---------- guest ----------

let lastJoin = 0;
function askToJoin(name) {
  if (Date.now() - lastJoin < 2000) return;
  lastJoin = Date.now();
  client.publish(INBOX(room), JSON.stringify({ type: "join", id: myId, name }), { qos: 1 });
}

function joinRoom(name, code) {
  isHost = false;
  room = code;
  client = mqtt.connect(BROKER, { will: { topic: INBOX(room), payload: JSON.stringify({ type: "leave", id: myId }), qos: 1 } });
  let found = false;
  const giveUp = setTimeout(() => {
    if (found) return;
    fail(client.connected ? `No room with the code ${code}. Check the code with the host.` : "Could not reach the game relay. Try another Wi-Fi or mobile data.");
  }, 10000);
  // Keep knocking until the host lists us: a host whose phone is on another
  // app cannot answer until they come back to the game.
  const knock = setInterval(() => {
    if (!client || game) return clearInterval(knock);
    if (client.connected) askToJoin(name);
  }, 2500);
  client.on("connect", () => {
    client.subscribe(STATE(room), { qos: 1 });
    lastJoin = 0;
    askToJoin(name);
  });
  client.on("message", (_, payload) => {
    const state = parse(payload);
    if (!state) return;
    if (state.phase === "closed") return found ? fail("The host left, so the room has closed.") : undefined;
    found = true;
    if (!state.players.some((p) => p.id === myId)) {
      game = null;
      app.innerHTML = `<h1>Kaun Gaaya?</h1><p role="status">Found room ${esc(code)}. Waiting for the host to let you in…</p><p class="muted small">If this stays, ask the host to open the game on their screen. A host who switched to another app cannot answer.</p>`;
      return askToJoin(name);
    }
    show(state);
  });
}

function fail(message) {
  client?.end(true);
  client = game = null;
  shown = "";
  audio.pause();
  notice = message;
  home();
}

// ---------- screens ----------

function home() {
  shown = "home";
  const code = (new URLSearchParams(location.search).get("room") || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
  app.innerHTML = `
    <h1>Kaun Gaaya?</h1>
    <p class="muted">A hit song plays, new Bollywood or English pop. First to name the artist gets the point.</p>
    ${notice ? `<p class="error" role="alert">${esc(notice)}</p>` : ""}
    <form class="card" id="enter">
      <label for="name">Your name</label>
      <input id="name" maxlength="16" required autocomplete="nickname" value="${esc(localStorage.getItem("kg-name") || "")}" />
      <label for="code">Room code <span class="muted small">(leave empty to start a new room)</span></label>
      <input id="code" maxlength="4" autocapitalize="characters" autocomplete="off" value="${esc(code)}" />
      <button>${code ? "Join room" : "Play"}</button>
    </form>
    <p class="muted small">Song clips are 30-second previews from Apple Music.</p>`;
  const codeBox = document.getElementById("code");
  codeBox.oninput = () => (document.querySelector("#enter button").textContent = codeBox.value.trim() ? "Join room" : "Play");
  document.getElementById("enter").onsubmit = (e) => {
    e.preventDefault();
    const name = document.getElementById("name").value.trim().slice(0, 16);
    const code = codeBox.value.toUpperCase().replace(/[^A-Z]/g, "");
    if (!name) return;
    try {
      localStorage.setItem("kg-name", name);
    } catch {
      // storage blocked: the name is just not remembered
    }
    // Playing silence inside this tap is what lets songs start on their own later.
    audio.src = SILENCE;
    audio.play().catch(() => {});
    notice = "";
    app.innerHTML = `<h1>Kaun Gaaya?</h1><p class="muted" role="status">Connecting…</p>`;
    if (code) joinRoom(name, code);
    else hostRoom(name);
  };
}

const scores = (state) =>
  `<ol class="scores">${[...state.players]
    .sort((a, b) => b.score - a.score)
    .map((p) => `<li class="${p.id === myId ? "me" : ""}"><span>${esc(p.name)}</span><b>${p.score}</b></li>`)
    .join("")}</ol>`;

function show(state) {
  if (!isHost) game = state;
  const host = isHost;
  const key = `${state.phase}-${state.round}`;

  if (state.phase === "playing" && audio.dataset.url !== state.url) {
    audio.dataset.url = audio.src = state.url;
    audio.play().catch(() => document.getElementById("unmute")?.removeAttribute("hidden"));
  }
  if (state.phase === "lobby" || state.phase === "over" || state.phase === "loading") audio.pause();

  if (key !== shown) {
    shown = key;
    const head = `<p class="muted small">Room ${esc(state.code)} · Round ${Math.max(state.round, 1)} of ${state.total}</p>`;
    if (state.phase === "lobby") {
      const link = `${location.origin}${location.pathname}?room=${state.code}`;
      app.innerHTML = `
        <h2>Room code</h2>
        <div class="card">
          <p class="code">${esc(state.code)}</p>
          <button class="ghost" id="copy">Copy invite link</button>
          <p class="muted small">Friends open the link, or type the code on the home page.</p>
        </div>
        <div class="card"><h2>Players</h2><div id="scores"></div></div>
        <p class="error" id="error" role="alert"></p>
        ${host ? `<button id="start">Start game</button><p class="muted small">Keep this page open on your screen. Friends cannot join while you are in another app.</p>` : `<p class="muted" role="status">Waiting for the host to start…</p>`}`;
      document.getElementById("copy").onclick = (e) =>
        navigator.clipboard?.writeText(link).then(() => (e.target.textContent = "Link copied"), () => prompt("Copy this link", link)) ?? prompt("Copy this link", link);
      if (host) document.getElementById("start").onclick = startGame;
    } else if (state.phase === "loading") {
      app.innerHTML = `${head}<div class="card"><p role="status">Picking the next song…</p></div><div class="card" id="scores"></div>`;
    } else if (state.phase === "playing") {
      app.innerHTML = `${head}
        <div class="card">
          <div class="disc" aria-hidden="true"></div>
          <div class="bar"><i style="animation-duration:${Math.max(state.left, 0)}ms"></i></div>
          <button class="ghost" id="unmute" hidden>Tap to hear the song</button>
          <form class="row" id="guess">
            <input id="text" maxlength="60" placeholder="Who is the artist?" aria-label="Your guess" autocomplete="off" autocapitalize="words" />
            <button>Guess</button>
          </form>
          <ul class="feed" id="feed" aria-live="polite"></ul>
        </div>
        <div class="card" id="scores"></div>`;
      document.getElementById("unmute").onclick = (e) => audio.play().then(() => (e.target.hidden = true));
      const box = document.getElementById("text");
      box.focus();
      document.getElementById("guess").onsubmit = (e) => {
        e.preventDefault();
        if (host) onGuess(myId, box.value);
        else client.publish(INBOX(room), JSON.stringify({ type: "guess", id: myId, text: box.value }), { qos: 1 });
        box.value = "";
      };
    } else if (state.phase === "reveal") {
      const r = state.reveal;
      app.innerHTML = `${head}
        <div class="card" role="status">
          <p class="winner">${r.winner ? `${esc(r.winner)} got it!` : "Nobody got it."}</p>
          <div class="reveal">
            <img src="${esc(r.art)}" alt="" />
            <div><h2>${esc(r.artist)}</h2><p class="muted">${esc(r.title)}</p></div>
          </div>
        </div>
        <div class="card" id="scores"></div>`;
    } else {
      const top = Math.max(...state.players.map((p) => p.score));
      const champs = state.players.filter((p) => p.score === top).map((p) => p.name);
      app.innerHTML = `
        <h1>${top ? `${esc(champs.join(" & "))} ${champs.length > 1 ? "win" : "wins"}!` : "No points scored"}</h1>
        <div class="card" id="scores"></div>
        ${host ? `<button id="again">Play again</button>` : `<p class="muted" role="status">Waiting for the host…</p>`}`;
      if (host) document.getElementById("again").onclick = startGame;
    }
  }

  const list = document.getElementById("scores");
  if (list) list.innerHTML = scores(state);
  const feed = document.getElementById("feed");
  if (feed) feed.innerHTML = state.feed.map((line) => `<li>${esc(line)}</li>`).join("");
  const error = document.getElementById("error");
  if (error) error.textContent = state.error || "";
}

home();
