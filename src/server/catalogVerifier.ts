/**
 * Real-World Catalog Verifier & Free Pre-Discovery Engine for "The Page of You"
 *
 * 1. Pre-discovers real-world, commercially released cultural leads from free
 *    authoritative public APIs (Open Library, Deezer, Wikipedia, Art Institute of
 *    Chicago, The Met Museum) so non-curated names like "Gregor" reliably surface
 *    genuine buyable works across books, songs, films, video games, and fine art.
 *
 * 2. Strictly verifies every AI-suggested cultural reference against real-world
 *    catalog APIs BEFORE any entry is shown to users or persisted to cache/Firestore.
 *
 * Fail-closed policy: if no real-world catalog confirms an item exists, it is
 * silently dropped so fabricated products can never appear on the site.
 */

export type VerifiableCategory = 'books' | 'songs' | 'movies' | 'games' | 'art';

export interface VerifiedBookLead {
  title: string;
  author: string;
  year: string;
  note: string;
  source: string;
}

export interface VerifiedSongLead {
  title: string;
  artist: string;
  album: string;
  source: string;
}

export interface VerifiedMovieLead {
  title: string;
  year: string;
  note: string;
  source: string;
}

export interface VerifiedGameLead {
  title: string;
  year: string;
  character?: string;
  note: string;
  source: string;
}

export interface VerifiedMuseumArtwork {
  title: string;
  artist: string;
  year: string;
  medium: string;
  museum: string;
}

export interface CatalogDiscoveryResult {
  books: string[];
  songs: string[];
  movies: string[];
  games: string[];
  art: string[];
  verifiedBooks: VerifiedBookLead[];
  verifiedSongs: VerifiedSongLead[];
  verifiedMovies: VerifiedMovieLead[];
  verifiedGames: VerifiedGameLead[];
  verifiedArtworks: VerifiedMuseumArtwork[];
}

const USER_AGENT = 'ThePageOfYou/1.1 (https://thepageofyou.com; catalog-verifier)';
const FETCH_TIMEOUT_MS = 4500;
const DISCOVERY_TIMEOUT_MS = 3200;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_SIZE = 4000;

const verificationCache = new Map<string, { verified: boolean; timestamp: number }>();
const discoveryCache = new Map<string, { result: CatalogDiscoveryResult; timestamp: number }>();

const BANNED_GAME_PORTALS = [
  'crazygames',
  'poki',
  'coolmath',
  'friv',
  'kizi',
  'agame',
  'addicting games',
  'miniclip',
  'y8.com',
  'y8 games',
  'kongregate',
  'big fish games',
];

const SONG_SPAM_KEYWORDS = [
  'karaoke',
  'tribute to',
  'in the style of',
  'ringtone',
  'lullaby version',
  'made famous by',
  'backing track',
  '8-bit',
  'sped up',
  'slowed + reverb',
];

const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'of',
  'in',
  'on',
  'at',
  'to',
  'for',
  'and',
  'or',
  'by',
  'with',
  'from',
  'is',
  'it',
  'its',
  'la',
  'el',
  'le',
  'les',
  'de',
  'del',
  'des',
  'der',
  'die',
  'das',
]);

const GAME_WIKI_KEYWORDS = [
  'video game',
  'role-playing',
  'tactical role-playing',
  'action-adventure',
  'platform game',
  'fighting game',
  'arcade game',
  'first-person shooter',
  'survival horror',
  'strategy game',
  'adventure game',
  'simulation game',
  'puzzle game',
  'action game',
  'jrpg',
  'mmorpg',
  'roguelike',
  'metroidvania',
  'developed by',
  'published by',
  'nintendo',
  'intelligent systems',
  'playstation',
  'xbox',
  'sega',
  'capcom',
  'square enix',
  'konami',
  'bandai namco',
  'ubisoft',
  'bethesda',
  'bioware',
  'blizzard',
  'fromsoftware',
  'valve',
  'rockstar',
  'gameplay',
  'playable character',
  'player character',
  'nintendo 3ds',
  'nintendo switch',
  'game boy',
];

const ART_WIKI_KEYWORDS = [
  'painting',
  'sculpture',
  'sculptor',
  'painter',
  'oil on canvas',
  'canvas',
  'fresco',
  'mural',
  'artwork',
  'installation',
  'museum',
  'louvre',
  'gallery',
  'painted by',
  'artist',
  'visual artist',
  'contemporary artist',
  'conceptual artist',
  'photographer',
  'photography',
  'printmaker',
  'illustrator',
  'ceramicist',
  'collage',
  'textile',
  'mixed media',
  'portrait',
  'etching',
  'lithograph',
  'photograph',
  'watercolor',
  'statue',
  'woodcut',
  'engraving',
  'carving',
  'masterpiece',
  'exhibition',
  'biennale',
  'tate',
  'moma',
  'guggenheim',
  'metropolitan museum',
];

// Lightweight sequential queue for MusicBrainz (strict 1 req/sec rate limit)
let musicBrainzQueue: Promise<void> = Promise.resolve();
let lastMusicBrainzCall = 0;

async function runMusicBrainzQueued<T>(fn: () => Promise<T>): Promise<T> {
  const prev = musicBrainzQueue;
  let release!: () => void;
  musicBrainzQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    const elapsed = Date.now() - lastMusicBrainzCall;
    if (elapsed < 1050) {
      await new Promise((r) => setTimeout(r, 1050 - elapsed));
    }
    lastMusicBrainzCall = Date.now();
    return await fn();
  } finally {
    release();
  }
}

function getCachedVerification(key: string): boolean | null {
  const entry = verificationCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
    verificationCache.delete(key);
    return null;
  }
  return entry.verified;
}

function setCachedVerification(key: string, verified: boolean) {
  if (verificationCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = verificationCache.keys().next().value;
    if (oldestKey) verificationCache.delete(oldestKey);
  }
  verificationCache.set(key, { verified, timestamp: Date.now() });
}

function stripDiacritics(input: string): string {
  return input.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWholeWord(text: string, word: string): boolean {
  const normText = stripDiacritics(text || '').toLowerCase();
  const normWord = stripDiacritics(word || '').toLowerCase().trim();
  if (!normText || !normWord) return false;
  const rx = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(normWord)}(?:$|[^a-z0-9])`, 'i');
  return rx.test(normText);
}

/**
 * Normalizes a title for fuzzy-safe comparison:
 * strips parenthetical disambiguation, trademark symbols, punctuation, and leading articles.
 */
function normalizeTitle(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/[™®©]/g, '')
    .replace(/\((?:[^()]*)\)/g, ' ')
    .replace(/\[(?:[^[\]]*)\]/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:the|a|an)\s+/, '');
}

function normalizePrimaryTitle(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const beforeColon = raw.split(/[:–—]/)[0] || raw;
  return normalizeTitle(beforeColon);
}

function getSignificantTokens(norm: string): string[] {
  return norm
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

/**
 * Strict title matcher designed to accept edition/subtitle variations
 * (e.g., "The Last of Us" vs "The Last of Us™ Part I" or "Fire Emblem: Awakening"
 * vs "Fire Emblem Awakening") while rejecting coincidental partial overlaps.
 */
function titlesMatch(candidateRaw: string, actualRaw: string): boolean {
  const cand = normalizeTitle(candidateRaw);
  const actual = normalizeTitle(actualRaw);
  if (!cand || !actual) return false;
  if (cand === actual) return true;

  const candPrimary = normalizePrimaryTitle(candidateRaw);
  const actualPrimary = normalizePrimaryTitle(actualRaw);
  if (candPrimary && actualPrimary && candPrimary === actualPrimary && candPrimary.length >= 3) {
    return true;
  }

  const candTokens = getSignificantTokens(cand);
  const actualTokens = getSignificantTokens(actual);
  if (candTokens.length === 0 || actualTokens.length === 0) return false;

  // Single-word titles must match closely (exact or exact prefix before subtitle/edition)
  if (candTokens.length === 1) {
    const token = candTokens[0];
    if (token.length < 3) return false;
    return actual === token || actualPrimary === token;
  }

  // Multi-word titles: every significant candidate token must exist in actual title
  const actualSet = new Set(actualTokens);
  const matchedCount = candTokens.filter((t) => actualSet.has(t)).length;
  const candCoverage = matchedCount / candTokens.length;
  const actualCoverage = matchedCount / actualTokens.length;

  // Allow exact subset when actual has edition suffixes (e.g. "Part I", "Remastered", "Season 1")
  if (candCoverage === 1 && (actualCoverage >= 0.5 || actual.startsWith(`${cand} `))) {
    return true;
  }

  // Allow high bidirectional overlap for long titles (e.g. minor subtitle phrasing differences)
  if (candTokens.length >= 3 && candCoverage >= 0.8 && actualCoverage >= 0.65) {
    return true;
  }

  return false;
}

/**
 * Checks whether an expected creator name (author, artist, band) matches a catalog string.
 */
function creatorsMatch(expectedRaw: string | undefined, actualRaw: string | undefined): boolean {
  if (!expectedRaw || !expectedRaw.trim()) return true;
  if (!actualRaw || !actualRaw.trim()) return false;

  const expected = normalizeTitle(expectedRaw);
  const actual = normalizeTitle(actualRaw);
  if (!expected || !actual) return false;
  if (actual.includes(expected) || expected.includes(actual)) return true;

  const expectedTokens = expected
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t) && !['feat', 'featuring', 'band', 'orchestra'].includes(t));

  if (expectedTokens.length === 0) return true;

  const actualTokens = new Set(actual.split(/\s+/));
  const surname = expectedTokens[expectedTokens.length - 1];
  if (surname.length >= 4 && actualTokens.has(surname)) return true;

  const matches = expectedTokens.filter((t) => actualTokens.has(t)).length;
  return matches >= Math.max(1, Math.ceil(expectedTokens.length * 0.6));
}

function stripHtmlTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

/**
 * Formats museum catalog artist strings into natural display names:
 * - "Donovan, Erica" -> "Erica Donovan"
 * - "Francis Sansom (British, 1815)" -> "Francis Sansom"
 */
function formatMuseumArtistName(raw: string): string {
  const cleaned = stripHtmlTags(String(raw || ''))
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  // Flip "Surname, Given Name" if it is a single personal-name comma without corporate/institutional terms
  const commaParts = cleaned.split(',');
  if (
    commaParts.length === 2 &&
    !/\b(ltd|inc|co|company|studio|press|institute|museum|workshop|factory|school|group|unknown|anonymous)\b/i.test(
      cleaned
    )
  ) {
    const last = commaParts[0].trim();
    const first = commaParts[1].trim();
    if (first && last && first.length <= 40 && last.length <= 40) {
      return `${first} ${last}`.replace(/\s+/g, ' ').trim();
    }
  }

  return cleaned;
}

function cleanMuseumTitle(raw: string): string {
  return stripHtmlTags(String(raw || ''))
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchJsonSafe(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<any | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Checks Wikipedia REST summary for an exact page title (auto-follows redirects,
 * e.g. "Fire Emblem: Awakening" -> "Fire Emblem Awakening").
 */
async function verifyViaWikipediaSummary(
  title: string,
  requiredKeywords: string[],
  creator?: string
): Promise<boolean> {
  const cleanPageTitle = title.trim().replace(/\s+/g, '_');
  if (!cleanPageTitle) return false;

  const data = await fetchJsonSafe(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(cleanPageTitle)}`
  );
  if (!data || data.type === 'disambiguation' || data.type === 'https://mediawiki.org/wiki/HyperSwitch/errors/not_found') {
    return false;
  }

  const pageTitle = String(data.title || '');
  const extract = `${String(data.description || '')} ${String(data.extract || '')}`.toLowerCase();
  const combined = `${pageTitle.toLowerCase()} ${extract}`;

  if (!titlesMatch(title, pageTitle)) return false;

  const hasKeyword = requiredKeywords.some((kw) => combined.includes(kw));
  if (!hasKeyword) return false;

  if (creator && creator.trim()) {
    const creatorNorm = normalizeTitle(creator);
    const creatorTokens = creatorNorm.split(/\s+/).filter((t) => t.length >= 4 && !STOP_WORDS.has(t));
    const surname = creatorTokens[creatorTokens.length - 1];
    if (surname && !stripDiacritics(combined).includes(surname)) {
      return false;
    }
  }

  return true;
}

async function verifyViaWikipedia(
  title: string,
  extraQuery: string,
  requiredKeywords: string[],
  creator?: string
): Promise<boolean> {
  const query = `${title} ${extraQuery}`.trim();
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
    query
  )}&format=json&srlimit=8&utf8=1`;
  const data = await fetchJsonSafe(url);
  const results: any[] = data?.query?.search || [];

  if (Array.isArray(results) && results.length > 0) {
    for (const hit of results) {
      const hitTitle = String(hit?.title || '');
      const snippet = stripHtmlTags(String(hit?.snippet || '')).toLowerCase();
      const combinedText = `${hitTitle.toLowerCase()} ${snippet}`;

      if (!titlesMatch(title, hitTitle)) continue;

      const hasKeyword = requiredKeywords.some((kw) => combinedText.includes(kw));
      if (!hasKeyword) continue;

      if (creator && creator.trim()) {
        const creatorNorm = normalizeTitle(creator);
        const creatorTokens = creatorNorm.split(/\s+/).filter((t) => t.length >= 4 && !STOP_WORDS.has(t));
        const surname = creatorTokens[creatorTokens.length - 1];
        if (surname && !stripDiacritics(combinedText).includes(surname)) {
          continue;
        }
      }

      return true;
    }
  }

  // Fallback to exact Wikipedia page summary (handles redirects & long lead paragraphs)
  return verifyViaWikipediaSummary(title, requiredKeywords, creator);
}

/**
 * Fetches plain-text Wikipedia article extract (following redirects) for reliable
 * creator-page verification when a work title isn't inside a tiny 20-word search snippet.
 */
async function fetchWikipediaExtract(
  pageTitle: string,
  maxChars = 6000,
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<{ title: string; extract: string } | null> {
  const cleanTitle = pageTitle.trim();
  if (!cleanTitle) return null;

  const url = `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(
    cleanTitle
  )}&prop=extracts&explaintext=1&exchars=${maxChars}&redirects=1&format=json&utf8=1`;
  const data = await fetchJsonSafe(url, timeoutMs);
  const pages = data?.query?.pages;
  if (!pages || typeof pages !== 'object') return null;

  const firstPage: any = Object.values(pages)[0];
  if (!firstPage || firstPage.missing !== undefined) return null;

  const resolvedTitle = String(firstPage.title || cleanTitle);
  const extract = String(firstPage.extract || '');
  if (!extract) return null;

  return { title: resolvedTitle, extract };
}

function textMatchesWorkTokens(text: string, workTitle: string): boolean {
  const workTokens = getSignificantTokens(normalizeTitle(workTitle));
  if (workTokens.length === 0) return false;
  const normText = stripDiacritics(text).toLowerCase();

  // Check exact normalized phrase first for short titles
  const normWork = normalizeTitle(workTitle);
  if (normWork.length >= 3 && hasWholeWord(normText, normWork)) {
    return true;
  }

  const matchedCount = workTokens.filter((t) => hasWholeWord(normText, t)).length;
  const minNeeded = workTokens.length === 1 ? 1 : Math.ceil(workTokens.length * 0.65);
  return matchedCount >= minNeeded;
}

/**
 * Verifies a work mentioned inside a verified creator's Wikipedia article
 * (critical for museum fine art & album tracks that don't have standalone articles).
 */
async function verifyViaCreatorWikipediaPage(
  workTitle: string,
  creator: string,
  requiredKeywords: string[]
): Promise<boolean> {
  if (!creator || !creator.trim() || !workTitle || !workTitle.trim()) return false;

  const searchQuery = `"${creator}" ${workTitle}`;
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
    searchQuery
  )}&format=json&srlimit=6&utf8=1`;
  const data = await fetchJsonSafe(url);
  const results: any[] = data?.query?.search || [];

  const checkedTitles = new Set<string>();

  if (Array.isArray(results) && results.length > 0) {
    for (const hit of results) {
      const hitTitle = String(hit?.title || '');
      if (!hitTitle) continue;

      // Article title must match the creator (e.g., "Gregor Erhart", "Erica Baum")
      if (!creatorsMatch(creator, hitTitle) && !titlesMatch(creator, hitTitle)) continue;

      checkedTitles.add(hitTitle.toLowerCase());
      const snippet = stripHtmlTags(String(hit?.snippet || ''));

      // Fast path: snippet itself already confirms the work tokens
      if (textMatchesWorkTokens(snippet, workTitle)) {
        const summaryOk = await verifyViaWikipediaSummary(hitTitle, requiredKeywords);
        if (summaryOk) return true;
      }

      // Deeper path: fetch full article extract (works lists often sit below the search snippet)
      const article = await fetchWikipediaExtract(hitTitle, 6000);
      if (article) {
        const lowerExtract = `${article.title.toLowerCase()} ${article.extract.toLowerCase()}`;
        const hasKeyword = requiredKeywords.some((kw) => lowerExtract.includes(kw));
        if (hasKeyword && textMatchesWorkTokens(article.extract, workTitle)) {
          return true;
        }
      }
    }
  }

  // Direct creator-page lookup fallback (handles punctuation/subtitle differences in work title)
  if (!checkedTitles.has(creator.trim().toLowerCase())) {
    const directArticle = await fetchWikipediaExtract(creator, 6000);
    if (directArticle && (creatorsMatch(creator, directArticle.title) || titlesMatch(creator, directArticle.title))) {
      const lowerExtract = `${directArticle.title.toLowerCase()} ${directArticle.extract.toLowerCase()}`;
      const hasKeyword = requiredKeywords.some((kw) => lowerExtract.includes(kw));
      if (hasKeyword && textMatchesWorkTokens(directArticle.extract, workTitle)) {
        return true;
      }
    }
  }

  return false;
}

async function verifyBook(item: { title?: string; author?: string }): Promise<boolean> {
  const title = String(item?.title || '').trim();
  const author = String(item?.author || '').trim();
  if (!title) return false;

  // 1. Open Library Search API (free, authoritative book catalog)
  const olParams = new URLSearchParams({
    title,
    limit: '6',
    fields: 'title,author_name',
  });
  if (author) olParams.set('author', author);

  const olData = await fetchJsonSafe(`https://openlibrary.org/search.json?${olParams.toString()}`);
  const olDocs: any[] = olData?.docs || [];
  for (const doc of olDocs) {
    const docTitle = String(doc?.title || '');
    const docAuthors = Array.isArray(doc?.author_name) ? doc.author_name.join(' ') : '';
    if (titlesMatch(title, docTitle) && creatorsMatch(author, docAuthors)) {
      return true;
    }
  }

  // 2. Apple iTunes Books Search API (free, no key)
  const itunesTerm = author ? `${title} ${author}` : title;
  const itunesData = await fetchJsonSafe(
    `https://itunes.apple.com/search?term=${encodeURIComponent(itunesTerm)}&media=ebook&limit=6`
  );
  const itunesResults: any[] = itunesData?.results || [];
  for (const r of itunesResults) {
    if (titlesMatch(title, String(r?.trackName || '')) && creatorsMatch(author, String(r?.artistName || ''))) {
      return true;
    }
  }

  // 3. Wikipedia literary verification
  return verifyViaWikipedia(
    title,
    author ? `${author} book novel` : 'book novel',
    ['novel', 'book', 'novella', 'short story', 'poem', 'play', 'memoir', 'biography', 'written by', 'author', 'published'],
    author
  );
}

async function verifySong(item: { title?: string; artist?: string }): Promise<boolean> {
  const title = String(item?.title || '').trim();
  const artist = String(item?.artist || '').trim();
  if (!title || !artist) return false;

  // 1. Deezer Public Search API (free, no key, reliable commercial catalog, generous rate limits)
  const deezerData = await fetchJsonSafe(
    `https://api.deezer.com/search?q=${encodeURIComponent(`${title} ${artist}`)}&limit=8`
  );
  const deezerTracks: any[] = deezerData?.data || [];
  for (const t of deezerTracks) {
    if (titlesMatch(title, String(t?.title || '')) && creatorsMatch(artist, String(t?.artist?.name || ''))) {
      return true;
    }
  }

  // 2. Apple iTunes Music Search API (free, no key, real commercial recordings)
  const itunesData = await fetchJsonSafe(
    `https://itunes.apple.com/search?term=${encodeURIComponent(`${title} ${artist}`)}&entity=song&limit=8`
  );
  const itunesResults: any[] = itunesData?.results || [];
  for (const r of itunesResults) {
    if (titlesMatch(title, String(r?.trackName || '')) && creatorsMatch(artist, String(r?.artistName || ''))) {
      return true;
    }
  }

  // 3. Wikipedia song or recording artist verification
  const songKeywords = [
    'song',
    'single',
    'album',
    'track',
    'recorded by',
    'released',
    'singer',
    'band',
    'musician',
    'ballad',
    'soundtrack',
    'composer',
  ];
  const wikiOk = await verifyViaWikipedia(title, `${artist} song`, songKeywords, artist);
  if (wikiOk) return true;

  const artistPageOk = await verifyViaCreatorWikipediaPage(title, artist, songKeywords);
  if (artistPageOk) return true;

  // 4. MusicBrainz Recording Search API (serialized to prevent 503 rate-limit drops)
  const mbQuery = `recording:"${title.replace(/"/g, '')}" AND artist:"${artist.replace(/"/g, '')}"`;
  const mbData = await runMusicBrainzQueued(() =>
    fetchJsonSafe(
      `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(mbQuery)}&fmt=json&limit=5`
    )
  );
  const recordings: any[] = mbData?.recordings || [];
  for (const rec of recordings) {
    const recTitle = String(rec?.title || '');
    const recArtists = Array.isArray(rec?.['artist-credit'])
      ? rec['artist-credit'].map((a: any) => a?.name || a?.artist?.name || '').join(' ')
      : '';
    if (titlesMatch(title, recTitle) && creatorsMatch(artist, recArtists)) {
      return true;
    }
  }

  return false;
}

async function verifyMovie(item: { title?: string; year?: string }): Promise<boolean> {
  const title = String(item?.title || '').trim();
  if (!title) return false;

  // 1. Apple iTunes Movie & TV Show Search API (free, real commercial catalog)
  const itunesData = await fetchJsonSafe(
    `https://itunes.apple.com/search?term=${encodeURIComponent(title)}&entity=movie,tvSeason&limit=10`
  );
  const itunesResults: any[] = itunesData?.results || [];
  for (const r of itunesResults) {
    const candidateNames = [String(r?.trackName || ''), String(r?.collectionName || ''), String(r?.artistName || '')];
    if (candidateNames.some((n) => n && titlesMatch(title, n))) {
      return true;
    }
  }

  // 2. Wikipedia film/TV verification
  return verifyViaWikipedia(title, 'film television series', [
    'film',
    'movie',
    'television',
    'tv series',
    'sitcom',
    'miniseries',
    'directed by',
    'starring',
    'animated',
    'anime',
    'drama series',
    'comedy series',
    'documentary',
    'screenplay',
    'cinema',
  ]);
}

async function verifyGame(item: { title?: string; developer?: string }): Promise<boolean> {
  const title = String(item?.title || '').trim();
  const developer = String(item?.developer || '').trim();
  if (!title) return false;

  // Reject known browser-portal hallucination tropes immediately
  const combinedLower = `${title} ${developer}`.toLowerCase();
  if (BANNED_GAME_PORTALS.some((portal) => combinedLower.includes(portal))) {
    return false;
  }

  // 1. Steam Store Search API (free, authoritative commercial PC/multiplatform catalog)
  const steamData = await fetchJsonSafe(
    `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(title)}&l=english&cc=US`
  );
  const steamItems: any[] = steamData?.items || [];
  for (const sItem of steamItems) {
    if (titlesMatch(title, String(sItem?.name || ''))) {
      return true;
    }
  }

  // 2. Wikipedia Video Game verification (covers Nintendo, PlayStation, Xbox, retro & arcade classics)
  // Check exact summary first (handles "Fire Emblem: Awakening" -> "Fire Emblem Awakening" cleanly)
  const directSummaryOk = await verifyViaWikipediaSummary(title, GAME_WIKI_KEYWORDS);
  if (directSummaryOk) return true;

  return verifyViaWikipedia(title, 'video game', GAME_WIKI_KEYWORDS);
}

async function verifyArt(item: { title?: string; artist?: string }): Promise<boolean> {
  const title = String(item?.title || '').trim();
  const artist = String(item?.artist || '').trim();
  if (!title) return false;

  // 1. The Metropolitan Museum of Art Public API (free, ~490,000 museum works)
  // Prefer title-targeted search first so relevant objects aren't buried past unsorted IDs
  const metQuery = artist ? `${title} ${artist}` : title;
  const [metTitleSearch, metGeneralSearch] = await Promise.all([
    fetchJsonSafe(
      `https://collectionapi.metmuseum.org/public/collection/v1/search?title=true&q=${encodeURIComponent(title)}`
    ),
    artist
      ? fetchJsonSafe(
          `https://collectionapi.metmuseum.org/public/collection/v1/search?q=${encodeURIComponent(metQuery)}`
        )
      : Promise.resolve(null),
  ]);

  const metIdSet = new Set<number>();
  const titleIds: number[] = Array.isArray(metTitleSearch?.objectIDs) ? metTitleSearch.objectIDs.slice(0, 5) : [];
  const generalIds: number[] = Array.isArray(metGeneralSearch?.objectIDs)
    ? metGeneralSearch.objectIDs.slice(0, 5)
    : [];
  for (const id of [...titleIds, ...generalIds]) {
    if (metIdSet.size >= 8) break;
    metIdSet.add(id);
  }

  if (metIdSet.size > 0) {
    const metObjects = await Promise.all(
      Array.from(metIdSet).map((id) =>
        fetchJsonSafe(`https://collectionapi.metmuseum.org/public/collection/v1/objects/${id}`, 3500)
      )
    );
    for (const obj of metObjects) {
      if (
        obj &&
        titlesMatch(title, String(obj.title || '')) &&
        creatorsMatch(artist, String(obj.artistDisplayName || ''))
      ) {
        return true;
      }
    }
  }

  // 2. Art Institute of Chicago Public API (free, authoritative museum catalog)
  const aicQuery = artist ? `${title} ${artist}` : title;
  const aicData = await fetchJsonSafe(
    `https://api.artic.edu/api/v1/artworks/search?q=${encodeURIComponent(aicQuery)}&limit=10&fields=title,artist_title`
  );
  const aicItems: any[] = aicData?.data || [];
  for (const artItem of aicItems) {
    if (titlesMatch(title, String(artItem?.title || '')) && creatorsMatch(artist, String(artItem?.artist_title || ''))) {
      return true;
    }
  }

  // 3. Victoria & Albert Museum (V&A London) & Cleveland Museum of Art Public APIs (free, no key)
  const [vamData, cmaData] = await Promise.all([
    fetchJsonSafe(
      `https://api.vam.ac.uk/v2/objects/search?q=${encodeURIComponent(aicQuery)}&page_size=8`
    ),
    fetchJsonSafe(
      `https://openaccess-api.clevelandart.org/api/artworks/?q=${encodeURIComponent(aicQuery)}&limit=6`
    ),
  ]);

  const vamRecords: any[] = vamData?.records || [];
  for (const rec of vamRecords) {
    const recTitle = cleanMuseumTitle(String(rec?._primaryTitle || ''));
    const rawMaker = String(rec?._primaryMaker?.name || '');
    const formattedMaker = formatMuseumArtistName(rawMaker);
    if (
      recTitle &&
      titlesMatch(title, recTitle) &&
      (creatorsMatch(artist, rawMaker) || creatorsMatch(artist, formattedMaker))
    ) {
      return true;
    }
  }

  const cmaItems: any[] = cmaData?.data || [];
  for (const rec of cmaItems) {
    const recTitle = cleanMuseumTitle(String(rec?.title || ''));
    const creatorsText = Array.isArray(rec?.creators)
      ? rec.creators.map((c: any) => formatMuseumArtistName(String(c?.description || ''))).join(' ')
      : '';
    if (recTitle && titlesMatch(title, recTitle) && creatorsMatch(artist, creatorsText)) {
      return true;
    }
  }

  // 4. Wikipedia standalone artwork page verification
  const wikiArtOk = await verifyViaWikipedia(
    title,
    artist ? `${artist} painting sculpture artwork photography` : 'painting sculpture artwork photography',
    ART_WIKI_KEYWORDS,
    artist
  );
  if (wikiArtOk) return true;

  // 5. Wikipedia artist-page verification (catches famous museum works listed on an artist's page,
  // e.g. Gregor Erhart's "Saint Mary Magdalene" or Erica Baum's "Dog Ear" series)
  if (artist) {
    const artistPageOk = await verifyViaCreatorWikipediaPage(title, artist, ART_WIKI_KEYWORDS);
    if (artistPageOk) return true;
  }

  return false;
}

/**
 * Free Public Catalog Pre-Discovery ($0 API cost).
 * Searches Open Library, Deezer, Wikipedia, and Art Institute of Chicago in parallel
 * to supply real, commercially published leads into Gemini's prompt for non-curated names.
 */
export async function discoverRealWorldCandidates(personName: string): Promise<CatalogDiscoveryResult> {
  const clean = personName.trim();
  const cacheKey = normalizeTitle(clean);
  if (!cacheKey || cacheKey.length < 2) {
    return {
      books: [],
      songs: [],
      movies: [],
      games: [],
      art: [],
      verifiedBooks: [],
      verifiedSongs: [],
      verifiedMovies: [],
      verifiedGames: [],
      verifiedArtworks: [],
    };
  }

  const cached = discoveryCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.result;
  }

  const [booksDiscovery, songsDiscovery, moviesDiscovery, gamesDiscovery, artDiscovery] = await Promise.all([
    // 1. Books (Apple Books + Wikipedia + Open Library in parallel so slow OL never yields 0)
    (async (): Promise<{ leads: string[]; verifiedBooks: VerifiedBookLead[] }> => {
      const [itunesData, wikiData, olData] = await Promise.all([
        fetchJsonSafe(
          `https://itunes.apple.com/search?term=${encodeURIComponent(clean)}&media=ebook&limit=12`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
            `"${clean}" ("novel" OR "book" OR "memoir")`
          )}&format=json&srlimit=8&utf8=1`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://openlibrary.org/search.json?title=${encodeURIComponent(clean)}&limit=8&fields=title,author_name,first_publish_year,edition_count`,
          DISCOVERY_TIMEOUT_MS
        ),
      ]);

      const verifiedBooks: VerifiedBookLead[] = [];
      const seen = new Set<string>();
      const BOOK_NOISE_RE = /\b(summary|study guide|workbook|coloring book|journal|notebook|blank lined|needlepoint|embroidery|knitting|crochet|cookbook)\b/i;

      const addBook = (book: VerifiedBookLead) => {
        const title = cleanMuseumTitle(book.title);
        const author = cleanMuseumTitle(book.author);
        if (!title || !author || title.length < 2 || title.length > 120) return;
        if (BOOK_NOISE_RE.test(title)) return;
        if (!hasWholeWord(title, clean) && !hasWholeWord(author, clean) && !hasWholeWord(book.note, clean)) return;
        const key = normalizeTitle(title);
        if (!key || seen.has(key)) return;
        seen.add(key);
        verifiedBooks.push({
          title,
          author,
          year: String(book.year || '').trim().slice(0, 12),
          note: cleanMuseumTitle(book.note).slice(0, 220),
          source: book.source,
        });
      };

      // A. Wikipedia literary works (classics & notable novels mentioning or written by clean)
      const BIO_SNIPPET_RE =
        /\b(?:born\s+(?:January|February|March|April|May|June|July|August|September|October|November|December|\d{1,2}\s|\d{4})|(?:is|was)\s+an?\s+(?:[A-Za-z-]+\s+){0,2}(?:actress|actor|filmmaker|director|producer|screenwriter|author|novelist|writer|poet|singer|musician|comedian))\b/i;
      const wikiHits: any[] = wikiData?.query?.search || [];
      for (const hit of wikiHits) {
        const rawTitle = String(hit?.title || '').trim();
        const snippet = stripHtmlTags(String(hit?.snippet || '')).trim();
        if (!rawTitle || /may refer to/i.test(snippet)) continue;
        if (BIO_SNIPPET_RE.test(snippet)) continue;
        const isBookArticle =
          /\((?:\d{4}\s+)?(?:novel|book|novella|memoir|play|poem|story)\)/i.test(rawTitle) ||
          /\b(?:is a|was a)\b[^.]{0,55}\b(?:novel|novella|book|memoir|autobiography|children'?s book|young adult)\b/i.test(
            snippet
          );
        if (!isBookArticle) continue;
        if (!hasWholeWord(`${rawTitle} ${snippet}`, clean)) continue;

        const cleanTitle = rawTitle.replace(/\s*\([^)]*(?:novel|book|novella|memoir|play|poem|story)[^)]*\)\s*$/i, '').trim();
        const authorMatch = snippet.match(
          /\b(?:written\s+)?by\s+(?:(?:American|British|Canadian|Australian|English|French|German|Irish|Scottish|Swedish|Japanese|author|writer|novelist)\s+)*([A-Z][\p{L}'’-]+(?:\s+(?:[A-Z]\.|[A-Z][\p{L}'’-]+)){1,2})/u
        );
        const yearMatch = snippet.match(/\b(18\d{2}|19\d{2}|20[0-2]\d)\b/);
        const author = authorMatch ? authorMatch[1].trim() : '';
        if (!author) continue;

        addBook({
          title: cleanTitle,
          author,
          year: yearMatch ? yearMatch[1] : '',
          note: snippet,
          source: 'Wikipedia Literary Archive',
        });
      }

      // B. Apple Books (fast, mainstream commercially published ebooks)
      const itunesResults: any[] = itunesData?.results || [];
      for (const r of itunesResults) {
        const t = String(r?.trackName || '').trim();
        const a = String(r?.artistName || '').trim();
        const releaseYear = String(r?.releaseDate || '').slice(0, 4);
        if (!t || !a) continue;
        if (!hasWholeWord(t, clean) && !hasWholeWord(a, clean)) continue;
        const desc = stripHtmlTags(String(r?.description || '')).slice(0, 180);
        addBook({
          title: t,
          author: a,
          year: /^\d{4}$/.test(releaseYear) ? releaseYear : '',
          note: desc || `Published book "${t}" by ${a}${releaseYear ? ` (${releaseYear})` : ''}.`,
          source: 'Apple Books',
        });
      }

      // C. Open Library (sorted by edition_count so real published editions come first)
      const olDocs: any[] = [...(olData?.docs || [])].sort(
        (a, b) => (Number(b?.edition_count) || 0) - (Number(a?.edition_count) || 0)
      );
      for (const doc of olDocs) {
        const t = String(doc?.title || '').trim();
        const a = Array.isArray(doc?.author_name) ? String(doc.author_name[0] || '').trim() : '';
        const y = doc?.first_publish_year ? String(doc.first_publish_year) : '';
        if (!t || !a || !hasWholeWord(t, clean)) continue;
        addBook({
          title: t,
          author: a,
          year: y,
          note: `Published literary work "${t}" by ${a}${y ? ` (${y})` : ''}, catalogued in Open Library.`,
          source: 'Open Library',
        });
      }

      // Prefer books with title/author matching cleanly and diverse authors
      const diverseBooks: VerifiedBookLead[] = [];
      const authorCount = new Map<string, number>();
      for (const b of verifiedBooks) {
        const aKey = normalizeTitle(b.author);
        const count = authorCount.get(aKey) || 0;
        if (count >= 2 && verifiedBooks.length > 2) continue;
        authorCount.set(aKey, count + 1);
        diverseBooks.push(b);
        if (diverseBooks.length >= 6) break;
      }

      const leads = diverseBooks
        .slice(0, 3)
        .map((b) => `"${b.title}" by ${b.author}${b.year ? ` (${b.year})` : ''}`);

      return { leads, verifiedBooks: diverseBooks };
    })(),

    // 2. Songs (Deezer + Apple Music fallback — real commercial releases matching song title or recording artist)
    (async (): Promise<{ leads: string[]; verifiedSongs: VerifiedSongLead[] }> => {
      const [deezerData, itunesData] = await Promise.all([
        fetchJsonSafe(
          `https://api.deezer.com/search?q=${encodeURIComponent(clean)}&limit=15`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://itunes.apple.com/search?term=${encodeURIComponent(clean)}&entity=song&limit=10`,
          DISCOVERY_TIMEOUT_MS
        ),
      ]);

      const seen = new Set<string>();
      const verifiedSongs: VerifiedSongLead[] = [];

      const addSong = (title: string, artist: string, album: string, source: string) => {
        const t = title.trim();
        const a = artist.trim();
        if (!t || !a) return;
        const combined = `${t} ${a}`.toLowerCase();
        if (SONG_SPAM_KEYWORDS.some((bad) => combined.includes(bad))) return;
        if (!hasWholeWord(t, clean) && !hasWholeWord(a, clean)) return;
        const key = `${normalizeTitle(t)}::${normalizeTitle(a)}`;
        if (!key || seen.has(key)) return;
        seen.add(key);
        verifiedSongs.push({ title: t, artist: a, album: album.trim(), source });
      };

      const tracks: any[] = deezerData?.data || [];
      for (const track of tracks) {
        addSong(
          String(track?.title_short || track?.title || ''),
          String(track?.artist?.name || ''),
          String(track?.album?.title || ''),
          'Deezer'
        );
      }

      const itunesSongs: any[] = itunesData?.results || [];
      for (const s of itunesSongs) {
        addSong(
          String(s?.trackName || ''),
          String(s?.artistName || ''),
          String(s?.collectionName || ''),
          'Apple Music'
        );
      }

      const capped = verifiedSongs.slice(0, 6);
      const leads = capped.slice(0, 3).map((s) => `"${s.title}" by ${s.artist}`);
      return { leads, verifiedSongs: capped };
    })(),

    // 3. Film & TV (Wikipedia Film/TV + Apple iTunes Movies/TV — real commercial screen works)
    (async (): Promise<{ leads: string[]; verifiedMovies: VerifiedMovieLead[] }> => {
      const [wikiTitleData, wikiGeneralData, itunesData] = await Promise.all([
        fetchJsonSafe(
          `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
            `intitle:"${clean}" (film OR television OR series OR movie)`
          )}&format=json&srlimit=6&utf8=1`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
            `"${clean}" ("television series" OR "comedy-drama" OR "drama series" OR "feature film")`
          )}&format=json&srlimit=8&utf8=1`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://itunes.apple.com/search?term=${encodeURIComponent(clean)}&entity=movie,tvSeason&limit=10`,
          DISCOVERY_TIMEOUT_MS
        ),
      ]);

      const verifiedMovies: VerifiedMovieLead[] = [];
      const seen = new Set<string>();

      const addMovie = (movie: VerifiedMovieLead) => {
        const title = cleanMuseumTitle(movie.title);
        if (!title || title.length < 2 || title.length > 110) return;
        if (!hasWholeWord(title, clean) && !hasWholeWord(movie.note, clean)) return;
        const key = normalizeTitle(title);
        if (!key || seen.has(key)) return;
        seen.add(key);
        verifiedMovies.push({
          title,
          year: String(movie.year || '').trim().slice(0, 12),
          note: cleanMuseumTitle(movie.note).slice(0, 220),
          source: movie.source,
        });
      };

      const wikiHits: any[] = [
        ...(wikiTitleData?.query?.search || []),
        ...(wikiGeneralData?.query?.search || []),
      ];

      const BIO_SNIPPET_RE =
        /\b(?:born\s+(?:January|February|March|April|May|June|July|August|September|October|November|December|\d{1,2}\s|\d{4})|(?:is|was)\s+an?\s+(?:[A-Za-z-]+\s+){0,2}(?:actress|actor|filmmaker|director|producer|screenwriter|author|novelist|writer|poet|singer|musician|comedian))\b/i;

      for (const hit of wikiHits) {
        const rawTitle = String(hit?.title || '').trim();
        const snippet = stripHtmlTags(String(hit?.snippet || '')).trim();
        if (!rawTitle || /may refer to/i.test(snippet)) continue;
        if (/^list of /i.test(rawTitle)) continue;
        if (BIO_SNIPPET_RE.test(snippet)) continue;

        const isScreenWork =
          /\((?:\d{4}\s+)?(?:film|movie|tv series|television series|miniseries|tv film|sitcom|animated series)\)/i.test(
            rawTitle
          ) ||
          /\b(?:is a|was a)\b[^.]{0,55}\b(?:film|movie|television series|tv series|comedy-drama|drama series|comedy series|sitcom|miniseries|soap opera|animated series|documentary)\b/i.test(
            snippet
          );
        if (!isScreenWork) continue;
        if (!hasWholeWord(`${rawTitle} ${snippet}`, clean)) continue;

        const cleanTitle = rawTitle
          .replace(
            /\s*\([^)]*(?:film|movie|tv series|television series|miniseries|sitcom|animated series)[^)]*\)\s*$/i,
            ''
          )
          .trim();
        const yearMatch = rawTitle.match(/\b(19\d{2}|20[0-2]\d)\b/) || snippet.match(/\b(19\d{2}|20[0-2]\d)\b/);
        addMovie({
          title: cleanTitle,
          year: yearMatch ? yearMatch[1] : '',
          note: snippet,
          source: 'Wikipedia Film & TV Archive',
        });
      }

      const itunesItems: any[] = itunesData?.results || [];
      for (const r of itunesItems) {
        const rawName = String(r?.trackName || r?.collectionName || '').trim();
        const cleanTitle = rawName.replace(/,?\s*(?:Season|Series|Vol\.?|Volume)\s+\d+.*$/i, '').trim();
        const desc = stripHtmlTags(String(r?.longDescription || r?.shortDescription || '')).trim();
        const releaseYear = String(r?.releaseDate || '').slice(0, 4);
        if (!cleanTitle) continue;
        // Strict whole-word match prevents "Eric" matching "Erica"
        if (!hasWholeWord(cleanTitle, clean) && !hasWholeWord(desc, clean)) continue;
        addMovie({
          title: cleanTitle,
          year: /^\d{4}$/.test(releaseYear) ? releaseYear : '',
          note: desc || `Screen release "${cleanTitle}"${releaseYear ? ` (${releaseYear})` : ''} featuring ${clean}.`,
          source: 'Apple TV & Movies',
        });
      }

      const capped = verifiedMovies.slice(0, 6);
      const leads = capped
        .slice(0, 3)
        .map((m) => `"${m.title}"${m.year ? ` (${m.year})` : ''} — ${m.note.slice(0, 100)}`);
      return { leads, verifiedMovies: capped };
    })(),

    // 4. Video Games (Steam Store + Wikipedia — finds playable characters & commercial titles across PC/Console)
    (async (): Promise<{ leads: string[]; verifiedGames: VerifiedGameLead[] }> => {
      const q = `"${clean}" "video game"`;
      const [steamData, wikiData] = await Promise.all([
        fetchJsonSafe(
          `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(clean)}&l=english&cc=US`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
            q
          )}&format=json&srlimit=8&utf8=1`,
          DISCOVERY_TIMEOUT_MS
        ),
      ]);

      const seen = new Set<string>();
      const verifiedGames: VerifiedGameLead[] = [];

      const addGame = (game: VerifiedGameLead) => {
        const title = cleanMuseumTitle(game.title);
        if (!title || title.length < 2 || title.length > 100) return;
        const lower = `${title} ${game.note}`.toLowerCase();
        if (BANNED_GAME_PORTALS.some((portal) => lower.includes(portal))) return;
        if (!hasWholeWord(title, clean) && !hasWholeWord(game.note, clean)) return;
        const key = normalizeTitle(title);
        if (!key || seen.has(key)) return;
        seen.add(key);
        verifiedGames.push({
          title,
          year: String(game.year || '').trim().slice(0, 12),
          ...(game.character ? { character: game.character } : {}),
          note: cleanMuseumTitle(game.note).slice(0, 220),
          source: game.source,
        });
      };

      // A. Steam commercial releases matching name cleanly
      const steamItems: any[] = steamData?.items || [];
      for (const sItem of steamItems) {
        const title = String(sItem?.name || '').trim();
        if (!title || !hasWholeWord(title, clean)) continue;
        addGame({
          title,
          year: '',
          note: `Commercial video game "${title}" available on Steam, featuring the name ${clean}.`,
          source: 'Steam Store',
        });
      }

      // B. Wikipedia console/PC games & character pages
      const hits: any[] = wikiData?.query?.search || [];
      for (const hit of hits) {
        const hitTitle = String(hit?.title || '').trim();
        const snippet = stripHtmlTags(String(hit?.snippet || '')).trim();
        const lowerTitle = hitTitle.toLowerCase();
        if (!hitTitle || /may refer to/i.test(snippet)) continue;
        if (lowerTitle.startsWith('list of ')) continue;
        if (!hasWholeWord(`${hitTitle} ${snippet}`, clean)) continue;
        const combined = `${lowerTitle} ${snippet.toLowerCase()}`;
        if (!GAME_WIKI_KEYWORDS.some((kw) => combined.includes(kw))) continue;

        const yearMatch = snippet.match(/\b(19[89]\d|20[0-2]\d)\b/);
        // Handle character pages like "Erica Anderson (Catherine)" -> surface game title "Catherine"
        const charParenMatch = hitTitle.match(/^(.+?)\s*\(([^)]+)\)$/);
        if (
          charParenMatch &&
          !/video game|series|franchise/i.test(charParenMatch[2]) &&
          /\b(?:fictional character|playable character|protagonist|character in)\b/i.test(snippet)
        ) {
          addGame({
            title: charParenMatch[2].trim(),
            character: charParenMatch[1].trim(),
            year: yearMatch ? yearMatch[1] : '',
            note: snippet,
            source: 'Wikipedia Gaming Archive',
          });
          continue;
        }

        const cleanTitle = hitTitle.replace(/\s*\([^)]*video game[^)]*\)\s*$/i, '').trim();
        // Skip disambiguation-style snippets listing unrelated meanings (e.g. spider genus)
        if (/genus|municipality|village in/i.test(snippet) && !/\(video game\)/i.test(hitTitle)) continue;

        addGame({
          title: cleanTitle,
          year: yearMatch ? yearMatch[1] : '',
          note: snippet,
          source: 'Wikipedia Gaming Archive',
        });
      }

      const capped = verifiedGames.slice(0, 6);
      const leads = capped
        .slice(0, 3)
        .map((g) => `"${g.title}"${g.character ? ` (character: ${g.character})` : ''} — ${g.note.slice(0, 100)}`);
      return { leads, verifiedGames: capped };
    })(),

    // 5. Fine Art (V&A Museum + Cleveland Museum of Art + Art Institute of Chicago + The Met + Wikipedia artists)
    (async (): Promise<{ leads: string[]; verifiedArtworks: VerifiedMuseumArtwork[] }> => {
      const [aicData, vamActorData, vamTitleData, cmaData, metArtistData, wikiArtistData] = await Promise.all([
        fetchJsonSafe(
          `https://api.artic.edu/api/v1/artworks/search?q=${encodeURIComponent(clean)}&limit=10&fields=title,artist_title,date_display,medium_display`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://api.vam.ac.uk/v2/objects/search?q_actor=${encodeURIComponent(clean)}&page_size=8`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://api.vam.ac.uk/v2/objects/search?q_object_title=${encodeURIComponent(clean)}&page_size=6`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://openaccess-api.clevelandart.org/api/artworks/?q=${encodeURIComponent(clean)}&limit=8`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://collectionapi.metmuseum.org/public/collection/v1/search?artistOrCulture=true&q=${encodeURIComponent(clean)}`,
          DISCOVERY_TIMEOUT_MS
        ),
        fetchJsonSafe(
          `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
            `"${clean}" (painter OR sculptor OR photographer OR printmaker OR illustrator OR "fine art" OR "visual artist" OR "contemporary artist")`
          )}&format=json&srlimit=6&utf8=1`,
          DISCOVERY_TIMEOUT_MS
        ),
      ]);

      const verifiedArtworks: VerifiedMuseumArtwork[] = [];
      const seenWorks = new Set<string>();

      const addVerifiedWork = (work: VerifiedMuseumArtwork) => {
        const title = cleanMuseumTitle(work.title);
        const artist = formatMuseumArtistName(work.artist);
        if (!title || !artist || title.length < 2 || title.length > 140) return;
        if (/^(unknown|anonymous|unidentified)$/i.test(artist)) return;
        if (/^untitled$/i.test(title) && verifiedArtworks.length >= 2) return;
        if (!hasWholeWord(title, clean) && !hasWholeWord(artist, clean)) return;

        const key = `${normalizeTitle(title)}::${normalizeTitle(artist)}`;
        if (!key || seenWorks.has(key)) return;
        seenWorks.add(key);

        verifiedArtworks.push({
          title,
          artist,
          year: String(work.year || '').trim().slice(0, 32),
          medium: cleanMuseumTitle(String(work.medium || '')).slice(0, 80),
          museum: work.museum,
        });
      };

      // A. Art Institute of Chicago
      const aicItems: any[] = aicData?.data || [];
      for (const item of aicItems) {
        addVerifiedWork({
          title: String(item?.title || ''),
          artist: String(item?.artist_title || ''),
          year: String(item?.date_display || ''),
          medium: String(item?.medium_display || ''),
          museum: 'Art Institute of Chicago',
        });
      }

      // B. Victoria & Albert Museum (artists first, then titled works)
      const vamRecords: any[] = [...(vamActorData?.records || []), ...(vamTitleData?.records || [])];
      for (const rec of vamRecords) {
        addVerifiedWork({
          title: String(rec?._primaryTitle || ''),
          artist: String(rec?._primaryMaker?.name || ''),
          year: String(rec?._primaryDate || ''),
          medium: String(rec?.objectType || ''),
          museum: 'Victoria and Albert Museum, London',
        });
      }

      // C. Cleveland Museum of Art
      const cmaItems: any[] = cmaData?.data || [];
      for (const item of cmaItems) {
        const creatorsList: string[] = Array.isArray(item?.creators)
          ? item.creators.map((c: any) => String(c?.description || '')).filter(Boolean)
          : [];
        const matchedCreator =
          creatorsList.find((c) => hasWholeWord(c, clean)) || creatorsList[0] || '';
        addVerifiedWork({
          title: String(item?.title || ''),
          artist: matchedCreator,
          year: String(item?.creation_date || ''),
          medium: String(item?.technique || ''),
          museum: 'Cleveland Museum of Art',
        });
      }

      // D. The Met Museum (artist matches, only if we still want more)
      if (verifiedArtworks.length < 3) {
        const metIds: number[] = Array.isArray(metArtistData?.objectIDs)
          ? metArtistData.objectIDs.slice(0, 4)
          : [];
        if (metIds.length > 0) {
          const metObjects = await Promise.all(
            metIds.map((id) =>
              fetchJsonSafe(`https://collectionapi.metmuseum.org/public/collection/v1/objects/${id}`, 2500)
            )
          );
          for (const obj of metObjects) {
            addVerifiedWork({
              title: String(obj?.title || ''),
              artist: String(obj?.artistDisplayName || ''),
              year: String(obj?.objectDate || ''),
              medium: String(obj?.medium || ''),
              museum: 'The Metropolitan Museum of Art',
            });
          }
        }
      }

      // Rank museum works: prefer artist-name matches and crisp titles over long botanical/ensemble titles
      verifiedArtworks.sort((a, b) => {
        const score = (w: VerifiedMuseumArtwork) => {
          let s = 0;
          if (hasWholeWord(w.artist, clean)) s += 4;
          if (w.title.length <= 65) s += 2;
          if (!/^untitled$/i.test(w.title)) s += 1;
          if (w.year) s += 1;
          return s;
        };
        return score(b) - score(a);
      });

      const cappedWorks = verifiedArtworks.slice(0, 6);
      const leads: string[] = cappedWorks
        .slice(0, 3)
        .map(
          (w) =>
            `"${w.title}" by ${w.artist}${w.year ? ` (${w.year})` : ''}${w.medium ? `, ${w.medium}` : ''} [${w.museum}]`
        );

      // E. Wikipedia recognized artists as supplemental leads if museum works < 2
      if (leads.length < 2) {
        const artistHits: any[] = wikiArtistData?.query?.search || [];
        const seenArtists = new Set<string>();
        for (const hit of artistHits) {
          const hitTitle = String(hit?.title || '').trim();
          const snippet = stripHtmlTags(String(hit?.snippet || '')).trim();
          if (!hitTitle || !hasWholeWord(hitTitle, clean)) continue;
          const combined = `${hitTitle.toLowerCase()} ${snippet.toLowerCase()}`;
          if (!ART_WIKI_KEYWORDS.some((kw) => combined.includes(kw))) continue;
          const key = normalizeTitle(hitTitle);
          if (!key || seenArtists.has(key)) continue;
          seenArtists.add(key);
          leads.push(`Artist: ${hitTitle} — ${snippet.slice(0, 110)}`);
          if (leads.length >= 3) break;
        }
      }

      return { leads, verifiedArtworks: cappedWorks };
    })(),
  ]);

  const result: CatalogDiscoveryResult = {
    books: booksDiscovery.leads,
    songs: songsDiscovery.leads,
    movies: moviesDiscovery.leads,
    games: gamesDiscovery.leads,
    art: artDiscovery.leads,
    verifiedBooks: booksDiscovery.verifiedBooks,
    verifiedSongs: songsDiscovery.verifiedSongs,
    verifiedMovies: moviesDiscovery.verifiedMovies,
    verifiedGames: gamesDiscovery.verifiedGames,
    verifiedArtworks: artDiscovery.verifiedArtworks,
  };

  if (discoveryCache.size >= 1500) {
    const oldestKey = discoveryCache.keys().next().value;
    if (oldestKey) discoveryCache.delete(oldestKey);
  }
  discoveryCache.set(cacheKey, { result, timestamp: Date.now() });

  return result;
}

/**
 * Formats pre-discovered real-world leads into a compact prompt block (~180-300 tokens max).
 */
export function formatDiscoveryLeadsForPrompt(
  leads: CatalogDiscoveryResult,
  targetCategory: VerifiableCategory | 'all' = 'all'
): string {
  const lines: string[] = [];
  if ((targetCategory === 'all' || targetCategory === 'books') && leads.books.length > 0) {
    lines.push(`- Books: ${leads.books.join(' | ')}`);
  }
  if ((targetCategory === 'all' || targetCategory === 'songs') && leads.songs.length > 0) {
    lines.push(`- Songs: ${leads.songs.join(' | ')}`);
  }
  if ((targetCategory === 'all' || targetCategory === 'movies') && leads.movies.length > 0) {
    lines.push(`- Film & TV: ${leads.movies.join(' | ')}`);
  }
  if ((targetCategory === 'all' || targetCategory === 'games') && leads.games.length > 0) {
    lines.push(`- Video Games: ${leads.games.join(' | ')}`);
  }
  if ((targetCategory === 'all' || targetCategory === 'art') && leads.art.length > 0) {
    lines.push(`- Fine Art: ${leads.art.join(' | ')}`);
  }
  if (lines.length === 0) return '';
  return `\nVERIFIED PUBLIC CATALOG LEADS (prefer these real works or other 100%-certain mainstream works—never fabricate quotes or titles):\n${lines.join('\n')}`;
}

/**
 * Verifies a single cultural reference against real-world catalogs with caching.
 */
export async function verifyCulturalItem(item: any, category: VerifiableCategory): Promise<boolean> {
  if (!item || typeof item !== 'object') return false;
  const title = String(item.title || '').trim();
  if (!title || title.length < 2) return false;

  const creator = String(item.author || item.artist || item.developer || '').trim();
  const cacheKey = `${category}:${normalizeTitle(title)}:${normalizeTitle(creator)}`;
  const cached = getCachedVerification(cacheKey);
  if (cached !== null) return cached;

  let verified = false;
  try {
    switch (category) {
      case 'books':
        verified = await verifyBook(item);
        break;
      case 'songs':
        verified = await verifySong(item);
        break;
      case 'movies':
        verified = await verifyMovie(item);
        break;
      case 'games':
        verified = await verifyGame(item);
        break;
      case 'art':
        verified = await verifyArt(item);
        break;
    }
  } catch {
    verified = false;
  }

  setCachedVerification(cacheKey, verified);
  return verified;
}

/**
 * Filters a list of candidate items in parallel, keeping ONLY items verified to
 * exist in real-world catalogs.
 */
export async function filterVerifiedCulturalItems<T>(
  items: T[],
  category: VerifiableCategory
): Promise<T[]> {
  if (!Array.isArray(items) || items.length === 0) return [];
  const checks = await Promise.all(
    items.map(async (item) => ({
      item,
      ok: await verifyCulturalItem(item, category),
    }))
  );
  const kept = checks.filter((c) => c.ok).map((c) => c.item);
  const droppedCount = items.length - kept.length;
  if (droppedCount > 0) {
    console.log(
      `[CatalogVerifier] Dropped ${droppedCount} unverified ${category} candidate(s) to prevent hallucinations.`
    );
  }
  return kept;
}
