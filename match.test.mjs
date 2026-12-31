import assert from "node:assert/strict";
import { isMatch } from "./match.js";

const credit = "Pritam, Arijit Singh & Shreya Ghoshal";
assert(isMatch("Arijit Singh", credit));
assert(isMatch("arijit", credit));
assert(isMatch("shreya goshal", credit), "typo allowed");
assert(isMatch("PRITAM", credit));
assert(isMatch("a r rahman", "A.R. Rahman"));
assert(isMatch("rahman", "A.R. Rahman"));
assert(isMatch("kk", "KK"), "short names need an exact match");
assert(!isMatch("kj", "KK"));
assert(!isMatch("Sonu Nigam", credit));
assert(!isMatch("singer", credit));
assert(!isMatch("", credit));
assert(isMatch("sunidhi", "Mithoon feat. Sunidhi Chauhan"));
console.log("match ok");
