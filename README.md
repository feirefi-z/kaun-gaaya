# Kaun Gaaya?

A hit song plays, new Bollywood or English pop. First to name the artist gets the point. Ten rounds, play with friends.

**Play: https://feirefi-z.github.io/kaun-gaaya/**

One person creates a room and shares the code or invite link. The host picks Bollywood, English or both, how many songs, and how long each clip plays.

Any artist credited on the song counts, including featured guests. A first name or surname is enough, and typos and sound-alike spellings are forgiven ("arjit sing", "shreya ghosal", "weekend").

If a player reloads they come back with their score. If the host reloads, they can resume the room; everyone else waits up to a minute for them.

## How it works

A static page with no server of its own. The host's browser picks songs, judges guesses and publishes the game state. Messages go through a free public MQTT relay (`broker.emqx.io`), so players can be on any network. Song clips are 30-second previews from Apple's iTunes Search API, limited to each artist's best-known songs since 2016.

The room closes if the host is gone for more than a minute. The relay needs no login, so treat rooms as public.

## Development

```sh
python3 -m http.server 8000   # then open http://localhost:8000
node match.test.mjs           # guess-matching checks
```
