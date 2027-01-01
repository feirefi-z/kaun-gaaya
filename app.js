import { artistsOf, cleanTitle } from "./match.js";
import { PACKS } from "./packs.js";
import { KNOCKOUT_MAX_ROUNDS, MODES, TARGETS, hintFor, judge, knockedOut, speedPoints, standings } from "./rules.js";
import { play, sound } from "./sfx.js";
import { track } from "./telemetry.js";

// One player hosts: their browser picks the songs, judges guesses and publishes
// the game state. Messages travel through a public MQTT relay, so it works
// across any networks that allow an outgoing WebSocket.
// ponytail: one free public broker with no login, on port 8084. Anyone who knows
// a room code could spoof messages, and it has no uptime promise. Move to a
// relay you own before relying on this for a big audience.

const BROKER = "wss://broker.emqx.io:8084/mqtt";
const STATE = (code) => `kaun-gaaya/${code}/state`; // host -> everyone, retained
const INBOX = (code) => `kaun-gaaya/${code}/host`; // everyone -> host
const REVEAL_MS = 7000;
const HOST_GRACE_MS = 60000; // how long guests wait for a host who dropped
const GUESS_GAP_MS = 700; // stops someone machine-gunning names
const MAX_PLAYERS = 40;
const SILENCE = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
const DEFAULTS = { mode: "race", target: "artist", packs: ["bollywood", "pop"], rounds: 10, secs: 20 };
const ASK = { artist: "Name the artist", song: "Name the song", either: "Name the artist or the song" };

const app = document.getElementById("app");
const audio = document.getElementById("audio");
const toastBox = document.getElementById("toast");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const hue = (id) => [...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 7);
const $ = (id) => document.getElementById(id);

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
// Each player holds a private key and is known to others only by its digest,
// so nobody can read an id off the scoreboard and answer as someone else.
// Kept for the tab's life, so a reload comes back as the same player.
const myKey = store.get("sessionStorage", "kg-key") || crypto.randomUUID();
store.set("sessionStorage", "kg-key", myKey);
const digest = async (text) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
const myId = await digest(myKey);
let game = null; // latest state
let shown = ""; // which screen is built, so typing is not wiped by updates
let answerShown = ""; // which answer box is built
let notice = "";
let deadline = 0; // local time the current clip ends
let known = null; // player ids seen so far, for "joined" toasts
let lastFeed = "";
let lastTick = 0;

sound.muted = store.get("localStorage", "kg-muted") === true;
audio.muted = sound.muted;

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
const searches = new Map(); // pack:artist -> tracks, so each is fetched once
const lastGuess = new Map();
let song = null;
let correct = []; // ids, in the order right answers arrived this song
let matched = ""; // what the first right answer named
let clock = 0;
let hintClock = 0;
let endsAt = 0;

function send() {
  const state = { ...game, left: Math.max(0, endsAt - Date.now()) };
  store.set("sessionStorage", "kg-host", { game, id: myId });
  if (client?.connected) client.publish(STATE(room), JSON.stringify(state), { retain: true, qos: 1 });
  show(state);
}

async function tracksBy(packKey, artist) {
  const key = `${packKey}:${artist}`;
  if (searches.has(key)) return searches.get(key);
  const pack = PACKS[packKey];
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(artist)}&country=IN&media=music&entity=song&limit=80`;
  const { results } = await (await fetch(url)).json();
  const name = artist.toLowerCase();
  // The search lists an artist's best-known songs first, so the top of it is the hits.
  const tracks = results
    .filter((t) => t.previewUrl && t.artistName.toLowerCase().includes(name))
    .filter((t) => t.releaseDate >= pack.since && (!pack.until || t.releaseDate < pack.until))
    .filter((t) => !/karaoke|instrumental|lo-?fi|remix|slowed|reverb|cover|live/i.test(t.trackName))
    .slice(0, 25);
  searches.set(key, tracks);
  return tracks;
}

async function pickSong(packs) {
  const pool = packs.flatMap((key) => PACKS[key].artists.map((artist) => [key, artist]));
  for (let tries = 0; tries < 8; tries++) {
    try {
      const fresh = (await tracksBy(...pick(pool))).filter((t) => !used.has(t.trackId));
      if (!fresh.length) continue;
      const t = pick(fresh);
      used.add(t.trackId);
      // Guests named only in the title, "Song (feat. SZA)", are credited artists too.
      const guests = t.trackName.match(/\((?:feat|ft|with)\.? ([^)]+)\)/i)?.[1];
      const artist = guests && !t.artistName.includes(guests) ? `${t.artistName}, ${guests}` : t.artistName;
      return { title: t.trackName, artist, art: t.artworkUrl100.replace("100x100", "300x300"), url: t.previewUrl, genre: t.primaryGenreName || "", year: t.releaseDate.slice(0, 4) };
    } catch {
      await new Promise((done) => setTimeout(done, 600)); // network hiccup: try another artist
    }
  }
  return null;
}

// Still in the running for this song.
const contenders = () => game.players.filter((p) => !p.away && !p.out);

async function startRound() {
  if (game.phase === "loading" || game.phase === "playing") return;
  clearTimeout(clock);
  for (const p of game.players) {
    p.answered = false;
    p.gain = 0;
  }
  correct = [];
  matched = "";
  game.phase = "loading";
  game.reveal = null;
  game.feed = [];
  game.hint = "";
  send();
  song = await pickSong(game.settings.packs);
  if (!song) {
    game.phase = "lobby";
    game.error = "Could not load a song. Check the host's internet and press continue.";
    return send();
  }
  const ms = game.settings.secs * 1000;
  game.error = "";
  game.round++;
  game.phase = "playing";
  game.url = song.url;
  game.art = song.art;
  game.credits = artistsOf(song.artist).length;
  endsAt = Date.now() + ms;
  send();
  track("song_played");
  clock = setTimeout(finishRound, ms);
  hintClock = setTimeout(() => {
    game.hint = hintFor(song, game.settings.target);
    send();
  }, ms / 2);
}

function finishRound() {
  if (game.phase !== "playing") return;
  clearTimeout(clock);
  clearTimeout(hintClock);
  const { mode } = game.settings;
  const outs = mode === "knockout" ? knockedOut(game.players.filter((p) => !p.out).map((p) => p.id), correct) : [];
  for (const p of game.players) {
    if (!outs.includes(p.id)) continue;
    p.out = true;
    p.outAt = game.round;
  }
  const first = game.players.find((p) => p.id === correct[0]);
  game.phase = "reveal";
  game.reveal = {
    title: cleanTitle(song.title), artist: song.artist, art: song.art, genre: song.genre, year: song.year, matched,
    first: first?.name ?? null, firstId: first?.id ?? null, right: correct.length, outIds: outs,
  };
  send();
  clock = setTimeout(() => {
    const alive = game.players.filter((p) => !p.out).length;
    const done = mode === "knockout" ? alive <= 1 || game.round >= KNOCKOUT_MAX_ROUNDS : game.round >= game.settings.rounds;
    if (!done) return startRound();
    game.phase = "over";
    record();
    send();
    track("game_finished");
  }, REVEAL_MS);
}

// The room's leaderboard: each finished game adds to everyone who played it.
function record() {
  const played = game.players.filter((p) => !p.away && p.outAt !== 0); // not the ones who only watched
  const best = Math.max(...played.map((p) => p.score));
  for (const p of played) {
    const won = game.settings.mode === "knockout" ? !p.out : best > 0 && p.score === best;
    p.games = (p.games || 0) + 1;
    p.wins = (p.wins || 0) + (won ? 1 : 0);
    p.hi = Math.max(p.hi ?? 0, p.score);
    p.lo = Math.min(p.lo ?? p.score, p.score);
  }
  game.games = (game.games || 0) + 1;
}

function startGame() {
  if (game.settings.mode === "knockout" && game.players.filter((p) => !p.away).length < 2) {
    game.error = "Knockout needs at least two players.";
    return send();
  }
  for (const p of game.players) {
    p.score = 0;
    p.out = false;
    delete p.outAt;
  }
  game.round = 0;
  game.phase = "lobby";
  track("game_started");
  track(`mode_${game.settings.mode}`);
  startRound();
}

// The host's own guesses come through here too, so arrival order is the order.
function onGuess(id, text) {
  const player = game.players.find((p) => p.id === id);
  if (!player || player.out || player.answered || game.phase !== "playing" || typeof text !== "string") return;
  text = text.trim().slice(0, 60);
  if (!text || Date.now() - (lastGuess.get(id) || 0) < GUESS_GAP_MS) return;
  lastGuess.set(id, Date.now());
  const result = judge(text, song, game.settings.target);
  if (!result) {
    game.feed = [...game.feed.slice(-5), { id, name: player.name, text, n: Date.now() }];
    return send();
  }
  const { mode, secs } = game.settings;
  player.answered = true;
  player.gain = mode === "points" ? speedPoints(endsAt - Date.now(), secs * 1000) : 1;
  player.score += player.gain;
  correct.push(id);
  player.songs = (player.songs || 0) + 1;
  matched ||= result.label;
  // A race ends on the first right answer; the others once everyone is in.
  if (mode === "race" || contenders().every((p) => p.answered)) finishRound();
  else send();
}

const ids = new Map(); // private key -> public id, for everyone who has joined

async function onMessage(msg) {
  if (!msg || typeof msg.key !== "string" || msg.key.length > 64) return;
  // Unknown keys are digested first; that also covers a host who reloaded and lost the map.
  if (!ids.has(msg.key)) ids.set(msg.key, await digest(msg.key));
  const id = ids.get(msg.key);
  if (!id || !game) return;
  const player = game.players.find((p) => p.id === id);
  if (msg.type === "join") {
    if (player) player.away = false;
    else if (game.players.length < MAX_PLAYERS) {
      // Arriving mid-knockout means watching until the next game.
      const late = game.settings.mode === "knockout" && game.round > 0 && game.phase !== "over";
      game.players.push({ id, name: String(msg.name || "Player").trim().slice(0, 16) || "Player", score: 0, ...(late ? { out: true, outAt: 0 } : {}) });
    }
    send();
  } else if (msg.type === "guess") onGuess(id, msg.text);
  else if (msg.type === "leave" && player) {
    // Mid-game leavers keep their score in case they come back.
    if (game.phase === "lobby" && !game.round) game.players = game.players.filter((p) => p !== player);
    else player.away = true;
    send();
    if (game.phase === "playing" && game.settings.mode !== "race" && correct.length && contenders().every((p) => p.answered)) finishRound();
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
      // A reloaded host picks the game up between songs, scores intact.
      if (saved) game = { ...saved, phase: saved.phase === "over" ? "over" : "lobby", reveal: null, feed: [], error: "" };
      else {
        game = { code: room, phase: "lobby", players: [{ id: myId, name, score: 0 }], round: 0, settings: structuredClone(DEFAULTS), url: "", art: "", credits: 1, hint: "", reveal: null, feed: [], error: "" };
        track("room_created");
      }
      history.replaceState(null, "", `?room=${room}`);
    }
    send(); // also re-announces the room after a reconnect
  });
  client.on("message", (_, payload) => onMessage(parse(payload)));
}

// ---------- guest ----------

// State arrives over a public relay, so a guest trusts none of it: anything
// malformed is dropped, and links may only point at Apple's media servers.
const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const media = (v) => (typeof v === "string" && /^https:\/\/[a-z0-9.-]+\.(?:apple\.com|mzstatic\.com)\//.test(v) ? v : "");
const count = (v, max) => (Number.isFinite(v) ? Math.min(Math.max(0, Math.round(v)), max) : 0);

function sane(s) {
  const set = s?.settings;
  if (!set || !MODES[set.mode] || !TARGETS[set.target] || !Array.isArray(set.packs) || !Array.isArray(s.players)) return null;
  if (!["lobby", "loading", "playing", "reveal", "over"].includes(s.phase)) return null;
  const packs = set.packs.filter((k) => PACKS[k]);
  const players = s.players.slice(0, MAX_PLAYERS).map((p) => ({
    id: text(p?.id, 12).replace(/[^a-f0-9]/g, "") || "0", name: text(p?.name, 16) || "Player", score: count(p?.score, 1e6), gain: count(p?.gain, 1000),
    away: p?.away === true, out: p?.out === true, answered: p?.answered === true, ...(Number.isFinite(p?.outAt) ? { outAt: p.outAt } : {}),
    games: count(p?.games, 999), wins: count(p?.wins, 999), songs: count(p?.songs, 99999), hi: count(p?.hi, 1e6), lo: count(p?.lo, 1e6),
  }));
  if (!packs.length || !players.length) return null;
  const r = s.reveal;
  const reveal = r && {
    title: text(r.title, 200), artist: text(r.artist, 300), art: media(r.art), genre: text(r.genre, 40), year: text(r.year, 4), matched: text(r.matched, 200),
    first: r.first == null ? null : text(r.first, 16), firstId: text(r.firstId, 12), right: count(r.right, MAX_PLAYERS),
    outIds: Array.isArray(r.outIds) ? r.outIds.map((id) => text(id, 12)) : [],
  };
  if (s.phase === "reveal" && !reveal) return null;
  return {
    code: text(s.code, 4), phase: s.phase, players, round: count(s.round, 99), left: count(s.left, 30000), games: count(s.games, 999),
    settings: { mode: set.mode, target: set.target, packs, rounds: count(set.rounds, 20) || 10, secs: count(set.secs, 30) || 20 },
    url: media(s.url), art: media(s.art), credits: count(s.credits, 20), hint: text(s.hint, 200), reveal, error: text(s.error, 200),
    feed: Array.isArray(s.feed) ? s.feed.slice(-6).map((f) => ({ id: text(f?.id, 12), name: text(f?.name, 16), text: text(f?.text, 60), n: count(f?.n, 1e15) })) : [],
  };
}

let lastJoin = 0;
function askToJoin(name) {
  if (Date.now() - lastJoin < 2000) return;
  lastJoin = Date.now();
  client.publish(INBOX(room), JSON.stringify({ type: "join", key: myKey, name }), { qos: 1 });
}

function joinRoom(name, code) {
  isHost = false;
  room = code;
  history.replaceState(null, "", `?room=${room}`);
  client = mqtt.connect(BROKER, { will: { topic: INBOX(room), payload: JSON.stringify({ type: "leave", key: myKey }), qos: 1 } });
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
    const raw = parse(payload);
    const state = raw?.phase === "closed" ? raw : sane(raw);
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
        const full = state.players.length >= MAX_PLAYERS;
        app.innerHTML = `<div class="hero"><h1 class="logo">Kaun Gaaya?</h1></div><div class="card"><p role="status"><b>Found room ${esc(code)}.</b> ${full ? "It is full." : "Waiting for the host to let you in…"}</p><p class="muted small">If this stays, ask the host to open the game on their screen. A host who switched to another app cannot answer.</p></div>`;
      }
      return askToJoin(name);
    }
    if (!game) track("room_joined");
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
  document.body.dataset.phase = "home";
  const code = (new URLSearchParams(location.search).get("room") || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
  const saved = store.get("sessionStorage", "kg-host");
  const mine = saved && saved.id === myId && saved.game.code === code ? saved.game : null; // our own room, after a reload
  const label = (c) => (mine && c === code ? "Resume your room" : c ? "Join room" : "Create a room");
  app.innerHTML = `
    <div class="hero">
      <div class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>
      <h1 class="logo">Kaun Gaaya?</h1>
      <p class="tag">The song plays. You name it first.</p>
    </div>
    ${notice ? `<p class="error card" role="alert">${esc(notice)}</p>` : ""}
    <form class="card" id="enter">
      <label for="name">Your name</label>
      <input id="name" maxlength="16" required autocomplete="nickname" value="${esc(store.get("localStorage", "kg-name") || "")}" />
      <label for="code">Room code <span class="muted small">· leave empty to start a new room</span></label>
      <input id="code" class="codebox" maxlength="4" autocapitalize="characters" autocomplete="off" placeholder="ABCD" value="${esc(code)}" />
      <button class="big">${label(code)}</button>
    </form>
    <div class="modes">
      ${Object.values(MODES).map((m) => `<div class="tile"><b>${m.name}</b><span>${m.blurb}</span></div>`).join("")}
    </div>
    <p class="muted small center">Bollywood, Punjabi, English pop, hip-hop, rock and K-pop.<br />Clips are 30-second previews from Apple Music.<br />Anonymous play counts are collected. <a href="stats.html">See the numbers</a>.</p>`;
  const codeBox = $("code");
  const clean = () => codeBox.value.toUpperCase().replace(/[^A-Z]/g, "");
  codeBox.oninput = () => (document.querySelector("#enter button").textContent = label(clean()));
  $("enter").onsubmit = (e) => {
    e.preventDefault();
    const name = $("name").value.trim().slice(0, 16);
    const wanted = clean();
    if (!name) return;
    store.set("localStorage", "kg-name", name);
    // Playing silence inside this tap is what lets songs start on their own later.
    audio.src = SILENCE;
    audio.play().catch(() => {});
    notice = "";
    app.innerHTML = `<div class="hero"><h1 class="logo">Kaun Gaaya?</h1></div><p class="muted center" role="status">Connecting…</p>`;
    if (mine && wanted === code) hostRoom(name, mine);
    else if (wanted) joinRoom(name, wanted);
    else hostRoom(name);
  };
}

const face = (p) => `<span class="face" style="--h:${hue(p.id)}" aria-hidden="true">${esc(p.name[0].toUpperCase())}</span>`;

function scores(state) {
  const { mode } = state.settings;
  const tag = (p) =>
    `${p.id === myId ? "<em>you</em>" : ""}${p.away ? "<em>away</em>" : ""}${p.out ? '<em class="outtag">out</em>' : ""}`;
  const badge = (p) =>
    state.phase === "reveal" && p.gain ? `<i class="gain">+${p.gain}</i>` : state.phase === "playing" && p.answered ? '<i class="gain">in</i>' : "";
  return `<ol class="scores">${standings(state.players, mode)
    .map(
      (p, i) =>
        `<li class="${p.id === myId ? "me" : ""} ${p.away ? "away" : ""} ${p.out ? "out" : ""}"><span class="rank">${i + 1}</span>${face(p)}<span class="who">${esc(p.name)}${tag(p)}</span>${badge(p)}<b>${p.score}</b></li>`,
    )
    .join("")}</ol>`;
}

// Everything this room has played so far. Scores are per game, so a Speed
// game's thousands and a Race game's handful sit in the same columns.
function board(state) {
  if (!state.games) return "";
  const rows = state.players
    .filter((p) => p.games)
    .sort((a, b) => b.wins - a.wins || b.songs - a.songs)
    .map((p) => `<tr class="${p.id === myId ? "me" : ""}"><td>${esc(p.name)}</td><td>${p.wins}</td><td>${p.games}</td><td>${p.songs || 0}</td><td>${p.hi}</td><td>${p.lo}</td></tr>`)
    .join("");
  return `<div class="card"><h2>Room leaderboard <span class="muted small">· ${state.games} ${state.games === 1 ? "game" : "games"}</span></h2>
    <div class="scroll"><table><tr><th>Player</th><th>Wins</th><th>Played</th><th>Songs right</th><th>Best score</th><th>Worst score</th></tr>${rows}</table></div></div>`;
}

const choice = (setting, value, text, current) =>
  `<button type="button" class="seg" data-set="${setting}" data-value="${value}" aria-pressed="${String(value) === String(current)}">${text}</button>`;

function summary(set) {
  const length = set.mode === "knockout" ? "until one is left" : `${set.rounds} songs`;
  return `${MODES[set.mode].name} · ${TARGETS[set.target]} · ${length} · ${set.secs}s clips<br />${set.packs.map((k) => PACKS[k].name).join(", ")}`;
}

function lobby(state, host) {
  const set = state.settings;
  const link = `${location.origin}${location.pathname}?room=${state.code}`;
  const resumable = state.round > 0 && (set.mode === "knockout" ? state.players.filter((p) => !p.out).length > 1 : state.round < set.rounds);
  app.innerHTML = `
    <div class="card center roomcard">
      <p class="muted small">Room code</p>
      <p class="code">${esc(state.code)}</p>
      <div class="row">
        <button class="ghost" id="copy">Copy invite link</button>
        ${navigator.share ? `<button class="ghost" id="share">Share</button>` : ""}
      </div>
    </div>
    ${
      host
        ? `<div class="card">
            <h2>Mode</h2>
            <div class="modes pickable">${Object.entries(MODES)
              .map(([k, m]) => `<button type="button" class="tile" data-set="mode" data-value="${k}" aria-pressed="${k === set.mode}"><b>${m.name}</b><span>${m.blurb}</span></button>`)
              .join("")}</div>
            <h2>Guess the</h2>
            <div class="segs">${Object.entries(TARGETS).map(([k, t]) => choice("target", k, t, set.target)).join("")}</div>
            <h2>Music</h2>
            <div class="segs wrap">${Object.entries(PACKS)
              .map(([k, p]) => `<button type="button" class="seg" data-pack="${k}" aria-pressed="${set.packs.includes(k)}">${p.name}</button>`)
              .join("")}</div>
            ${set.mode === "knockout" ? "" : `<h2>Songs</h2><div class="segs">${[5, 10, 15, 20].map((n) => choice("rounds", n, n, set.rounds)).join("")}</div>`}
            <h2>Clip length</h2>
            <div class="segs">${[10, 15, 20, 30].map((n) => choice("secs", n, `${n}s`, set.secs)).join("")}</div>
          </div>`
        : `<div class="card"><h2>Game</h2><p class="muted">${summary(set)}</p><p class="muted small">${MODES[set.mode].blurb}</p></div>`
    }
    <div class="card"><h2>Players <span class="muted small">· ${state.players.length}</span></h2><div id="scores"></div></div>
    ${board(state)}
    <p class="error" id="error" role="alert"></p>
    ${
      host
        ? `${resumable ? `<button class="big" id="resume">Continue from song ${state.round + 1}</button>` : ""}
           <button class="${resumable ? "ghost" : "big"}" id="start">${resumable ? "Restart from zero" : "Start game"}</button>
           <p class="muted small center">Keep this page open on your screen. Friends cannot join while you are in another app.</p>`
        : `<p class="muted center" role="status">Waiting for the host to start…</p>`
    }`;
  $("copy").onclick = (e) =>
    navigator.clipboard?.writeText(link).then(() => (e.target.textContent = "Link copied"), () => prompt("Copy this link", link)) ?? prompt("Copy this link", link);
  if ($("share")) $("share").onclick = () => navigator.share({ title: "Kaun Gaaya?", text: `Join my room ${state.code}`, url: link }).catch(() => {});
  if (!host) return;
  $("start").onclick = startGame;
  if (resumable) $("resume").onclick = startRound;
}

// Host settings: the lobby is rebuilt from state, so a click only edits state.
app.addEventListener("click", (e) => {
  const button = e.target.closest("[data-set], [data-pack]");
  if (!button || !isHost || game?.phase !== "lobby") return;
  const set = game.settings;
  if (button.dataset.pack) {
    const key = button.dataset.pack;
    const next = set.packs.includes(key) ? set.packs.filter((k) => k !== key) : [...set.packs, key];
    if (!next.length) return toast("Keep at least one kind of music");
    set.packs = next;
  } else {
    const { set: name, value } = button.dataset;
    set[name] = name === "rounds" || name === "secs" ? Number(value) : value;
  }
  game.error = "";
  send();
});

function answerBox(state) {
  const me = state.players.find((p) => p.id === myId);
  const status = me?.out ? "out" : me?.answered ? "in" : "open";
  if (answerShown === `${shown}-${status}`) return;
  answerShown = `${shown}-${status}`;
  const box = $("answer");
  if (status === "out") box.innerHTML = `<p class="locked outtag">You are out. Watching the rest.</p>`;
  else if (status === "in") {
    box.innerHTML = `<p class="locked">Locked in${state.settings.mode === "points" ? ` · +${me.gain}` : ""}</p>`;
    play("right");
  } else {
    box.innerHTML = `<form class="row" id="guess"><input id="text" maxlength="60" placeholder="Type your answer" aria-label="Your guess" autocomplete="off" autocapitalize="words" enterkeyhint="send" /><button>Guess</button></form>`;
    const input = $("text");
    input.focus();
    $("guess").onsubmit = (e) => {
      e.preventDefault();
      if (!input.value.trim()) return;
      if (isHost) onGuess(myId, input.value);
      else client.publish(INBOX(room), JSON.stringify({ type: "guess", key: myKey, text: input.value }), { qos: 1 });
      input.value = "";
    };
  }
}

function confetti() {
  const box = document.createElement("div");
  box.className = "confetti";
  box.innerHTML = Array.from({ length: 60 }, (_, i) => `<i style="--x:${Math.random() * 100}vw;--d:${Math.random() * 1.5}s;--t:${2.5 + Math.random() * 2}s;--h:${(i * 47) % 360}"></i>`).join("");
  document.body.append(box);
  setTimeout(() => box.remove(), 6000);
}

function show(state) {
  if (!isHost) game = state;
  const host = isHost;
  const set = state.settings;
  const key = state.phase === "lobby" ? `lobby-${state.round}-${JSON.stringify(set)}` : `${state.phase}-${state.round}`;

  if (known) {
    for (const p of state.players) {
      if (known.has(p.id) || p.id === myId) continue;
      toast(`${p.name} joined`);
      play("join");
    }
  }
  known = new Set(state.players.map((p) => p.id));

  if (state.phase === "playing") {
    deadline = Date.now() + state.left;
    if (audio.dataset.url !== state.url) {
      audio.dataset.url = audio.src = state.url;
      audio.play().catch(() => $("unmute")?.removeAttribute("hidden"));
    }
  } else if (state.phase !== "reveal") audio.pause();

  document.body.dataset.phase = state.phase; // the background reacts to it
  if (key !== shown) {
    shown = key;
    answerShown = "";
    const alive = state.players.filter((p) => !p.out).length;
    const where = set.mode === "knockout" ? `Song ${Math.max(state.round, 1)} · ${alive} left` : `Song ${Math.max(state.round, 1)} of ${set.rounds}`;
    const dots = set.mode === "knockout" ? "" : `<div class="dots" aria-hidden="true">${Array.from({ length: set.rounds }, (_, i) => `<i class="${i < state.round - 1 ? "done" : i === state.round - 1 ? "cur" : ""}"></i>`).join("")}</div>`;
    const head = `<header class="top"><span class="chip">${esc(state.code)}</span><span class="muted small">${MODES[set.mode].name} · ${where}</span><button class="icon" id="mute" aria-pressed="${sound.muted}" aria-label="Mute sound">${sound.muted ? "Sound off" : "Sound on"}</button></header>${dots}`;
    if (state.phase === "lobby") lobby(state, host);
    else if (state.phase === "loading") {
      app.innerHTML = `${head}<div class="card center stage"><div class="eq slow" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div><p role="status">Picking the next song…</p></div><div class="card" id="scores"></div>`;
    } else if (state.phase === "playing") {
      app.innerHTML = `${head}
        <div class="card stage">
          <div class="disc">
            <img class="art blur" src="${esc(state.art)}" alt="" />
            <svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="56" class="track" /><circle cx="60" cy="60" r="56" id="ring" /></svg>
            <span class="count" id="count" aria-hidden="true"></span>
          </div>
          <p class="ask">${ASK[set.target]}</p>
          <p class="hint" id="hint" aria-live="polite"></p>
          <button class="ghost" id="unmute" hidden>Tap to hear the song</button>
          <div id="answer"></div>
          <ul class="feed" id="feed" aria-live="polite"></ul>
          ${host ? `<button class="link" id="skip">Skip this song</button>` : ""}
        </div>
        <div class="card" id="scores"></div>`;
      $("unmute").onclick = (e) => audio.play().then(() => (e.target.hidden = true));
      if (host) $("skip").onclick = finishRound;
    } else if (state.phase === "reveal") {
      const r = state.reveal;
      const me = state.players.find((p) => p.id === myId);
      const outNames = state.players.filter((p) => r.outIds.includes(p.id)).map((p) => p.name);
      const iWon = me?.gain > 0;
      const iLeft = r.outIds.includes(myId);
      const verdict =
        set.mode === "race"
          ? r.first ? (r.firstId === myId ? "You got it!" : `${esc(r.first)} got it!`) : "Nobody got it"
          : set.mode === "points"
            ? r.right ? `${r.right} got it · ${esc(r.first)} was fastest` : "Nobody got it"
            : outNames.length ? `Out: ${esc(outNames.join(", "))}` : r.right ? "Everyone survives" : "Nobody got it · everyone survives";
      app.innerHTML = `${head}
        <div class="card stage reveal ${iWon ? "won" : ""} ${iLeft ? "lost" : ""}" role="status">
          <p class="verdict">${verdict}</p>
          <img class="art" src="${esc(r.art)}" alt="" />
          <h2 class="title">${esc(r.title)}</h2>
          <p class="names">${artistsOf(r.artist).map((a) => `<span class="${a === r.matched ? "hit" : ""}">${esc(a)}</span>`).join("")}</p>
          <p class="muted small">${esc([r.genre, r.year].filter(Boolean).join(" · "))}</p>
        </div>
        <div class="card" id="scores"></div>`;
      if (iLeft) play("out");
      else if (iWon && set.mode === "race") play("right");
    } else {
      const ranked = standings(state.players, set.mode);
      const top = ranked[0];
      const champs = set.mode === "knockout" ? ranked.filter((p) => !p.out) : ranked.filter((p) => p.score === top.score && top.score > 0);
      const headline = champs.length ? `${esc(champs.map((p) => p.name).join(" & "))} ${champs.length > 1 ? "win" : "wins"}!` : "Nobody scored";
      const step = (p, place) => (p ? `<div class="step p${place}">${face(p)}<b>${esc(p.name)}</b><span>${p.score}</span><i>${place}</i></div>` : "");
      const result = `${champs.length ? `${champs.map((p) => p.name).join(" & ")} won` : "We played"} Kaun Gaaya? (${MODES[set.mode].name}). Can you beat that? ${location.origin}${location.pathname}`;
      app.innerHTML = `
        <div class="hero">
          <p class="muted small">${MODES[set.mode].name} · game over</p>
          <h1 class="logo">${headline}</h1>
        </div>
        <div class="podium">${step(ranked[1], 2)}${step(ranked[0], 1)}${step(ranked[2], 3)}</div>
        <div class="card" id="scores"></div>
        ${board(state)}
        ${host ? `<button class="big" id="again">Play again</button><button class="ghost" id="change">Change settings</button>` : `<p class="muted center" role="status">Waiting for the host…</p>`}
        <button class="ghost" id="brag">Share result</button>
        <div class="card center"><p class="muted small">New players can join now for the next game</p><p class="code small-code">${esc(state.code)}</p><button class="ghost" id="invite">Copy invite link</button></div>`;
      $("invite").onclick = (e) => {
        const link = `${location.origin}${location.pathname}?room=${state.code}`;
        navigator.clipboard?.writeText(link).then(() => (e.target.textContent = "Link copied"), () => prompt("Copy this link", link)) ?? prompt("Copy this link", link);
      };
      $("brag").onclick = (e) =>
        navigator.share ? navigator.share({ text: result }).catch(() => {}) : navigator.clipboard?.writeText(result).then(() => (e.target.textContent = "Copied"));
      if (host) {
        $("again").onclick = startGame;
        $("change").onclick = () => {
          game.phase = "lobby";
          game.round = 0;
          for (const p of game.players) p.out = false;
          send();
        };
      }
      if (champs.some((p) => p.id === myId)) play("win");
      if (champs.length) confetti();
    }
    if ($("mute")) {
      $("mute").onclick = (e) => {
        sound.muted = audio.muted = !sound.muted;
        store.set("localStorage", "kg-muted", sound.muted);
        e.target.textContent = sound.muted ? "Sound off" : "Sound on";
        e.target.setAttribute("aria-pressed", sound.muted);
      };
    }
  }

  if (state.phase === "playing") {
    answerBox(state);
    $("hint").textContent = state.hint ? `Hint: ${state.hint}` : state.credits > 1 && set.target !== "song" ? `${state.credits} artists on this one. Any one counts.` : "";
    $("feed").innerHTML = state.feed.map((f) => `<li class="${f.id === myId ? "mine" : ""}"><b>${esc(f.name)}</b> ${esc(f.text)}</li>`).join("");
    const mine = state.feed.filter((f) => f.id === myId).at(-1);
    if (mine && `${mine.n}` !== lastFeed) {
      lastFeed = `${mine.n}`;
      play("wrong");
      const input = $("text");
      input?.classList.remove("shake");
      void input?.offsetWidth; // restart the animation
      input?.classList.add("shake");
    }
  }
  const list = $("scores");
  if (list) list.innerHTML = scores(state);
  const error = $("error");
  if (error) error.textContent = state.error || "";
}

// The countdown runs on each player's own clock, from the time left the host sent.
setInterval(() => {
  if (game?.phase !== "playing") return;
  const left = Math.max(0, deadline - Date.now());
  const seconds = Math.ceil(left / 1000);
  const count = $("count");
  const ring = $("ring");
  if (count) count.textContent = seconds;
  if (ring) ring.style.strokeDashoffset = 352 * (1 - left / (game.settings.secs * 1000));
  if (seconds <= 3 && seconds > 0 && seconds !== lastTick) play("tick");
  lastTick = seconds;
}, 200);

// A phone that comes back from another app re-announces itself straight away.
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !client || !game) return;
  if (!client.connected) client.reconnect();
  else if (isHost) send();
});

track("visit");
if (!store.get("localStorage", "kg-seen")) {
  store.set("localStorage", "kg-seen", true);
  track("new_player");
}
addEventListener("error", () => track("error"), { once: true });
addEventListener("unhandledrejection", () => track("error"), { once: true });

home();
