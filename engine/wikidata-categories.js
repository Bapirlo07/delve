// Wikidata lists used for questions. Shared by the daily generator and the database import.
//
// Page views rank answers well only for long lists where knowledge really varies. Topics most
// people know almost completely (countries, capitals, US states) live in the hand-ranked bank,
// because page views there mostly measure what's in the news.
//
// Fields:
//   key         stable id; the question slug is "wd-<key>"
//   q           question text
//   category    category slug in the database
//   where       SPARQL pattern binding ?item
//   dropSuffix  optional: also accept the name without this ending ("Hokkaido Prefecture" -> "Hokkaido")
//   trimPatterns optional: regular expressions; the name with each match removed is also accepted
//   excludeLabel optional: regular expression; entities whose name matches are left out
//   surnames    optional: lists of people; also accept a surname that only one person in the list has
//   minAnswers  optional: fewer usable answers than this and the list is skipped (default 25)
//
// Wikidata ids used: P31 instance of, P279 subclass of, P39 position held, P166 award received,
// P272 production company, P1086 atomic number.

export const CATEGORIES = [
  { key: 'elements', q: 'Name a chemical element', category: 'science', where: '?item wdt:P31 wd:Q11344; wdt:P1086 ?z. FILTER(?z >= 1 && ?z <= 118)' },
  { key: 'dog-breeds', q: 'Name a dog breed', category: 'nature', where: '?item wdt:P31 wd:Q39367; wikibase:sitelinks ?sl. FILTER(?sl >= 8)' },
  { key: 'cat-breeds', q: 'Name a cat breed', category: 'nature', where: '?item wdt:P31 wd:Q43577; wikibase:sitelinks ?sl. FILTER(?sl >= 5)' },
  { key: 'constellations', q: 'Name a constellation', category: 'science', where: '?item wdt:P31 wd:Q8928.' },
  { key: 'japan-prefectures', q: 'Name a prefecture of Japan', category: 'geography', where: '?item wdt:P31 wd:Q50337.', dropSuffix: ' Prefecture' },
  { key: 'pixar-films', q: 'Name a Pixar feature film', category: 'entertainment', where: '?item wdt:P272 wd:Q127552; wdt:P31/wdt:P279* wd:Q11424.' },
  { key: 'nobel-physics', q: 'Name a winner of the Nobel Prize in Physics', category: 'history', where: '?item wdt:P166 wd:Q38104.', surnames: true },
  { key: 'us-presidents', q: 'Name a president of the United States', category: 'history', where: '?item wdt:P39 wd:Q11696.', surnames: true },
  { key: 'uk-prime-ministers', q: 'Name a prime minister of the United Kingdom', category: 'history', where: '?item wdt:P39 wd:Q14211.', surnames: true },
  { key: 'roman-emperors', q: 'Name a Roman emperor', category: 'history', where: '?item wdt:P39 wd:Q842606.' },
  { key: 'volcanoes', q: 'Name a volcano', category: 'geography', where: '?item wdt:P31/wdt:P279* wd:Q8072; wikibase:sitelinks ?sl. FILTER(?sl >= 25)' },
  { key: 'programming-languages', q: 'Name a programming language', category: 'computing', where: '?item wdt:P31/wdt:P279* wd:Q9143; wikibase:sitelinks ?sl. FILTER(?sl >= 20)' },
  { key: 'nobel-literature', q: 'Name a winner of the Nobel Prize in Literature', category: 'history', where: '?item wdt:P166 wd:Q37922.', surnames: true },
  { key: 'nobel-peace', q: 'Name a winner of the Nobel Peace Prize', category: 'history', where: '?item wdt:P166 wd:Q35637.' },
  { key: 'nobel-chemistry', q: 'Name a winner of the Nobel Prize in Chemistry', category: 'history', where: '?item wdt:P166 wd:Q44585.', surnames: true },
  { key: 'best-picture', q: 'Name a film that won the Oscar for Best Picture', category: 'entertainment', where: '?item wdt:P166 wd:Q102427.' },
  { key: 'popes', q: 'Name a pope', category: 'history', where: '?item wdt:P39 wd:Q19546.' },
  { key: 'ghibli-films', q: 'Name a Studio Ghibli film', category: 'entertainment', where: '?item wdt:P272 wd:Q182950; wdt:P31/wdt:P279* wd:Q11424.' },
  { key: 'rivers', q: 'Name a river', category: 'geography', where: '?item wdt:P31 wd:Q4022; wikibase:sitelinks ?sl. FILTER(?sl >= 70)' },
  {
    key: 'football-clubs', q: 'Name a football club', category: 'sport',
    where: '?item wdt:P31 wd:Q476028; wikibase:sitelinks ?sl. FILTER(?sl >= 45)',
    // "Manchester United F.C." -> also accept "Manchester United"; "FC Porto" -> "Porto".
    trimPatterns: [/\s+(A\.?F\.?C\.?|F\.?C\.?|C\.?F\.?|K\.?V\.?|S\.?C\.?)$/i, /^(F\.?C\.?|A\.?C\.?|S\.?K\.?|P\.?F\.?C\.?|A\.?F\.?C\.?)\s+/i],
  },
  {
    key: 'operating-systems', q: 'Name an operating system', category: 'computing',
    // Leave out individual releases ("Windows 7", "Android Oreo") so one operating system can't be
    // answered many times over: items that are a software version (Q20826013), and numbered names.
    where: '?item wdt:P31/wdt:P279* wd:Q9135; wikibase:sitelinks ?sl. FILTER(?sl >= 25) FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q20826013 }',
    excludeLabel: /\d/,
  },
];

export const categoryByKey = key => CATEGORIES.find(c => c.key === key);
