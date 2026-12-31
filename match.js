// Deciding whether a typed guess names one of a song's credited artists.

export const norm = (s) =>
  s.toLowerCase().normalize("NFD").replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim();

// "Pritam, Arijit Singh & Shreya Ghoshal" -> each credited name.
export const artistsOf = (credit) =>
  credit.split(/,|&| feat\.? | ft\.? /i).map((s) => s.trim()).filter(Boolean);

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

// Right if the guess is a credited name, or one word of it ("arijit"), give or
// take a typo.
export function isMatch(guess, credit) {
  const g = norm(guess);
  if (!g) return false;
  return artistsOf(credit).some((artist) => {
    const name = norm(artist);
    if (g === name) return true;
    if (!name || g.length < 3) return false;
    if (distance(g, name) <= (name.length > 6 ? 2 : 1)) return true;
    return g.length >= 4 && name.split(" ").some((word) => word.length >= 4 && distance(g, word) <= 1);
  });
}
