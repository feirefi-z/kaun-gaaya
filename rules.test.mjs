import assert from "node:assert/strict";
import { cleanTitle, titleMatches } from "./match.js";
import { hintFor, judge, knockedOut, mask, speedPoints, standings } from "./rules.js";

const song = { title: 'Tum Hi Ho (From "Aashiqui 2")', artist: "Mithoon, Arijit Singh" };

// titles
assert.equal(cleanTitle(song.title), "Tum Hi Ho");
assert.equal(cleanTitle("Blinding Lights - Remastered"), "Blinding Lights");
assert(titleMatches("tum hi ho", song.title));
assert(titleMatches("tum hee ho", song.title), "sound-alike spelling");
assert(titleMatches("tumhiho", song.title));
assert(!titleMatches("tum", song.title));
assert(titleMatches("blinding light", "Blinding Lights"));
assert(titleMatches("someone you", "Someone You Loved") === false, "too little of the title");
assert(titleMatches("someone you lov", "Someone You Loved"));
assert(!titleMatches("levitating", "Blinding Lights"));

// what counts depends on what the host asked for
assert.deepEqual(judge("arijit", song, "artist"), { kind: "artist", label: "Arijit Singh" });
assert.equal(judge("tum hi ho", song, "artist"), null);
assert.deepEqual(judge("tum hi ho", song, "song"), { kind: "song", label: "Tum Hi Ho" });
assert.equal(judge("arijit", song, "song"), null);
assert.equal(judge("arijit", song, "either").kind, "artist");
assert.equal(judge("tum hi ho", song, "either").kind, "song");
assert.equal(judge("no idea", song, "either"), null);

// speed scoring
assert.equal(speedPoints(30000, 30000), 1000);
assert.equal(speedPoints(0, 30000), 100);
assert.equal(speedPoints(-50, 30000), 100);
assert(speedPoints(20000, 30000) > speedPoints(10000, 30000));
assert.equal(speedPoints(15000, 30000) % 10, 0);

// knockout
assert.deepEqual(knockedOut(["a", "b", "c"], ["b"]), ["a", "c"], "everyone who missed goes");
assert.deepEqual(knockedOut(["a", "b", "c"], ["c", "a", "b"]), ["b"], "all right: slowest goes");
assert.deepEqual(knockedOut(["a", "b", "c"], []), [], "nobody right: nobody goes");
assert.deepEqual(knockedOut(["a"], []), [], "a lone survivor cannot be knocked out");
assert.deepEqual(knockedOut(["a", "b"], ["a", "b"]), ["b"]);

// hints
assert.equal(mask("Arijit Singh"), "A_____ S____");
assert.equal(mask("A.R. Rahman"), "A.R. R_____");
assert.equal(hintFor(song, "artist"), "M______");
assert.equal(hintFor(song, "song"), "T__ H_ H_");

// standings
const players = [
  { id: "a", score: 2, outAt: 1 },
  { id: "b", score: 1 },
  { id: "c", score: 5, outAt: 3 },
];
assert.deepEqual(standings(players, "knockout").map((p) => p.id), ["b", "c", "a"]);
assert.deepEqual(standings(players, "points").map((p) => p.id), ["c", "a", "b"]);
console.log("rules ok");
