// Anonymous play counters: totals and one per day. No cookies, no ids, nothing
// about who you are; each event only adds one to a number.
// ponytail: a free public counter service with no login and no dashboards.
// Swap `hit` for a real analytics product when you want charts or funnels.

const BASE = "https://abacus.jasoncameron.dev";
export const SPACE = "kaun-gaaya-v1";
export const EVENTS = ["visit", "new_player", "room_created", "room_joined", "game_started", "game_finished", "song_played", "mode_race", "mode_points", "mode_knockout", "error"];
export const today = (d = new Date()) => d.toISOString().slice(0, 10);

const hit = (key) => fetch(`${BASE}/hit/${SPACE}/${key}`, { keepalive: true }).catch(() => {});

export function track(event) {
  if (location.hostname === "localhost") return; // keep test runs out of the numbers
  hit(event);
  hit(`${event}.${today()}`);
}

export const read = (key) =>
  fetch(`${BASE}/get/${SPACE}/${key}`)
    .then((r) => (r.ok ? r.json() : { value: 0 }))
    .then((j) => j.value ?? 0)
    .catch(() => 0);
