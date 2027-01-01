# Kaun Gaaya?

A multiplayer music quiz. A hit song plays and everyone races to name it.

**Play: https://feirefi-z.github.io/kaun-gaaya/** · [live numbers](https://feirefi-z.github.io/kaun-gaaya/stats.html)

One person creates a room and shares the code or link. No sign-up, no install.

## What the host can set

- **Mode**
  - *Race*: the first right answer takes the point and ends the song.
  - *Speed*: everyone answers; 1000 points for an instant answer, sliding to 100 at the buzzer.
  - *Knockout*: miss a song and you are out. If everyone gets it, the slowest goes. If nobody gets it, nobody goes. Last one standing wins. Needs two players.
- **Guess the** artist, the song title, or either.
- **Music**: any mix of Bollywood hits, Bollywood 90s and 2000s, Punjabi, English pop, hip-hop, rock and K-pop.
- **Songs** per game and **clip length**.

## Room leaderboard

A room keeps a running table across its games: wins, games played, songs right, and each player's best and worst score. New players can join between games with the same code. The table lives with the host, so it ends when the room does.

## How answers are judged

- Any artist credited on the song counts, including featured guests. One name is enough.
- A first name or surname of four letters or more is enough.
- Typos and sound-alike spellings pass ("arjit sing", "shreya ghosal", "weekend"). The first letter must be right.
- A song title needs to be nearly all there; "(From ...)" and "- Remastered" suffixes are ignored.
- Halfway through a clip everyone gets a hint: the first letter of each word.

## How it works

A static site with no server of its own.

- The host's browser picks the songs, judges guesses and publishes the game state.
- Messages go through a free public MQTT relay (`broker.emqx.io`), so players can be on any network.
- Clips are 30-second previews from Apple's iTunes Search API.
- A player who reloads comes back with their score. A host who reloads can resume the room; everyone else waits up to a minute.

## Numbers

Each event (a visit, a room, a game, a song) adds one to a public counter at `abacus.jasoncameron.dev`, in total and per day. No cookies, no identifiers, nothing about who is playing. The stats page reads those counters. Because the counters are public, anyone could inflate them.

## Security

- A strict Content-Security-Policy: scripts only from this site, connections only to the relay, Apple and the counter.
- Everything from other players is escaped before it reaches the page.
- Guests validate every state message and only load media from Apple's servers.
- Players are identified to each other by a digest of a private key, so a scoreboard id cannot be used to answer as someone else.
- Known limit: the relay is public and has no login. Someone who knows a room code and writes their own client could listen in or post fake state. Fixing that needs a relay you run yourself.

## Will it scale?

- **The page**: static files on GitHub Pages, about 150 KB. Fine for large traffic.
- **Songs**: each host's browser calls Apple directly, roughly one call per song, so load spreads across players.
- **The weak point** is the free public relay and the free counter service. Neither has an uptime promise and both may throttle heavy use. For a real audience, point `BROKER` in `app.js` at your own MQTT broker and swap `telemetry.js` for an analytics product.

## Development

```sh
python3 -m http.server 8000   # then open http://localhost:8000
node match.test.mjs && node rules.test.mjs
```

No build step and no packages. `mqtt.min.js` is MQTT.js 5.10.4 and `lilita.woff2` is the Lilita One font (SIL Open Font License), both checked in. Counters are skipped on localhost.
