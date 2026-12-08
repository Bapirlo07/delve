// Wikidata lists used for questions. Shared by the daily generator and the database import.
// The import takes every list; the daily generator, used when there is no database, only those
// named in DIRECT_KEYS at the end of this file.
//
// Page views rank answers well only for long lists where knowledge really varies. Topics most
// people know almost completely (countries, capitals, US states) live in the hand-ranked bank,
// because page views there mostly measure what's in the news.
//
// Fields:
//   key         stable id; the question slug is "wd-<key>"
//   q           question text
//   category    category slug in the database
//   where       SPARQL pattern binding ?item (see sitelinks() and popular() below)
//   dropSuffix  optional: also accept the name without this ending ("Hokkaido Prefecture" -> "Hokkaido")
//   trimPatterns optional: regular expressions; the name with each match removed is also accepted
//   excludeLabel optional: regular expression; entities whose name matches are left out
//   surnames    optional: lists of people; also accept a surname that only one person in the list has
//   articleNames optional: name each answer by its English Wikipedia article and keep Wikidata's
//               label as another name. For species, which Wikidata often labels with the
//               scientific name ("Carcharhinus leucas") where the article says "Bull shark"
//   former      optional: keep items that have ended (a band that split up, a currency no longer
//               used, discontinued software). They are left out otherwise, which is right for
//               lists like prefectures, where an abolished one is no longer an answer
//   known       optional: a few answers everyone would give. If the list stops accepting one of
//               them it is skipped with a note, because Wikidata has re-filed something and the
//               pattern needs another look
//   minAnswers  optional: fewer usable answers than this and the list is skipped (default 25)
//   difficulty  optional: 1 easy (most people can name several), 2 medium (most can name one or
//               two), 3 hard (many can name none). Set when the question is created, and once
//               more when the list is given a different difficulty; a change an editor makes in
//               between, or made before lists stated one, stands. Without it, a list with many well-known answers counts as easy,
//               which is every long list, so the daily's mix of easy, medium and hard questions
//               needs lists that say when they are not.
//
// Wikidata ids used: P31 instance of, P279 subclass of, P39 position held, P166 award received,
// P272 production company, P1086 atomic number, P106 occupation, P118 league, P175 performer,
// P179 part of the series, P1080 from narrative universe, P50 author, P7937 form of creative
// work, P36 capital, P136 genre, P171 parent taxon, P105 taxon rank (Q7432 species, Q34740
// genus), P54 member of sports team, P1049 worshipped by, P536 and P597 ATP and WTA player IDs,
// P1967 BoxRec boxer ID, P3647 NBA player ID.
//
// What makes a list worth having: it has to accept the answers people give first. A player who
// types "Messi" for a footballer and is told it is wrong will not come back. Before adding a
// list, look at what it returns (deno task import-wikidata --local --only <key>), check that the
// obvious answers are there, and put a few of them in `known` so the import notices if they go.
// What went wrong with lists that were tried:
//
// - Things are filed under a narrower class than the one asked for. Trafalgar is a "naval
//   battle", Buckingham Palace a "royal palace", spaghetti a "type of pasta". Follow subclasses
//   (wdt:P31/wdt:P279*), or name the classes, and look at what that lets in.
// - Or under no class that fits. Sicily and Cuba are a region and a country, not islands; One
//   Direction is a "musical group", not a boy band; Dragon Ball is a "media franchise". Such
//   lists (islands, boy bands, manga, minerals, space probes, World Heritage Sites) are not here.
// - wdt: gives only the statements marked as the ones to prefer. A footballer whose current club
//   is marked that way has no national team under wdt:P54. p:P54/ps:P54 gives every statement.
// - Things that have ended are left out unless the list says `former`: bands that split up, old
//   currencies, discontinued software.
// - People with an occupation include anyone famous who also did it (Pelé is a composer). An
//   identifier that only the real ones have (an ATP player ID, a national team) works better.
// - The built-in bank (js/questions.js) may already ask it. Its questions are ranked by hand and
//   stay; a list with the same question could not be approved next to it (Greek gods), or would
//   put the question in the game twice (moons).
//
// How well known an item is: the number of Wikipedias and sister projects with a page on it.
// Two ways to ask for "at least n", and which one a list uses matters:
//
// sitelinks(n) goes after the list's own pattern, so every item of the class is looked at. Right
// for a class of up to some tens of thousands (dog breeds, football clubs).
//
// popular(n, pattern) starts from the items with n pages or more, about 50,000 of them at 60,
// and keeps those the pattern fits. Right for a very large class with a high bar (430,000
// rivers, over a million paintings), where looking at every item takes the query service longer
// than the 60 seconds it allows. It tells the service to keep the order written.
const sitelinks = n => `wikibase:sitelinks ?sl. FILTER(?sl >= ${n})`;
const popular = (n, pattern) => `hint:Query hint:optimizer "None". ?item wikibase:sitelinks ?sl. hint:Prior hint:rangeSafe true. FILTER(?sl >= ${n}) ${pattern}`;

// A real person. Lists of office holders need it: Wikidata gives fictional presidents and prime
// ministers the same office as real ones ("Thor" has been president of the United States).
const HUMAN = 'wdt:P31 wd:Q5.';

// People with an occupation, as widely covered as asked. From 60 pages up there are few enough
// of them in all of Wikidata to start from those (see popular above).
const people = (job, n) => (n >= 60
  ? popular(n, `?item wdt:P106 wd:${job}; ${HUMAN}`)
  : `?item wdt:P106 wd:${job}; wdt:P31 wd:Q5; ${sitelinks(n)}`);

const FILM = 'wdt:P31/wdt:P279* wd:Q11424';
// Songs are filed as a song, a single or a musical work, depending on who entered them.
const songsBy = (artist, n) => `VALUES ?kind { wd:Q7366 wd:Q134556 wd:Q105543609 } ?item wdt:P175 wd:${artist}; wdt:P31 ?kind; ${sitelinks(n)}`;
// Characters of a fictional universe, filed as a literary character or a film character. (Asking
// for every kind of fictional character instead takes the query service past its time limit.)
const charactersOf = (universe, n) => `VALUES ?kind { wd:Q3658341 wd:Q15773347 } ?item wdt:P1080 wd:${universe}; wdt:P31 ?kind; ${sitelinks(n)}`;

export const CATEGORIES = [
  { key: 'elements', q: 'Name a chemical element', category: 'science', difficulty: 1, where: '?item wdt:P31 wd:Q11344; wdt:P1086 ?z. FILTER(?z >= 1 && ?z <= 118)' },
  { key: 'dog-breeds', q: 'Name a dog breed', category: 'nature', difficulty: 1, where: `?item wdt:P31 wd:Q39367; ${sitelinks(8)}` },
  { key: 'cat-breeds', q: 'Name a cat breed', category: 'nature', difficulty: 2, where: `?item wdt:P31 wd:Q43577; ${sitelinks(5)}` },
  { key: 'constellations', q: 'Name a constellation', category: 'science', difficulty: 2, where: '?item wdt:P31 wd:Q8928.' },
  { key: 'japan-prefectures', q: 'Name a prefecture of Japan', category: 'geography', difficulty: 3, where: '?item wdt:P31 wd:Q50337.', dropSuffix: ' Prefecture' },
  { key: 'pixar-films', q: 'Name a Pixar feature film', category: 'entertainment', difficulty: 1, where: `?item wdt:P272 wd:Q127552; ${FILM}.` },
  { key: 'nobel-physics', q: 'Name a winner of the Nobel Prize in Physics', category: 'history', difficulty: 3, where: '?item wdt:P166 wd:Q38104.', surnames: true },
  { key: 'us-presidents', q: 'Name a president of the United States', category: 'history', difficulty: 1, where: `?item wdt:P39 wd:Q11696; ${HUMAN}`, surnames: true },
  { key: 'uk-prime-ministers', q: 'Name a prime minister of the United Kingdom', category: 'history', difficulty: 2, where: `?item wdt:P39 wd:Q14211; ${HUMAN}`, surnames: true },
  { key: 'roman-emperors', q: 'Name a Roman emperor', category: 'history', difficulty: 2, where: `?item wdt:P39 wd:Q842606; ${HUMAN}` },
  { key: 'volcanoes', q: 'Name a volcano', category: 'geography', difficulty: 2, where: `?item wdt:P31/wdt:P279* wd:Q8072; ${sitelinks(25)}` },
  { key: 'programming-languages', q: 'Name a programming language', category: 'computing', difficulty: 2, where: `?item wdt:P31/wdt:P279* wd:Q9143; ${sitelinks(20)}` },
  { key: 'nobel-literature', q: 'Name a winner of the Nobel Prize in Literature', category: 'history', difficulty: 3, where: '?item wdt:P166 wd:Q37922.', surnames: true },
  { key: 'nobel-peace', q: 'Name a winner of the Nobel Peace Prize', category: 'history', difficulty: 2, where: '?item wdt:P166 wd:Q35637.' },
  { key: 'nobel-chemistry', q: 'Name a winner of the Nobel Prize in Chemistry', category: 'history', difficulty: 3, where: '?item wdt:P166 wd:Q44585.', surnames: true },
  { key: 'best-picture', q: 'Name a film that won the Oscar for Best Picture', category: 'entertainment', difficulty: 1, where: '?item wdt:P166 wd:Q102427.' },
  { key: 'popes', q: 'Name a pope', category: 'history', difficulty: 2, where: `?item wdt:P39 wd:Q19546; ${HUMAN}` },
  { key: 'ghibli-films', q: 'Name a Studio Ghibli film', category: 'entertainment', difficulty: 2, where: `?item wdt:P272 wd:Q182950; ${FILM}.` },
  { key: 'rivers', q: 'Name a river', category: 'geography', difficulty: 1, where: popular(70, '?item wdt:P31 wd:Q4022.') },
  {
    key: 'football-clubs', q: 'Name a football club', category: 'sport', difficulty: 1,
    where: `?item wdt:P31 wd:Q476028; ${sitelinks(45)}`,
    // "Manchester United F.C." -> also accept "Manchester United"; "FC Porto" -> "Porto".
    trimPatterns: [/\s+(A\.?F\.?C\.?|F\.?C\.?|C\.?F\.?|K\.?V\.?|S\.?C\.?)$/i, /^(F\.?C\.?|A\.?C\.?|S\.?K\.?|P\.?F\.?C\.?|A\.?F\.?C\.?)\s+/i],
  },
  {
    key: 'operating-systems', q: 'Name an operating system', category: 'computing', difficulty: 2,
    // Leave out individual releases ("Windows 7", "Android Oreo") so one operating system can't be
    // answered many times over: items that are a software version (Q20826013), and numbered names.
    where: `?item wdt:P31/wdt:P279* wd:Q9135; ${sitelinks(25)} FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q20826013 }`,
    excludeLabel: /\d/,
  },

  // From here on the lists are grouped by category.

  // Sport
  { key: 'nba-teams', q: 'Name an NBA team', category: 'sport', difficulty: 2, where: '?item wdt:P31 wd:Q13393265; wdt:P118 wd:Q155223.', known: ['Los Angeles Lakers', 'Boston Celtics', 'Chicago Bulls', 'Golden State Warriors'] },
  { key: 'nfl-teams', q: 'Name an NFL team', category: 'sport', difficulty: 2, where: '?item wdt:P31 wd:Q17156793; wdt:P118 wd:Q1215884.', known: ['Dallas Cowboys', 'New England Patriots', 'Green Bay Packers', 'Kansas City Chiefs'] },
  { key: 'mlb-teams', q: 'Name a Major League Baseball team', category: 'sport', difficulty: 3, where: '?item wdt:P31 wd:Q13027888; wdt:P118 wd:Q1163715.', known: ['New York Yankees', 'Boston Red Sox', 'Los Angeles Dodgers', 'Chicago Cubs'] },
  { key: 'nhl-teams', q: 'Name an NHL team', category: 'sport', difficulty: 3, where: '?item wdt:P31 wd:Q4498974; wdt:P118 wd:Q1215892.', known: ['Toronto Maple Leafs', 'Montreal Canadiens', 'New York Rangers', 'Boston Bruins'] },
  { key: 'ballon-dor', q: "Name a winner of the Ballon d'Or", category: 'sport', difficulty: 2, where: '?item wdt:P166 wd:Q166177.', articleNames: true, known: ['Lionel Messi', 'Cristiano Ronaldo', 'Zinedine Zidane', 'Ronaldinho'] },
  { key: 'f1-drivers', q: 'Name a Formula One driver', category: 'sport', difficulty: 2, where: people('Q10841764', 35), articleNames: true, known: ['Lewis Hamilton', 'Michael Schumacher', 'Ayrton Senna', 'Max Verstappen'] },
  { key: 'snooker-players', q: 'Name a snooker player', category: 'sport', difficulty: 3, where: people('Q17165321', 20), articleNames: true, known: ["Ronnie O'Sullivan", 'Stephen Hendry', 'Steve Davis', 'Judd Trump'] },
  { key: 'martial-arts', q: 'Name a martial art', category: 'sport', difficulty: 2, where: `?item (wdt:P31|wdt:P279)/wdt:P279* wd:Q11417; ${sitelinks(25)}`, known: ['Karate', 'Judo', 'Taekwondo', 'Kung fu'] },
  // Wikidata has two classes for a sport; baseball is only in the second.
  { key: 'sports', q: 'Name a sport', category: 'sport', difficulty: 1, where: `VALUES ?kind { wd:Q31629 wd:Q349 } ?item wdt:P31 ?kind; ${sitelinks(50)}`, known: ['Football', 'Basketball', 'Tennis', 'Cricket'] },
  {
    key: 'footballers', q: 'Name a footballer', category: 'sport', difficulty: 1,
    // Someone who has played for a national team. p:P54 rather than wdt:P54: the short form gives
    // only the current club of a player whose current club is marked as the one to prefer, which
    // would leave out everyone still playing.
    where: popular(65, '?item wdt:P106 wd:Q937857; wdt:P31 wd:Q5; p:P54/ps:P54 ?team. ?team wdt:P31/wdt:P279* wd:Q6979593.'),
    articleNames: true,
    known: ['Lionel Messi', 'Cristiano Ronaldo', 'Pelé', 'Diego Maradona'],
  },
  { key: 'nba-mvp', q: 'Name a winner of the NBA Most Valuable Player award', category: 'sport', difficulty: 3, where: '?item wdt:P166 wd:Q222047.', articleNames: true, known: ['Michael Jordan', 'LeBron James', 'Stephen Curry', 'Magic Johnson'] },
  { key: 'chess-openings', q: 'Name a chess opening', category: 'sport', difficulty: 3, where: `?item (wdt:P31|wdt:P279)/wdt:P279* wd:Q103632; ${sitelinks(8)}`, known: ['Sicilian Defence', "Queen's Gambit", 'Ruy Lopez', 'French Defence'] },
  { key: 'stadiums', q: 'Name a stadium', category: 'sport', difficulty: 2, where: `?item wdt:P31/wdt:P279* wd:Q483110; ${sitelinks(45)}`, trimPatterns: [/\s+Stadium$/i], former: true, known: ['Wembley Stadium', 'Camp Nou', 'Old Trafford', 'Maracanã'] },
  { key: 'f1-circuits', q: 'Name a motor racing circuit', category: 'sport', difficulty: 2, where: `?item wdt:P31/wdt:P279* wd:Q2338524; ${sitelinks(25)}`, trimPatterns: [/\s+Circuit$/i], known: ['Silverstone', 'Monza', 'Circuit de Monaco', 'Spa-Francorchamps'] },
  { key: 'wrestlers', q: 'Name a professional wrestler', category: 'sport', difficulty: 2, where: people('Q13474373', 30), articleNames: true, known: ['Hulk Hogan', 'John Cena', 'Dwayne Johnson', 'The Undertaker'] },
  { key: 'boxers', q: 'Name a boxer', category: 'sport', difficulty: 2, where: `?item wdt:P1967 []; wdt:P31 wd:Q5; ${sitelinks(22)}`, articleNames: true, known: ['Muhammad Ali', 'Mike Tyson', 'Floyd Mayweather Jr.', 'Manny Pacquiao'] },
  { key: 'tennis-players', q: 'Name a tennis player', category: 'sport', difficulty: 1, where: popular(50, '?item wdt:P536|wdt:P597 []; wdt:P31 wd:Q5.'), articleNames: true, known: ['Roger Federer', 'Rafael Nadal', 'Novak Djokovic', 'Serena Williams'] },
  { key: 'basketball-players', q: 'Name a basketball player', category: 'sport', difficulty: 2, where: popular(45, '?item wdt:P3647 []; wdt:P31 wd:Q5.'), articleNames: true, known: ['Michael Jordan', 'LeBron James', 'Kobe Bryant', 'Stephen Curry'] },

  // Computing
  { key: 'web-browsers', q: 'Name a web browser', category: 'computing', difficulty: 2, where: `?item wdt:P31 wd:Q6368; ${sitelinks(20)} FILTER NOT EXISTS { ?item wdt:P31/wdt:P279* wd:Q20826013 }`, excludeLabel: /\d/, former: true, known: ['Google Chrome', 'Firefox', 'Safari', 'Microsoft Edge'] },
  { key: 'linux-distros', q: 'Name a Linux distribution', category: 'computing', difficulty: 3, where: `?item wdt:P31 wd:Q131669; ${sitelinks(15)}`, former: true, known: ['Ubuntu', 'Debian', 'Fedora', 'Arch Linux'] },
  // A developer or a publisher: Rockstar Games is filed only as a publisher.
  { key: 'game-developers', q: 'Name a video game company', category: 'computing', difficulty: 2, where: `VALUES ?kind { wd:Q210167 wd:Q1137109 } ?item wdt:P31 ?kind; ${sitelinks(30)}`, former: true, known: ['Nintendo', 'Electronic Arts', 'Ubisoft', 'Rockstar Games'] },
  { key: 'turing-award', q: 'Name a winner of the Turing Award', category: 'computing', difficulty: 3, where: '?item wdt:P166 wd:Q185667.', surnames: true, articleNames: true, known: ['Tim Berners-Lee', 'Donald Knuth', 'Edsger W. Dijkstra', 'Geoffrey Hinton'] },
  { key: 'video-games', q: 'Name a video game', category: 'computing', difficulty: 1, where: popular(45, '?item wdt:P31 wd:Q7889.'), known: ['Minecraft', 'Tetris', 'Grand Theft Auto V', 'Fortnite'] },

  // Nature
  { key: 'horse-breeds', q: 'Name a horse breed', category: 'nature', difficulty: 3, where: `?item wdt:P31 wd:Q1160573; ${sitelinks(10)}`, trimPatterns: [/\s+(horse|pony)$/i], articleNames: true, known: ['Arabian', 'Thoroughbred', 'Clydesdale', 'Shire'] },
  { key: 'sharks', q: 'Name a species of shark', category: 'nature', difficulty: 2, where: `?item wdt:P171* wd:Q7372; wdt:P105 wd:Q7432; ${sitelinks(30)}`, articleNames: true, known: ['Great white shark', 'Tiger shark', 'Bull shark', 'Whale shark'] },
  { key: 'whales', q: 'Name a species of whale or dolphin', category: 'nature', difficulty: 2, where: `?item wdt:P171* wd:Q160; wdt:P105 wd:Q7432; ${sitelinks(35)}`, articleNames: true, known: ['Blue whale', 'Humpback whale', 'Orca', 'Sperm whale'] },
  // Species and genera: people answer "gorilla" and "baboon", which are genera.
  { key: 'primates', q: 'Name a monkey or ape', category: 'nature', difficulty: 2, where: `?item wdt:P171* wd:Q7380; wdt:P105 ?rank; ${sitelinks(40)} FILTER(?rank IN (wd:Q7432, wd:Q34740))`, articleNames: true, known: ['Chimpanzee', 'Gorilla', 'Bonobo', 'Orangutan'] },
  { key: 'wild-cats', q: 'Name a species of wild cat', category: 'nature', difficulty: 2, where: `?item wdt:P171* wd:Q25265; wdt:P105 wd:Q7432; ${sitelinks(30)}`, articleNames: true, known: ['Lion', 'Tiger', 'Leopard', 'Jaguar'] },
  { key: 'grapes', q: 'Name a wine grape variety', category: 'nature', difficulty: 3, where: `?item wdt:P31 wd:Q958314; ${sitelinks(15)}`, known: ['Merlot', 'Cabernet Sauvignon', 'Chardonnay', 'Pinot noir'] },

  // Science
  { key: 'phobias', q: 'Name a phobia', category: 'science', difficulty: 2, where: `?item wdt:P31|wdt:P279 wd:Q175854; ${sitelinks(8)}`, known: ['Arachnophobia', 'Claustrophobia', 'Agoraphobia', 'Acrophobia'] },
  { key: 'astronauts', q: 'Name an astronaut', category: 'science', difficulty: 2, where: people('Q11631', 28), surnames: true, articleNames: true, known: ['Neil Armstrong', 'Buzz Aldrin', 'Yuri Gagarin', 'Valentina Tereshkova'] },
  { key: 'nobel-medicine', q: 'Name a winner of the Nobel Prize in Physiology or Medicine', category: 'science', difficulty: 3, where: '?item wdt:P166 wd:Q80061.', surnames: true, articleNames: true, known: ['Alexander Fleming', 'Ivan Pavlov', 'Robert Koch', 'James Watson'] },
  { key: 'fields-medal', q: 'Name a winner of the Fields Medal', category: 'science', difficulty: 3, where: '?item wdt:P166 wd:Q28835.', surnames: true, articleNames: true, known: ['Terence Tao', 'Grigori Perelman', 'Maryam Mirzakhani', 'Cédric Villani'] },

  // Geography
  { key: 'us-national-parks', q: 'Name a national park in the United States', category: 'geography', difficulty: 2, where: '?item wdt:P31 wd:Q34918903.', trimPatterns: [/\s+National Park( and Preserve)?$/i], known: ['Yellowstone', 'Yosemite', 'Grand Canyon', 'Zion'] },
  { key: 'us-state-capitals', q: 'Name the capital city of a US state', category: 'geography', difficulty: 2, where: '?state wdt:P31 wd:Q35657; wdt:P36 ?item.', known: ['Sacramento', 'Austin', 'Albany', 'Boston'] },
  { key: 'india-states', q: 'Name a state of India', category: 'geography', difficulty: 3, where: '?item wdt:P31 wd:Q12443800.', known: ['Kerala', 'Goa', 'Punjab', 'Tamil Nadu'] },
  { key: 'swiss-cantons', q: 'Name a canton of Switzerland', category: 'geography', difficulty: 3, where: '?item wdt:P31 wd:Q23058.', trimPatterns: [/^Canton of (the )?/i], known: ['Zürich', 'Geneva', 'Bern', 'Vaud'] },
  { key: 'mexico-states', q: 'Name a state of Mexico', category: 'geography', difficulty: 3, where: '?item wdt:P31 wd:Q15149663.', known: ['Jalisco', 'Yucatán', 'Chihuahua', 'Oaxaca'] },
  { key: 'brazil-states', q: 'Name a state of Brazil', category: 'geography', difficulty: 3, where: '?item wdt:P31 wd:Q20617590.', known: ['São Paulo', 'Rio de Janeiro', 'Bahia', 'Amazonas'] },
  { key: 'deserts', q: 'Name a desert', category: 'geography', difficulty: 2, where: `?item wdt:P31 wd:Q8514; ${sitelinks(25)}`, known: ['Sahara', 'Gobi Desert', 'Kalahari Desert', 'Atacama Desert'] },
  { key: 'seas', q: 'Name a sea', category: 'geography', difficulty: 1, where: `?item wdt:P31/wdt:P279* wd:Q165; ${sitelinks(40)}`, known: ['Mediterranean Sea', 'Black Sea', 'Red Sea', 'Caribbean Sea'] },
  { key: 'mountain-ranges', q: 'Name a mountain range', category: 'geography', difficulty: 2, where: `?item wdt:P31 wd:Q46831; ${sitelinks(45)}`, known: ['Alps', 'Himalayas', 'Andes', 'Rocky Mountains'] },
  { key: 'waterfalls', q: 'Name a waterfall', category: 'geography', difficulty: 3, where: `?item wdt:P31 wd:Q34038; ${sitelinks(20)}`, known: ['Niagara Falls', 'Victoria Falls', 'Angel Falls', 'Iguazu Falls'] },
  { key: 'skyscrapers', q: 'Name a skyscraper', category: 'geography', difficulty: 2, where: `?item wdt:P31 wd:Q11303; ${sitelinks(30)}`, former: true, known: ['Burj Khalifa', 'Empire State Building', 'Chrysler Building', 'Shard'] },
  { key: 'airports', q: 'Name an airport', category: 'geography', difficulty: 1, where: `?item wdt:P31 wd:Q644371; ${sitelinks(45)}`, trimPatterns: [/\s+(International )?Airport$/i], articleNames: true, known: ['Heathrow Airport', 'John F. Kennedy International Airport', 'Los Angeles International Airport', 'Charles de Gaulle Airport'] },
  { key: 'canals', q: 'Name a canal', category: 'geography', difficulty: 3, where: `?item wdt:P31/wdt:P279* wd:Q12284; ${sitelinks(25)}`, known: ['Suez Canal', 'Panama Canal', 'Grand Canal', 'Erie Canal'] },
  { key: 'straits', q: 'Name a strait', category: 'geography', difficulty: 3, where: `?item wdt:P31 wd:Q37901; ${sitelinks(40)}`, trimPatterns: [/^Strait of\s+/i, /\s+Strait$/i], known: ['Strait of Gibraltar', 'Bosporus', 'Bering Strait', 'Strait of Hormuz'] },
  { key: 'peninsulas', q: 'Name a peninsula', category: 'geography', difficulty: 2, where: `?item wdt:P31 wd:Q34763; ${sitelinks(40)}`, known: ['Iberian Peninsula', 'Arabian Peninsula', 'Korean Peninsula', 'Crimea'] },
  { key: 'bridges', q: 'Name a bridge', category: 'geography', difficulty: 2, where: `?item wdt:P31/wdt:P279* wd:Q12280; ${sitelinks(30)}`, known: ['Golden Gate Bridge', 'Brooklyn Bridge', 'Tower Bridge', 'London Bridge'] },
  { key: 'mountains', q: 'Name a mountain', category: 'geography', difficulty: 1, where: popular(60, '?item wdt:P31/wdt:P279* wd:Q8502.'), known: ['Mount Everest', 'K2', 'Kilimanjaro', 'Mont Blanc'] },

  // History
  { key: 'us-vice-presidents', q: 'Name a vice president of the United States', category: 'history', difficulty: 3, where: `?item wdt:P39 wd:Q11699; ${HUMAN}`, surnames: true, articleNames: true, known: ['Kamala Harris', 'Joe Biden', 'Mike Pence', 'Dick Cheney'] },
  {
    key: 'british-monarchs', q: 'Name a king or queen of England or Britain', category: 'history', difficulty: 2,
    // Four offices: monarch of England, of Great Britain, of the United Kingdom of Great Britain
    // and Ireland (Victoria is filed only under this one) and of the United Kingdom.
    where: `VALUES ?pos { wd:Q18810062 wd:Q110324075 wd:Q111722535 wd:Q9134365 } ?item wdt:P39 ?pos; ${HUMAN}`,
    // "Anne, Queen of Great Britain" -> also accept "Anne".
    trimPatterns: [/,?\s+(King |Queen )?of (England|Great Britain|the United Kingdom|Scotland)$/i],
    articleNames: true,
    known: ['Victoria', 'Elizabeth II', 'Henry VIII', 'Elizabeth I'],
  },
  { key: 'australia-prime-ministers', q: 'Name a prime minister of Australia', category: 'history', difficulty: 3, where: `?item wdt:P39 wd:Q319145; ${HUMAN}`, surnames: true, articleNames: true, known: ['Anthony Albanese', 'Scott Morrison', 'Julia Gillard', 'Kevin Rudd'] },
  { key: 'france-presidents', q: 'Name a president of France', category: 'history', difficulty: 3, where: `?item wdt:P39 wd:Q191954; ${HUMAN}`, surnames: true, minAnswers: 20, articleNames: true, known: ['Emmanuel Macron', 'Charles de Gaulle', 'Nicolas Sarkozy', 'François Hollande'] },
  { key: 'pharaohs', q: 'Name a pharaoh of ancient Egypt', category: 'history', difficulty: 3, where: `?item wdt:P39 wd:Q37110; wdt:P31 wd:Q5; ${sitelinks(30)}`, known: ['Tutankhamun', 'Ramesses II', 'Cleopatra', 'Khufu'] },
  { key: 'roman-gods', q: 'Name a Roman god or goddess', category: 'history', difficulty: 2, where: '?item wdt:P31 wd:Q11688446.', known: ['Jupiter', 'Mars', 'Venus', 'Neptune'] },
  { key: 'norse-gods', q: 'Name a Norse god or goddess', category: 'history', difficulty: 2, where: '?item wdt:P31 wd:Q16513881.', known: ['Odin', 'Thor', 'Loki', 'Freyja'] },
  // Filed as an Egyptian deity, or worshipped in the ancient Egyptian religion (Horus is a "war
  // deity"). Not people: Julius Caesar was worshipped there too.
  { key: 'egyptian-gods', q: 'Name an ancient Egyptian god or goddess', category: 'history', difficulty: 2, where: '{ ?item wdt:P31 wd:Q146083 } UNION { ?item wdt:P1049 wd:Q447131 } FILTER NOT EXISTS { ?item wdt:P31 wd:Q5 }', known: ['Ra', 'Anubis', 'Osiris', 'Isis'] },
  { key: 'pirates', q: 'Name a pirate', category: 'history', difficulty: 3, where: people('Q10729326', 20), articleNames: true, known: ['Blackbeard', 'William Kidd', 'Anne Bonny', 'Henry Morgan'] },
  { key: 'nobel-economics', q: 'Name a winner of the Nobel Prize in Economics', category: 'history', difficulty: 3, where: '?item wdt:P166 wd:Q47170.', surnames: true, articleNames: true, known: ['Milton Friedman', 'Paul Krugman', 'John Nash', 'Daniel Kahneman'] },
  { key: 'revolutions', q: 'Name a revolution', category: 'history', difficulty: 2, where: `?item wdt:P31 wd:Q10931; ${sitelinks(40)}`, former: true, known: ['French Revolution', 'Russian Revolution', 'American Revolution', 'Cuban Revolution'] },
  { key: 'treaties', q: 'Name a treaty', category: 'history', difficulty: 3, where: `?item wdt:P31/wdt:P279* wd:Q131569; ${sitelinks(40)}`, former: true, known: ['Treaty of Versailles', 'Treaty of Tordesillas', 'Maastricht Treaty', 'North Atlantic Treaty'] },
  { key: 'castles', q: 'Name a castle', category: 'history', difficulty: 2, where: `?item wdt:P31/wdt:P279* wd:Q23413; ${sitelinks(30)}`, former: true, known: ['Windsor Castle', 'Neuschwanstein Castle', 'Edinburgh Castle', 'Prague Castle'] },
  // p:P31 rather than wdt:P31: Schönbrunn's preferred class hides that it is a palace.
  { key: 'palaces', q: 'Name a palace', category: 'history', difficulty: 2, where: `?item p:P31/ps:P31/wdt:P279* wd:Q16560; ${sitelinks(35)}`, former: true, known: ['Buckingham Palace', 'Palace of Versailles', 'Alhambra', 'Forbidden City'] },
  { key: 'cathedrals', q: 'Name a cathedral', category: 'history', difficulty: 2, where: `?item wdt:P31/wdt:P279* wd:Q2977; ${sitelinks(45)}`, known: ['Notre-Dame de Paris', "St Paul's Cathedral", 'Cologne Cathedral', 'Milan Cathedral'] },
  { key: 'wars', q: 'Name a war', category: 'history', difficulty: 1, where: popular(60, '?item wdt:P31/wdt:P279* wd:Q198.'), known: ['World War II', 'World War I', 'Vietnam War', 'Korean War'] },
  {
    key: 'battles', q: 'Name a battle', category: 'history', difficulty: 2,
    // A battle, a naval battle, a siege or an air battle. Trafalgar and Midway are filed only as
    // naval battles, and asking for every kind of battle takes the query service too long.
    where: popular(50, '?item wdt:P31 ?kind. FILTER(?kind IN (wd:Q178561, wd:Q1261499, wd:Q188055, wd:Q830494))'),
    // "Battle of Waterloo" -> also accept "Waterloo".
    trimPatterns: [/^(Battle|Siege) of (the )?/i],
    known: ['Battle of Waterloo', 'Battle of Hastings', 'Battle of Stalingrad', 'Battle of Gettysburg'],
  },

  // Entertainment
  { key: 'best-actor', q: 'Name a winner of the Oscar for Best Actor', category: 'entertainment', difficulty: 2, where: '?item wdt:P166 wd:Q103916; wdt:P31 wd:Q5.', articleNames: true, known: ['Leonardo DiCaprio', 'Tom Hanks', 'Daniel Day-Lewis', 'Anthony Hopkins'] },
  { key: 'best-actress', q: 'Name a winner of the Oscar for Best Actress', category: 'entertainment', difficulty: 2, where: '?item wdt:P166 wd:Q103618; wdt:P31 wd:Q5.', articleNames: true, known: ['Meryl Streep', 'Katharine Hepburn', 'Frances McDormand', 'Emma Stone'] },
  { key: 'best-director', q: 'Name a winner of the Oscar for Best Director', category: 'entertainment', difficulty: 2, where: '?item wdt:P166 wd:Q103360; wdt:P31 wd:Q5.', surnames: true, articleNames: true, known: ['Steven Spielberg', 'Martin Scorsese', 'Christopher Nolan', 'James Cameron'] },
  { key: 'dreamworks-films', q: 'Name a DreamWorks Animation film', category: 'entertainment', difficulty: 2, where: `?item wdt:P272 wd:Q500088; ${FILM}; ${sitelinks(25)}`, known: ['Shrek', 'Kung Fu Panda', 'How to Train Your Dragon', 'Madagascar'] },
  { key: 'bond-films', q: 'Name a James Bond film', category: 'entertainment', difficulty: 2, where: `?item wdt:P179 wd:Q2484680; ${FILM}.`, minAnswers: 20, known: ['Goldfinger', 'Skyfall', 'Casino Royale', 'Dr. No'] },
  { key: 'mcu-films', q: 'Name a Marvel Cinematic Universe film', category: 'entertainment', difficulty: 1, where: `?item wdt:P179 wd:Q642878; ${FILM}.`, known: ['Iron Man', 'The Avengers', 'Black Panther', 'Avengers: Endgame'] },
  { key: 'beatles-songs', q: 'Name a song by the Beatles', category: 'entertainment', difficulty: 1, where: songsBy('Q1299', 10), known: ['Hey Jude', 'Yesterday', 'Let It Be', 'Come Together'] },
  { key: 'queen-songs', q: 'Name a song by Queen', category: 'entertainment', difficulty: 2, where: songsBy('Q15862', 8), known: ['Bohemian Rhapsody', 'We Will Rock You', 'We Are the Champions', "Don't Stop Me Now"] },
  { key: 'abba-songs', q: 'Name a song by ABBA', category: 'entertainment', difficulty: 2, where: songsBy('Q18233', 8), known: ['Dancing Queen', 'Mamma Mia', 'Waterloo', 'Take a Chance on Me'] },
  { key: 'christie-novels', q: 'Name a novel by Agatha Christie', category: 'entertainment', difficulty: 3, where: '?item wdt:P50 wd:Q35064; wdt:P7937 wd:Q8261.', known: ['Murder on the Orient Express', 'And Then There Were None', 'Death on the Nile', 'The Murder of Roger Ackroyd'] },
  { key: 'king-novels', q: 'Name a novel by Stephen King', category: 'entertainment', difficulty: 2, where: '?item wdt:P50 wd:Q39829; wdt:P7937 wd:Q8261.', known: ['It', 'The Shining', 'Carrie', 'Misery'] },
  { key: 'harry-potter', q: 'Name a Harry Potter character', category: 'entertainment', difficulty: 1, where: charactersOf('Q5410773', 8), known: ['Harry Potter', 'Hermione Granger', 'Ron Weasley', 'Albus Dumbledore'] },
  { key: 'tolkien', q: "Name a character from Tolkien's Middle-earth", category: 'entertainment', difficulty: 2, where: charactersOf('Q81738', 10), known: ['Frodo Baggins', 'Gandalf', 'Aragorn', 'Legolas'] },
  { key: 'star-wars', q: 'Name a Star Wars character', category: 'entertainment', difficulty: 1, where: charactersOf('Q19786052', 10), known: ['Luke Skywalker', 'Darth Vader', 'Han Solo', 'Yoda'] },
  { key: 'pokemon', q: 'Name a Pokémon', category: 'entertainment', difficulty: 1, where: `?item wdt:P31/wdt:P279* wd:Q3966183; ${sitelinks(12)}`, known: ['Pikachu', 'Charizard', 'Bulbasaur', 'Squirtle'] },
  // Cheers is filed as a comedy series, not a sitcom, so it is named here.
  { key: 'sitcoms', q: 'Name a sitcom', category: 'entertainment', difficulty: 1, where: `{ ?item wdt:P136 wd:Q170238; wdt:P31 wd:Q5398426 } UNION { VALUES ?item { wd:Q732063 } } ?item ${sitelinks(30)}`, known: ['Friends', 'Seinfeld', 'The Office', 'The Big Bang Theory'] },
  { key: 'board-games', q: 'Name a board game', category: 'entertainment', difficulty: 1, where: `?item (wdt:P31|wdt:P279)/wdt:P279* wd:Q131436; ${sitelinks(20)}`, known: ['Monopoly', 'Chess', 'Scrabble', 'Risk'] },
  // Samba is filed as a music genre, so it is named here.
  { key: 'dances', q: 'Name a dance', category: 'entertainment', difficulty: 1, where: `{ ?item wdt:P31 wd:Q107357104 } UNION { VALUES ?item { wd:Q11403 } } ?item ${sitelinks(25)}`, known: ['Tango', 'Waltz', 'Salsa', 'Ballet'] },
  // A novel, or a novel in three volumes (The Lord of the Rings).
  { key: 'novels', q: 'Name a novel', category: 'entertainment', difficulty: 1, where: popular(45, '?item wdt:P7937 ?form. FILTER(?form IN (wd:Q8261, wd:Q7797293))'), known: ['Nineteen Eighty-Four', 'Pride and Prejudice', 'The Great Gatsby', 'To Kill a Mockingbird'] },

  // General knowledge
  // A "type of pasta", something filed directly as pasta, or an Italian stuffed pasta. Lasagne is
  // filed as a dish, so it is named here.
  { key: 'pasta', q: 'Name a type of pasta', category: 'general-knowledge', difficulty: 2, where: `{ ?item wdt:P31 wd:Q2625877 } UNION { ?item wdt:P31|wdt:P279 wd:Q178 } UNION { ?item wdt:P31|wdt:P279 wd:Q83629834 } UNION { VALUES ?item { wd:Q20034 } } ?item ${sitelinks(8)}`, known: ['Spaghetti', 'Penne', 'Fusilli', 'Lasagne'] },
  { key: 'bread', q: 'Name a type of bread', category: 'general-knowledge', difficulty: 2, where: `?item (wdt:P31|wdt:P279)/wdt:P279? wd:Q7802; ${sitelinks(12)}`, trimPatterns: [/\s+bread$/i], known: ['Baguette', 'Sourdough', 'Ciabatta', 'Naan'] },
  { key: 'cakes', q: 'Name a type of cake', category: 'general-knowledge', difficulty: 2, where: `?item (wdt:P31|wdt:P279)/wdt:P279? wd:Q13276; ${sitelinks(10)}`, known: ['Cheesecake', 'Sponge cake', 'Carrot cake', 'Chocolate cake'] },
  // Wikidata has two items for a sandwich, and a BLT is filed under the other one. Three levels
  // down reaches a croque-monsieur (a ham and cheese sandwich, which is a ham sandwich).
  { key: 'sandwiches', q: 'Name a type of sandwich', category: 'general-knowledge', difficulty: 2, where: `{ ?item (wdt:P31|wdt:P279)/wdt:P279?/wdt:P279? wd:Q28803 } UNION { ?item (wdt:P31|wdt:P279)/wdt:P279?/wdt:P279? wd:Q111836983 } ?item ${sitelinks(8)}`, known: ['Hamburger', 'Club sandwich', 'BLT', 'Hot dog'] },
  { key: 'soups', q: 'Name a soup', category: 'general-knowledge', difficulty: 2, where: `?item (wdt:P31|wdt:P279)/wdt:P279? wd:Q41415; ${sitelinks(12)}`, known: ['Minestrone', 'Gazpacho', 'Borscht', 'Miso soup'] },
  // Three levels down reaches Tabasco (a hot sauce, which is a chilli sauce).
  { key: 'sauces', q: 'Name a sauce', category: 'general-knowledge', difficulty: 2, where: `?item (wdt:P31|wdt:P279)/wdt:P279?/wdt:P279? wd:Q178359; ${sitelinks(15)}`, known: ['Ketchup', 'Mayonnaise', 'Soy sauce', 'Pesto'] },
  // Hats and caps of any kind, and what is filed directly as headgear (beret, turban).
  { key: 'hats', q: 'Name a type of hat or headwear', category: 'general-knowledge', difficulty: 3, where: `{ ?item (wdt:P31|wdt:P279)/wdt:P279* wd:Q80151 } UNION { ?item (wdt:P31|wdt:P279)/wdt:P279* wd:Q6147804 } UNION { ?item wdt:P279 wd:Q14952 } ?item ${sitelinks(12)}`, known: ['Beret', 'Fedora', 'Top hat', 'Bowler hat'] },
  // A car maker or a car brand. Tesla and Peugeot are filed only as companies, so they are named.
  { key: 'car-makers', q: 'Name a car brand', category: 'general-knowledge', difficulty: 1, where: `{ VALUES ?kind { wd:Q786820 wd:Q10429667 } ?item wdt:P31 ?kind } UNION { VALUES ?item { wd:Q478214 wd:Q6742 } } ?item ${sitelinks(40)}`, former: true, known: ['Toyota', 'Ford', 'BMW', 'Mercedes-Benz'] },
  { key: 'currencies', q: 'Name a currency', category: 'general-knowledge', difficulty: 1, where: `?item wdt:P31 wd:Q8142; ${sitelinks(45)}`, former: true, known: ['United States dollar', 'Euro', 'Pound sterling', 'Japanese yen'] },
  { key: 'airlines', q: 'Name an airline', category: 'general-knowledge', difficulty: 1, where: `?item wdt:P31 wd:Q46970; ${sitelinks(50)}`, former: true, articleNames: true, known: ['British Airways', 'Lufthansa', 'Emirates', 'Ryanair'] },
  // Most well-known cocktails are filed as an "IBA official cocktail", not as a cocktail.
  { key: 'cocktails', q: 'Name a cocktail', category: 'general-knowledge', difficulty: 2, where: `{ ?item wdt:P31 wd:Q2536409 } UNION { ?item wdt:P31|wdt:P279 wd:Q134768 } ?item ${sitelinks(12)} FILTER(?item != wd:Q2536409)`, known: ['Martini', 'Mojito', 'Margarita', 'Cosmopolitan'] },
  { key: 'fast-food', q: 'Name a fast food chain', category: 'general-knowledge', difficulty: 1, where: `?item wdt:P31 wd:Q18509232; ${sitelinks(20)}`, known: ["McDonald's", 'Burger King', 'KFC', 'Subway'] },
  // p:P31 rather than wdt:P31: the Rijksmuseum's preferred class is "national museum".
  { key: 'art-museums', q: 'Name an art museum', category: 'general-knowledge', difficulty: 2, where: `?item p:P31/ps:P31/wdt:P279* wd:Q207694; ${sitelinks(40)}`, known: ['Louvre', 'Museum of Modern Art', 'Metropolitan Museum of Art', 'Uffizi'] },
  { key: 'writing-systems', q: 'Name an alphabet or writing system', category: 'general-knowledge', difficulty: 2, where: `?item wdt:P31/wdt:P279* wd:Q8192; ${sitelinks(50)}`, articleNames: true, known: ['Latin alphabet', 'Cyrillic script', 'Greek alphabet', 'Arabic alphabet'] },
];

export const categoryByKey = key => CATEGORIES.find(c => c.key === key);

// The lists the daily generator uses when there is no database (tools/generate-daily.mjs).
// Nothing reviews a list on that path: what Wikidata returns goes to players as it is. So it
// keeps to the lists that were played that way before there was a database. The others reach
// players only through the import and an admin's approval, which is where an answer that does
// not belong (a taco among the sandwiches) is switched off.
export const DIRECT_KEYS = [
  'elements', 'dog-breeds', 'cat-breeds', 'constellations', 'japan-prefectures', 'pixar-films', 'nobel-physics',
  'us-presidents', 'uk-prime-ministers', 'roman-emperors', 'volcanoes', 'programming-languages', 'nobel-literature',
  'nobel-peace', 'nobel-chemistry', 'best-picture', 'popes', 'ghibli-films', 'rivers', 'football-clubs', 'operating-systems',
];
export const DIRECT = CATEGORIES.filter(c => DIRECT_KEYS.includes(c.key));
