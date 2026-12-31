# Kaun Gaaya?

A hit song plays, new Bollywood or English pop. First to name the artist gets the point. Ten rounds, play with friends.

**Play: https://feirefi-z.github.io/kaun-gaaya/**

One person presses Play and shares the room code or invite link. Everyone else joins with it. Any credited artist counts, a first name or surname is enough, and small typos are forgiven.

## How it works

A static page with no server of its own. The host's browser picks songs, judges guesses and publishes the game state. Messages go through a free public MQTT relay (`broker.emqx.io`), so players can be on any network. Song clips are 30-second previews from Apple's iTunes Search API, limited to each artist's best-known songs since 2016.

The room closes if the host leaves. The relay needs no login, so treat rooms as public.

## Development

```sh
python3 -m http.server 8000   # then open http://localhost:8000
node match.test.mjs           # guess-matching checks
```
