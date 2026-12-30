// The words of a question and where they are in a passage. The passage is only cut into pieces, never
// turned into HTML, because its text comes from files that somebody else wrote.

// Words of three letters and more, each once. A shorter one would mark half of every passage.
export function questionWords(question: string): string[] {
  return [...new Set((question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= 3))];
}

// The pieces of the text in order. Every second one (1, 3, 5) is a whole word of the question, in any case.
export function markPieces(text: string, words: string[]): string[] {
  if (!words.length) return [text];
  return text.split(new RegExp(`(?<![\\p{L}\\p{N}])(${words.join("|")})(?![\\p{L}\\p{N}])`, "giu"));
}
