import { EVENTS, read, today } from "./telemetry.js";

const LABELS = {
  visit: "Page visits", new_player: "New browsers", room_created: "Rooms created", room_joined: "Joins", game_started: "Games started",
  game_finished: "Games finished", song_played: "Songs played", mode_race: "Race games", mode_points: "Speed games", mode_knockout: "Knockout games", error: "Errors seen",
};
const DAILY = ["visit", "new_player", "game_started"]; // these get a seven-day chart
const days = Array.from({ length: 7 }, (_, i) => today(new Date(Date.now() - (6 - i) * 86400000)));
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const page = document.getElementById("stats");
const hero = page.querySelector(".hero").outerHTML;

const [totals, todays] = await Promise.all([Promise.all(EVENTS.map((e) => read(e))), Promise.all(EVENTS.map((e) => read(`${e}.${days[6]}`)))]);
page.innerHTML = `${hero}
  <div class="card"><table>
    <tr><th>What</th><th>Today</th><th>All time</th></tr>
    ${EVENTS.map((e, i) => `<tr><td>${LABELS[e]}</td><td>${todays[i]}</td><td>${totals[i]}</td></tr>`).join("")}
  </table></div>
  <div id="charts"><p class="muted center small" role="status">Loading the last seven days…</p></div>
  <p class="muted small center">Days are counted in UTC. "New browsers" is the closest thing to unique players: it counts a browser once.<br /><a href="./">Back to the game</a></p>`;

// The counter service allows 30 requests every 10 seconds, so history waits its turn.
await wait(10500);
const charts = [];
for (const event of DAILY) {
  const values = [...(await Promise.all(days.slice(0, 6).map((d) => read(`${event}.${d}`)))), todays[EVENTS.indexOf(event)]];
  const top = Math.max(1, ...values);
  charts.push(`<div class="card"><h2>${LABELS[event]} · last 7 days</h2><div class="bars">${values
    .map((v, i) => `<div><span>${v}</span><i style="height:${(v / top) * 70}%"></i><span>${days[i].slice(5)}</span></div>`)
    .join("")}</div></div>`);
}
document.getElementById("charts").innerHTML = charts.join("");
