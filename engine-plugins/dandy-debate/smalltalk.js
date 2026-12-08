// Message « sans contenu » (salutation, remerciement, accusé de réception) : inutile de
// solliciter Claude, et inutile de faire raisonner le lead.
const OPENERS = /^(salut|bonjour|bonsoir|hello|hi|hey|coucou|yo|merci|thanks|thx|ok|okay|d'accord|dac|ça va|ca va|cool|super|top|parfait|génial|bravo|bye|au revoir|bonne nuit|à plus|a plus)\b/i

export function isSmallTalk(text) {
  const t = String(text || '')
    .replace(/@\w+/g, ' ')
    .replace(/\b(à|a) tous\b|tout le monde|\bclaude\b|\bcodex\b/gi, ' ')
    .replace(/[!.,;:…\s]+/g, ' ')
    .replace(/\p{Extended_Pictographic}/gu, ' ')
    .trim()
  if (!t) return true
  if (/[?`{}()=<>/\\]/.test(t)) return false
  const words = t.split(/\s+/)
  if (OPENERS.test(t) && words.length <= 6) return true
  return words.length <= 2
}
