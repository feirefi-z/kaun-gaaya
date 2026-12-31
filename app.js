import { isMatch } from "./match.js";

// One player hosts: their browser picks the songs, judges guesses and sends
// everyone the game state. Everyone else connects straight to the host.
// ponytail: browser-to-browser through the free public PeerJS broker. The room
// dies if the host leaves and some strict networks cannot connect; move to a
// small relay server (e.g. a Cloudflare Worker) if that bites.

const ROUND_MS = 30000;
const REVEAL_MS = 7000;
const ROUNDS = 10;
const ROOM = (code) => `kaun-gaaya-room-${code}`;
const SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";

const ARTISTS = [
  "Arijit Singh", "Shreya Ghoshal", "Sonu Nigam", "Atif Aslam", "KK", "Kishore Kumar", "Lata Mangeshkar",
  "Mohammed Rafi", "Asha Bhosle", "Udit Narayan", "Alka Yagnik", "Kumar Sanu", "A.R. Rahman", "Sunidhi Chauhan",
  "Mohit Chauhan", "Shaan", "Neha Kakkar", "Badshah", "Yo Yo Honey Singh", "Jubin Nautiyal", "Armaan Malik",
  "Diljit Dosanjh", "Sukhwinder Singh", "Rahat Fateh Ali Khan", "Shankar Mahadevan", "Vishal Dadlani",
  "Amit Trivedi", "Darshan Raval", "B Praak", "Papon", "Lucky Ali", "Abhijeet", "Mika Singh", "Kailash Kher",
  "Benny Dayal", "Neeti Mohan", "Tulsi Kumar", "Himesh Reshammiya", "Adnan Sami", "Javed Ali",
];

const app = document.getElementById("app");
const audio = document.getElementById("audio");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pick = (list) => list[Math.floor(Math.random() * list.length)];

let peer; // our PeerJS connection
let hostLink; // guest only: connection to the host
let myId = "host";
let game = null; // latest state, as the host sent it
let shown = ""; // which screen is built, so typing is not wiped by updates
let notice = "";

// ---------- host ----------

const guests = new Map();
const used = new Set();
let song = null;
let clock = 0;

function send() {
  const state = { ...game, left: game.endsAt - Date.now() };
  for (const link of guests.values()) if (link.open) link.send({ type: "state", state });
  show(state);
}

async function pickSong() {
  for (let tries = 0; tries < 8; tries++) {
    const artist = pick(ARTISTS);
    try {
      const url = `https://itunes.apple.com/search?term=${encodeURIComponent(artist)}&country=IN&media=music&entity=song&limit=60`;
      const { results } = await (await fetch(url)).json();
      const key = artist.toLowerCase();
      const fits = results.filter((t) => t.previewUrl && t.artistName.toLowerCase().includes(key) && !used.has(t.trackId));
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

function hostRoom(name) {
  const code = Array.from({ length: 4 }, () => pick("ABCDEFGHJKLMNPQRSTUVWXYZ")).join("");
  peer = new Peer(ROOM(code));
  peer.on("open", () => {
    game = { code, phase: "lobby", players: [{ id: "host", name, score: 0 }], round: 0, total: ROUNDS, url: "", endsAt: 0, reveal: null, feed: [], error: "" };
    history.replaceState(null, "", `?room=${code}`);
    send();
  });
  peer.on("connection", (link) => {
    link.on("data", (msg) => {
      if (msg?.type === "join" && !guests.has(link.peer)) {
        guests.set(link.peer, link);
        game.players.push({ id: link.peer, name: String(msg.name || "Player").trim().slice(0, 16) || "Player", score: 0 });
        send();
      } else if (msg?.type === "guess") onGuess(link.peer, msg.text);
    });
    link.on("close", () => {
      guests.delete(link.peer);
      game.players = game.players.filter((p) => p.id !== link.peer);
      send();
    });
  });
  peer.on("error", (e) => (e.type === "unavailable-id" ? hostRoom(name) : fail("Connection problem: " + e.type)));
  peer.on("disconnected", () => peer.reconnect());
}

// ---------- guest ----------

function joinRoom(name, code) {
  peer = new Peer();
  peer.on("open", (id) => {
    myId = id;
    hostLink = peer.connect(ROOM(code), { reliable: true });
    hostLink.on("open", () => hostLink.send({ type: "join", name }));
    hostLink.on("data", (msg) => msg?.type === "state" && show(msg.state));
    hostLink.on("close", () => fail("The host left, so the room has closed."));
  });
  peer.on("error", (e) => fail(e.type === "peer-unavailable" ? `No room with the code ${code}.` : "Connection problem: " + e.type));
}

function fail(message) {
  peer?.destroy();
  peer = hostLink = game = null;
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
    <p class="muted">A Bollywood song plays. First to name the artist gets the point.</p>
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
    const room = codeBox.value.toUpperCase().replace(/[^A-Z]/g, "");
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
    if (room) joinRoom(name, room);
    else hostRoom(name);
  };
}

const scores = (state) =>
  `<ol class="scores">${[...state.players]
    .sort((a, b) => b.score - a.score)
    .map((p) => `<li class="${p.id === myId ? "me" : ""}"><span>${esc(p.name)}</span><b>${p.score}</b></li>`)
    .join("")}</ol>`;

function show(state) {
  game = hostLink ? state : game;
  const host = !hostLink;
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
        ${host ? `<button id="start">Start game</button>` : `<p class="muted" role="status">Waiting for the host to start…</p>`}`;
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
        if (host) onGuess("host", box.value);
        else hostLink.send({ type: "guess", text: box.value });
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
