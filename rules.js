// The game's rules, kept free of the network and the page so they can be tested.

import { artistsOf, cleanTitle, titleMatches, whoMatches } from "./match.js";

export const MODES = {
  race: { name: "Race", blurb: "First right answer takes the point." },
  points: { name: "Speed", blurb: "Everyone answers. Faster means more points." },
  knockout: { name: "Knockout", blurb: "Miss a song and you are out. Last one standing wins." },
};

export const TARGETS = { artist: "Artist", song: "Song title", either: "Artist or song" };

export const KNOCKOUT_MAX_ROUNDS = 30;

// What a guess got right, as shown on the reveal, or null.
export function judge(guess, song, target) {
  if (target !== "song") {
    const artist = whoMatches(guess, song.artist);
    if (artist) return { kind: "artist", label: artist };
  }
  if (target !== "artist" && titleMatches(guess, song.title)) return { kind: "song", label: cleanTitle(song.title) };
  return null;
}

// 1000 for an instant answer, sliding to 100 at the buzzer.
export const speedPoints = (msLeft, msTotal) => 100 + Math.round((90 * Math.max(0, msLeft)) / msTotal) * 10;

// Who leaves after a knockout song. `correct` is in the order answers arrived.
// Everyone who missed goes. If nobody missed, the slowest goes, so every song
// costs someone. If nobody got it at all, the song was too hard and all stay.
export function knockedOut(alive, correct) {
  if (alive.length < 2 || !correct.length) return [];
  const missed = alive.filter((id) => !correct.includes(id));
  return missed.length ? missed : [correct[correct.length - 1]];
}

// "Arijit Singh" -> "A_____ S____"
export const mask = (text) => text.replace(/(?<=\p{L}|\p{N})[\p{L}\p{N}]/gu, "_");

export function hintFor(song, target) {
  const what = target === "song" ? cleanTitle(song.title) : artistsOf(song.artist)[0];
  return mask(what);
}

// Final standings: knockout ranks by how long you lasted, the others by score.
export function standings(players, mode) {
  const order = [...players];
  if (mode === "knockout") order.sort((a, b) => (b.outAt ?? Infinity) - (a.outAt ?? Infinity) || b.score - a.score);
  else order.sort((a, b) => b.score - a.score);
  return order;
}
