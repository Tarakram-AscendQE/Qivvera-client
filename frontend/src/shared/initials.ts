/**
 * Two letters for an application's tile (Workspace cards, header search): the first letters of its first two words,
 * or its first two letters or digits. Display only; the name itself is always shown beside it.
 */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words[0]!.charAt(0) + words[1]!.charAt(0) : name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2);
  return (letters || '?').toUpperCase();
}
