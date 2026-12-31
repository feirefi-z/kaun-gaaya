# Kaun Gaaya?

A Bollywood song plays. First to name the artist gets the point. Ten rounds, play with friends.

**Play: https://feirefi-z.github.io/kaun-gaaya/**

One person presses Play and shares the room code or invite link. Everyone else joins with it. Any credited artist counts, a first name or surname is enough, and small typos are forgiven.

## How it works

A static page with no server of its own. The host's browser picks songs, judges guesses and sends the game state to everyone, browser to browser, through [PeerJS](https://peerjs.com) and its free public broker. Song clips are 30-second previews from Apple's iTunes Search API.

The room closes if the host leaves, and some strict networks cannot make the connection.

## Development

```sh
python3 -m http.server 8000   # then open http://localhost:8000
node match.test.mjs           # guess-matching checks
```
