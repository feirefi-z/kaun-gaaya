import { artistsOf, whoMatches } from "./match.js?v=5";

// One player hosts: their browser picks the songs, judges guesses and publishes
// the game state. Messages travel through a public MQTT relay, so it works
// across any networks that allow an outgoing WebSocket.
// ponytail: one free public broker with no login, on port 8084. Anyone who knows
// a room code could spoof messages. Move to a relay you own if that bites.

const BROKER = "wss://broker.emqx.io:8084/mqtt";
const STATE = (code) => `kaun-gaaya/${code}/state`; // host -> everyone, retained
const INBOX = (code) => `kaun-gaaya/${code}/host`; // everyone -> host
const REVEAL_MS = 7000;
const HOST_GRACE_MS = 60000; // how long guests wait for a host who dropped
const GUESS_GAP_MS = 700; // stops someone machine-gunning names
const SINCE = "2016"; // only songs released from this year on
const SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
const MIXES = { both: "Bollywood + English", hindi: "Bollywood only", english: "English only" };

const ARTISTS = {
  hindi: [
    "Arijit Singh", "Shreya Ghoshal", "Jubin Nautiyal", "Vishal Mishra", "Sachet Tandon", "Darshan Raval", "B Praak",
    "Neha Kakkar", "Badshah", "Yo Yo Honey Singh", "Diljit Dosanjh", "Karan Aujla", "AP Dhillon", "Atif Aslam",
    "Armaan Malik", "Sunidhi Chauhan", "Shilpa Rao", "Jonita Gandhi", "Anirudh Ravichander", "Sid Sriram",
    "Mohit Chauhan", "Sonu Nigam", "Asees Kaur", "Dhvani Bhanushali", "Guru Randhawa", "Stebin Ben", "Amit Trivedi",
    "Vishal Dadlani", "Benny Dayal", "Nikhita Gandhi", "Anuv Jain", "Jasleen Royal", "Faheem Abdullah",
  ],
  english: [
    "Taylor Swift", "Ed Sheeran", "The Weeknd", "Dua Lipa", "Justin Bieber", "Billie Eilish", "Ariana Grande",
    "Bruno Mars", "Coldplay", "Imagine Dragons", "Drake", "Post Malone", "Harry Styles", "Olivia Rodrigo",
    "Sabrina Carpenter", "Shawn Mendes", "Maroon 5", "Rihanna", "Eminem", "Adele", "Lady Gaga", "Charlie Puth",
    "Selena Gomez", "One Direction", "Doja Cat", "SZA", "Kendrick Lamar", "Travis Scott",
  ],
};

const app = document.getElementById("app");
const audio = document.getElementById("audio");
const toastBox = document.getElementById("toast");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const hue = (id) => [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 7);

// Storage can be blocked; the game then simply forgets across reloads.
const store = {
  get(area, key) {
    try {
      return JSON.parse(window[area].getItem(key));
    } catch {
      return null;
    }
  },
  set(area, key, value) {
    try {
      window[area].setItem(key, JSON.stringify(value));
    } catch {
      // not remembered
    }
  },
};

let client; // our connection to the relay
let isHost = false;
let room = "";
// Kept for the tab's life, so a reload comes back as the same player.
let myId = store.get("sessionStorage", "kg-id") || Math.random().toString(36).slice(2, 10);
store.set("sessionStorage", "kg-id", myId);
let game = null; // latest state
let shown = ""; // which screen is built, so typing is not wiped by updates
let notice = "";
let deadline = 0; // local time the current clip ends
let known = null; // player ids seen so far, for "joined" toasts

function toast(text) {
  toastBox.textContent = text;
  toastBox.classList.add("on");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => toastBox.classList.remove("on"), 2600);
}

const parse = (payload) => {
  try {
    return JSON.parse(payload.toString());
  } catch {
    return null;
  }
};

// ---------- host ----------

const used = new Set();
const searches = new Map(); // artist -> tracks, so each artist is fetched once
const lastGuess = new Map();
let song = null;
let clock = 0;
let endsAt = 0;

function send() {
  const state = { ...game, left: Math.max(0, endsAt - Date.now()) };
  store.set("sessionStorage", "kg-host", { game, id: myId });
  if (client?.connected) client.publish(STATE(room), JSON.stringify(state), { retain: true, qos: 1 });
  show(state);
}

async function tracksBy(artist) {
  if (searches.has(artist)) return searches.get(artist);
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(artist)}&country=IN&media=music&entity=song&limit=60`;
  const { results } = await (await fetch(url)).json();
  const key = artist.toLowerCase();
  // The search lists an artist's best-known songs first, so the top of it is the hits.
  const tracks = results
    .filter((t) => t.previewUrl && t.artistName.toLowerCase().includes(key))
    .filter((t) => t.releaseDate >= SINCE && !/karaoke|instrumental|lo-?fi|remix|slowed|reverb|cover/i.test(t.trackName))
    .slice(0, 25);
  searches.set(artist, tracks);
  return tracks;
}

async function pickSong(mix) {
  const pool = mix === "both" ? [...ARTISTS.hindi, ...ARTISTS.english] : ARTISTS[mix];
  for (let tries = 0; tries < 8; tries++) {
    try {
      const fresh = (await tracksBy(pick(pool))).filter((t) => !used.has(t.trackId));
      if (!fresh.length) continue;
      const t = pick(fresh);
      used.add(t.trackId);
      // Guests named only in the title, "Song (feat. SZA)", are credited artists too.
      const guests = t.trackName.match(/\((?:feat|ft|with)\.? ([^)]+)\)/i)?.[1];
      const artist = guests && !t.artistName.includes(guests) ? `${t.artistName}, ${guests}` : t.artistName;
      return { title: t.trackName, artist, art: t.artworkUrl100.replace("100x100", "300x300"), url: t.previewUrl };
    } catch {
      await new Promise((done) => setTimeout(done, 600)); // network hiccup: try another artist
    }
  }
  return null;
}

async function startRound() {
  if (game.phase === "loading" || game.phase === "playing") return;
  clearTimeout(clock);
  game.phase = "loading";
  game.reveal = null;
  game.feed = [];
  send();
  song = await pickSong(game.settings.mix);
  if (!song) {
    game.phase = "lobby";
    game.error = "Could not load a song. Check the host's internet and press continue.";
    return send();
  }
  game.error = "";
  game.round++;
  game.phase = "playing";
  game.url = song.url;
  game.credits = artistsOf(song.artist).length;
  endsAt = Date.now() + game.settings.secs * 1000;
  send();
  clock = setTimeout(() => endRound(null, null), game.settings.secs * 1000);
}

function endRound(winner, matched) {
  clearTimeout(clock);
  game.phase = "reveal";
  game.reveal = { title: song.title, artist: song.artist, art: song.art, winner: winner?.name ?? null, winnerId: winner?.id ?? null, matched };
  send();
  clock = setTimeout(() => {
    if (game.round >= game.settings.rounds) {
      game.phase = "over";
      send();
    } else startRound();
  }, REVEAL_MS);
}

function startGame() {
  for (const p of game.players) p.score = 0;
  game.round = 0;
  game.phase = "lobby";
  startRound();
}

// The host's own guesses come through here too, so arrival order is the order.
function onGuess(id, text) {
  const player = game.players.find((p) => p.id === id);
  if (!player || game.phase !== "playing" || typeof text !== "string") return;
  text = text.trim().slice(0, 60);
  if (!text || Date.now() - (lastGuess.get(id) || 0) < GUESS_GAP_MS) return;
  lastGuess.set(id, Date.now());
  const matched = whoMatches(text, song.artist);
  if (matched) {
    player.score++;
    return endRound(player, matched);
  }
  game.feed = [...game.feed.slice(-5), { id, name: player.name, text }];
  send();
}

function onMessage(msg) {
  if (!msg || typeof msg.id !== "string") return;
  const player = game.players.find((p) => p.id === msg.id);
  if (msg.type === "join") {
    if (player) player.away = false;
    else game.players.push({ id: msg.id, name: String(msg.name || "Player").trim().slice(0, 16) || "Player", score: 0 });
    send();
  } else if (msg.type === "guess") onGuess(msg.id, msg.text);
  else if (msg.type === "leave" && player) {
    // Mid-game leavers keep their score in case they come back.
    if (game.phase === "lobby" && !game.round) game.players = game.players.filter((p) => p !== player);
    else player.away = true;
    send();
  }
}

function hostRoom(name, saved) {
  isHost = true;
  room = saved?.code ?? Array.from({ length: 4 }, () => pick("ABCDEFGHJKLMNPQRSTUVWXYZ")).join("");
  // If this tab dies, the relay tells everyone the host has dropped.
  client = mqtt.connect(BROKER, { will: { topic: STATE(room), payload: JSON.stringify({ phase: "closed" }), retain: true, qos: 1 } });
  const giveUp = setTimeout(() => game || fail("Could not reach the game relay. Check your internet and try again."), 10000);
  client.on("connect", () => {
    client.subscribe(INBOX(room), { qos: 1 });
    if (!game) {
      clearTimeout(giveUp);
      // A reloaded host picks the game up between rounds, scores intact.
      game = saved
        ? { ...saved, phase: saved.phase === "over" ? "over" : "lobby", reveal: null, feed: [], error: "" }
        : { code: room, phase: "lobby", players: [{ id: myId, name, score: 0 }], round: 0, settings: { mix: "both", rounds: 10, secs: 30 }, url: "", credits: 1, reveal: null, feed: [], error: "" };
      history.replaceState(null, "", `?room=${room}`);
    }
    send(); // also re-announces the room after a reconnect
  });
  client.on("message", (_, payload) => onMessage(parse(payload)));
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
  history.replaceState(null, "", `?room=${room}`);
  client = mqtt.connect(BROKER, { will: { topic: INBOX(room), payload: JSON.stringify({ type: "leave", id: myId }), qos: 1 } });
  let found = false;
  let hostGone = 0;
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
    if (state.phase === "closed") {
      if (!found || hostGone) return;
      // Give a host who reloaded or lost signal a minute to come back.
      audio.pause();
      toast("Host disconnected. Waiting for them to come back…");
      hostGone = setTimeout(() => fail("The host left, so the room has closed."), HOST_GRACE_MS);
      return;
    }
    found = true;
    clearTimeout(hostGone);
    hostGone = 0;
    if (!state.players.some((p) => p.id === myId && !p.away)) {
      if (!game) {
        app.innerHTML = `<div class="hero"><h1>Kaun Gaaya?</h1></div><div class="card"><p role="status"><b>Found room ${esc(code)}.</b> Waiting for the host to let you in…</p><p class="muted small">If this stays, ask the host to open the game on their screen. A host who switched to another app cannot answer.</p></div>`;
      }
      return askToJoin(name);
    }
    show(state);
  });
}

function fail(message) {
  client?.end(true);
  client = game = known = null;
  shown = "";
  audio.pause();
  notice = message;
  home();
}

// ---------- screens ----------

function home() {
  shown = "home";
  const code = (new URLSearchParams(location.search).get("room") || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
  const saved = store.get("sessionStorage", "kg-host");
  const mine = saved && saved.id === myId && saved.game.code === code ? saved.game : null; // our own room, after a reload
  const label = (c) => (mine && c === code ? "Resume your room" : c ? "Join room" : "Create a room");
  app.innerHTML = `
    <div class="hero">
      <div class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>
      <h1>Kaun Gaaya?</h1>
      <p>A hit song plays. First to name the artist takes the point.</p>
    </div>
    ${notice ? `<p class="error card" role="alert">${esc(notice)}</p>` : ""}
    <form class="card" id="enter">
      <label for="name">Your name</label>
      <input id="name" maxlength="16" required autocomplete="nickname" value="${esc(store.get("localStorage", "kg-name") || "")}" />
      <label for="code">Room code <span class="muted small">· leave empty to start a new room</span></label>
      <input id="code" class="codebox" maxlength="4" autocapitalize="characters" autocomplete="off" placeholder="ABCD" value="${esc(code)}" />
      <button class="big">${label(code)}</button>
    </form>
    <ol class="steps muted small">
      <li>One person creates a room and shares the link.</li>
      <li>Everyone hears the same clip: new Bollywood, English pop, or both.</li>
      <li>Type any artist on the song. Typos are forgiven.</li>
    </ol>
    <p class="muted small center">Clips are 30-second previews from Apple Music.</p>`;
  const codeBox = document.getElementById("code");
  const clean = () => codeBox.value.toUpperCase().replace(/[^A-Z]/g, "");
  codeBox.oninput = () => (document.querySelector("#enter button").textContent = label(clean()));
  document.getElementById("enter").onsubmit = (e) => {
    e.preventDefault();
    const name = document.getElementById("name").value.trim().slice(0, 16);
    const wanted = clean();
    if (!name) return;
    store.set("localStorage", "kg-name", name);
    // Playing silence inside this tap is what lets songs start on their own later.
    audio.src = SILENCE;
    audio.play().catch(() => {});
    notice = "";
    app.innerHTML = `<div class="hero"><h1>Kaun Gaaya?</h1></div><p class="muted center" role="status">Connecting…</p>`;
    if (mine && wanted === code) hostRoom(name, mine);
    else if (wanted) joinRoom(name, wanted);
    else hostRoom(name);
  };
}

const face = (p) => `<span class="face" style="--h:${hue(p.id)}" aria-hidden="true">${esc(p.name[0].toUpperCase())}</span>`;

const scores = (state) =>
  `<ol class="scores">${[...state.players]
    .sort((a, b) => b.score - a.score)
    .map(
      (p, i) =>
        `<li class="${p.id === myId ? "me" : ""} ${p.away ? "away" : ""}"><span class="rank">${i + 1}</span>${face(p)}<span class="who">${esc(p.name)}${p.id === myId ? ' <em>you</em>' : ""}${p.away ? " <em>away</em>" : ""}</span><b>${p.score}</b></li>`,
    )
    .join("")}</ol>`;

const option = (value, text, current) => `<option value="${value}" ${String(value) === String(current) ? "selected" : ""}>${text}</option>`;

function show(state) {
  if (!isHost) game = state;
  const host = isHost;
  const set = state.settings;
  const key = `${state.phase}-${state.round}`;

  if (known) for (const p of state.players) if (!known.has(p.id) && p.id !== myId) toast(`${p.name} joined`);
  known = new Set(state.players.map((p) => p.id));

  if (state.phase === "playing") {
    deadline = Date.now() + state.left;
    if (audio.dataset.url !== state.url) {
      audio.dataset.url = audio.src = state.url;
      audio.play().catch(() => document.getElementById("unmute")?.removeAttribute("hidden"));
    }
  } else if (state.phase !== "reveal") audio.pause();

  if (key !== shown) {
    shown = key;
    const dots = Array.from({ length: set.rounds }, (_, i) => `<i class="${i < state.round - 1 ? "done" : i === state.round - 1 ? "cur" : ""}"></i>`).join("");
    const head = `<header class="top"><span class="chip">Room ${esc(state.code)}</span><span class="muted small">Song ${Math.max(state.round, 1)} of ${set.rounds}</span></header><div class="dots" aria-hidden="true">${dots}</div>`;
    if (state.phase === "lobby") {
      const link = `${location.origin}${location.pathname}?room=${state.code}`;
      const resumable = state.round > 0 && state.round < set.rounds;
      app.innerHTML = `
        <div class="card center">
          <p class="muted small">Room code</p>
          <p class="code">${esc(state.code)}</p>
          <button class="ghost" id="copy">Copy invite link</button>
        </div>
        <div class="card">
          <h2>Game</h2>
          ${
            host
              ? `<div class="settings">
                  <label>Songs<select id="mix">${Object.entries(MIXES).map(([v, t]) => option(v, t, set.mix)).join("")}</select></label>
                  <label>How many<select id="rounds">${[5, 10, 15, 20].map((n) => option(n, `${n} songs`, set.rounds)).join("")}</select></label>
                  <label>Clip length<select id="secs">${[10, 15, 20, 30].map((n) => option(n, `${n} seconds`, set.secs)).join("")}</select></label>
                </div>`
              : `<p id="rules" class="muted"></p>`
          }
        </div>
        <div class="card"><h2>Players <span class="muted small" id="count"></span></h2><div id="scores"></div></div>
        <p class="error" id="error" role="alert"></p>
        ${
          host
            ? `${resumable ? `<button class="big" id="resume">Continue from song ${state.round + 1}</button>` : ""}
               <button class="${resumable ? "ghost" : "big"}" id="start">${resumable ? "Restart from zero" : "Start game"}</button>
               <p class="muted small center">Keep this page open on your screen. Friends cannot join while you are in another app.</p>`
            : `<p class="muted center" role="status">Waiting for the host to start…</p>`
        }`;
      document.getElementById("copy").onclick = (e) =>
        navigator.clipboard?.writeText(link).then(() => (e.target.textContent = "Link copied"), () => prompt("Copy this link", link)) ?? prompt("Copy this link", link);
      if (host) {
        document.getElementById("start").onclick = startGame;
        if (resumable) document.getElementById("resume").onclick = startRound;
        for (const id of ["mix", "rounds", "secs"]) {
          document.getElementById(id).onchange = (e) => {
            game.settings[id] = id === "mix" ? e.target.value : Number(e.target.value);
            send();
          };
        }
      }
    } else if (state.phase === "loading") {
      app.innerHTML = `${head}<div class="card center stage"><div class="eq slow" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div><p role="status">Picking the next song…</p></div><div class="card" id="scores"></div>`;
    } else if (state.phase === "playing") {
      app.innerHTML = `${head}
        <div class="card stage">
          <div class="now">
            <div class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>
            <div class="count" id="count" aria-hidden="true"></div>
          </div>
          <div class="bar"><i id="bar"></i></div>
          <p class="muted small center">${state.credits > 1 ? `${state.credits} artists are credited on this song. Naming any one wins.` : "Who is singing?"}</p>
          <button class="ghost" id="unmute" hidden>Tap to hear the song</button>
          <form class="row" id="guess">
            <input id="text" maxlength="60" placeholder="Type the artist" aria-label="Your guess" autocomplete="off" autocapitalize="words" enterkeyhint="send" />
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
        if (!box.value.trim()) return;
        if (host) onGuess(myId, box.value);
        else client.publish(INBOX(room), JSON.stringify({ type: "guess", id: myId, text: box.value }), { qos: 1 });
        box.value = "";
      };
    } else if (state.phase === "reveal") {
      const r = state.reveal;
      const names = artistsOf(r.artist).map((a) => `<span class="${a === r.matched ? "hit" : ""}">${esc(a)}</span>`).join("");
      app.innerHTML = `${head}
        <div class="card stage reveal ${r.winnerId === myId ? "won" : ""}" role="status">
          <p class="verdict">${r.winner ? (r.winnerId === myId ? "You got it!" : `${esc(r.winner)} got it!`) : "Nobody got it"}</p>
          <img src="${esc(r.art)}" alt="" />
          <h2>${esc(r.title)}</h2>
          <p class="names">${names}</p>
        </div>
        <div class="card" id="scores"></div>`;
    } else {
      const ranked = [...state.players].sort((a, b) => b.score - a.score);
      const top = ranked[0].score;
      const champs = ranked.filter((p) => p.score === top);
      app.innerHTML = `
        <div class="hero">
          <p class="muted small">Game over</p>
          <h1>${top ? `${esc(champs.map((p) => p.name).join(" & "))} ${champs.length > 1 ? "win" : "wins"}!` : "No points scored"}</h1>
          ${top ? `<p>${top} of ${set.rounds} songs</p>` : ""}
        </div>
        <div class="card" id="scores"></div>
        ${host ? `<button class="big" id="again">Play again</button>` : `<p class="muted center" role="status">Waiting for the host…</p>`}`;
      if (host) document.getElementById("again").onclick = startGame;
    }
  }

  const list = document.getElementById("scores");
  if (list) list.innerHTML = scores(state);
  const feed = document.getElementById("feed");
  if (feed) feed.innerHTML = state.feed.map((f) => `<li class="${f.id === myId ? "mine" : ""}"><b>${esc(f.name)}</b> ${esc(f.text)}</li>`).join("");
  const error = document.getElementById("error");
  if (error) error.textContent = state.error || "";
  const rules = document.getElementById("rules");
  if (rules) rules.textContent = `${MIXES[set.mix]} · ${set.rounds} songs · ${set.secs} seconds each`;
  if (state.phase === "lobby") document.getElementById("count").textContent = `· ${state.players.length}`;
}

// The countdown runs on each player's own clock, from the time left the host sent.
setInterval(() => {
  if (game?.phase !== "playing") return;
  const left = Math.max(0, deadline - Date.now());
  const count = document.getElementById("count");
  const bar = document.getElementById("bar");
  if (count) count.textContent = Math.ceil(left / 1000);
  if (bar) bar.style.transform = `scaleX(${left / (game.settings.secs * 1000)})`;
}, 200);

// A phone that comes back from another app re-announces itself straight away.
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !client || !game) return;
  if (!client.connected) client.reconnect();
  else if (isHost) send();
});

home();
