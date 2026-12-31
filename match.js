// Deciding whether a typed guess names one of a song's credited artists.

export const norm = (s) =>
  s.toLowerCase().normalize("NFD").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

// Spellings that sound the same are folded together, so "Shreya Ghosal",
// "Weekend" and "Arijeet" land on the same letters as the real names.
function canon(s) {
  const plain = norm(s).replace(/^the /, "");
  const folded = plain
    .replace(/ee/g, "i").replace(/oo/g, "u").replace(/ph/g, "f").replace(/sh/g, "s")
    .replace(/w/g, "v").replace(/ck/g, "k").replace(/(.)\1+/g, "$1");
  return folded.length >= 3 ? folded : plain;
}

// "Pritam, Arijit Singh & Shreya Ghoshal" -> each credited name.
export const artistsOf = (credit) =>
  credit.split(/,|&|\/| feat\.? | ft\.? | with | x /i).map((s) => s.trim()).filter(Boolean);

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

// Longer names forgive more typos; the first letter must always be right.
function close(guess, name) {
  if (guess === name) return true;
  if (guess[0] !== name[0]) return false;
  return distance(guess, name) <= (name.length <= 4 ? 0 : name.length <= 7 ? 1 : 2);
}

// The credited artist this guess names, or null. A full name, the name inside
// a longer guess, or one word of it of four letters or more ("arijit") counts.
export function whoMatches(guess, credit) {
  const g = canon(guess);
  if (!g) return null;
  for (const artist of artistsOf(credit)) {
    const name = canon(artist);
    if (!name) continue;
    if (close(g, name) || close(g.replaceAll(" ", ""), name.replaceAll(" ", ""))) return artist;
    if (` ${g} `.includes(` ${name} `)) return artist;
    if (g.length >= 4 && name.split(" ").some((word) => word.length >= 4 && close(g, word))) return artist;
  }
  return null;
}

export const isMatch = (guess, credit) => whoMatches(guess, credit) !== null;

// "Tum Hi Ho (From "Aashiqui 2") - Remastered" -> "Tum Hi Ho"
export const cleanTitle = (title) => title.replace(/\s*[([].*$/, "").replace(/\s+-\s.*$/, "").trim() || title;

// A song title is right when it is the title give or take typos, or a long
// title's opening words (most of it, not just the first word or two).
export function titleMatches(guess, title) {
  const g = canon(guess);
  const t = canon(cleanTitle(title));
  if (!g || !t) return false;
  if (close(g, t) || close(g.replaceAll(" ", ""), t.replaceAll(" ", ""))) return true;
  return g.length >= 8 && g.length >= t.length * 0.75 && t.startsWith(g);
}
