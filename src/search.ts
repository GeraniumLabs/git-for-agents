// The words of a search that say what it's about: "Where did we decide dates are ISO strings?" looks for "dates", "iso"
// and "strings", wherever they sit in a decision or note.
const FILLER = new Set(["the", "and", "are", "was", "were", "did", "does", "for", "with", "that", "this", "what", "where", "when", "why", "how", "who", "which", "decide", "decided", "about", "should", "from", "into"]);

/** At most six lowercase words of three or more letters, filler dropped; the whole query when nothing is left. */
export function searchWords(text: string): string[] {
  const words = [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}_./-]+/u).map((w) => w.replace(/^[./-]+|[./-]+$/g, "")).filter((w) => w.length >= 3 && !FILLER.has(w)))].slice(0, 6);
  const whole = text.trim().toLowerCase();
  return words.length ? words : whole ? [whole] : [];
}
