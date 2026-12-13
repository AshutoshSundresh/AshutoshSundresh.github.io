#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const envPath = path.join(__dirname, '../.env.local');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([^#=]+)=(.*)$/);
    if (m) process.env[m[1].trim()] = m[2].trim().replace(/^["']|["']$/g, '');
  }
}

// Letterboxd put Cloudflare in front of every member HTML page (films/by/entry-rating/,
// the profile, films/ratings/ all answer 403 to any client, browser included). The per-member
// RSS feed is still served, and it carries memberRating and tmdbMovieId per entry, so ratings
// now come from there instead of from a scraped grid.
const LETTERBOXD_RSS_URL = 'https://letterboxd.com/ashsundresh/rss/';
const OUT_PATH = path.join(__dirname, '../app/data/topFilms.json');
// The feed only holds the most recent ~38 diary entries, so a highly rated film would silently
// drop off the card once it aged out. Every rating the feed has ever shown is kept here and the
// top N is chosen from the accumulated set.
const LEDGER_PATH = path.join(__dirname, '../app/data/filmRatings.json');
const FILMS_DIR = path.join(__dirname, '../public/images/films');
const TOP_N = 8;
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TMDB_POSTER_BASE = 'https://image.tmdb.org/t/p/w342';
const POSTER_WIDTH = 240;
const POSTER_HEIGHT = 360;
const SCRAPE_RETRY_OPTIONS = { retries: 3, initialDelayMs: 2500 };
const TMDB_RETRY_OPTIONS = { retries: 5, initialDelayMs: 2000 };
const POSTER_DOWNLOAD_RETRY_OPTIONS = { retries: 4, initialDelayMs: 1500 };
const FETCH_TIMEOUT_MS = 60000;
const TMDB_REQUEST_GAP_MS = 450;
/** Upper bound so a bad/missing clock on HTTP-date cannot stall CI forever */
const MAX_RETRY_AFTER_MS = 5 * 60 * 1000;
const RETRY_AFTER_FALLBACK_MS = 10_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class RateLimitError extends Error {
  /** @param {number} retryAfterMs */
  constructor(message, retryAfterMs) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * RFC 7231 Retry-After: delay-seconds or HTTP-date.
 * @param {Response} response
 */
function getRetryAfterMs(response, fallbackMs = RETRY_AFTER_FALLBACK_MS) {
  const raw = response.headers.get('retry-after');
  if (raw == null || raw === '') {
    return Math.min(fallbackMs, MAX_RETRY_AFTER_MS);
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const sec = parseInt(trimmed, 10);
    let ms = sec * 1000;
    if (ms <= 0) ms = Math.min(fallbackMs, MAX_RETRY_AFTER_MS);
    return Math.min(ms, MAX_RETRY_AFTER_MS);
  }
  const when = Date.parse(trimmed);
  if (!Number.isNaN(when)) {
    const ms = when - Date.now();
    if (ms > 0) return Math.min(ms, MAX_RETRY_AFTER_MS);
  }
  return Math.min(fallbackMs, MAX_RETRY_AFTER_MS);
}

async function fetchWithTimeout(url, init = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function withRetry(task, { label, retries, initialDelayMs, factor = 2 }) {
  let delayMs = initialDelayMs;
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    try {
      return await task(attempt);
    } catch (error) {
      if (attempt > retries) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      const rateLimited = error instanceof RateLimitError;
      const waitMs = rateLimited ? error.retryAfterMs : delayMs;
      if (rateLimited) {
        console.warn(`${label} rate limited (${detail}). Waiting ${waitMs}ms per Retry-After.`);
      } else {
        console.warn(`${label} failed on attempt ${attempt}/${retries + 1}: ${detail}. Retrying in ${waitMs}ms.`);
      }
      await sleep(waitMs);
      if (!rateLimited) delayMs *= factor;
    }
  }
}

function parseTitleYear(str) {
  const m = str.match(/^(.+?)\s*\((\d{4})\)\s*$/);
  if (m) return { title: m[1].trim(), year: m[2] };
  return { title: str.trim(), year: null };
}

function slugFromFilmUrl(filmUrl) {
  const m = filmUrl.match(/\/film\/([^/?#]+)/);
  return m ? m[1].replace(/\/$/, '') : null;
}

function tagText(block, tag) {
  const m = block.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`));
  if (!m) return null;
  const text = m[1]
    .trim()
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'");
  return text === '' ? null : text;
}

/** Diary entries from the member RSS feed, newest first. */
async function fetchRecentRatings() {
  const xml = await withRetry(
    async () => {
      const res = await fetchWithTimeout(LETTERBOXD_RSS_URL, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/rss+xml, application/xml;q=0.9' },
      });
      if (res.status === 429) {
        throw new RateLimitError('Letterboxd returned 429', getRetryAfterMs(res));
      }
      if (!res.ok) {
        throw new Error(`Letterboxd RSS HTTP ${res.status}`);
      }
      return res.text();
    },
    { label: 'Letterboxd RSS', ...SCRAPE_RETRY_OPTIONS }
  );

  const entries = [];
  for (const block of xml.match(/<item>[\s\S]*?<\/item>/g) || []) {
    const slug = slugFromFilmUrl(tagText(block, 'link') || '');
    const rating = parseFloat(tagText(block, 'letterboxd:memberRating') || '');
    // Feed items also cover list publications and unrated logs; both lack a usable rating.
    if (!slug || !Number.isFinite(rating)) continue;
    const title = tagText(block, 'letterboxd:filmTitle');
    const year = tagText(block, 'letterboxd:filmYear');
    entries.push({
      slug,
      title: title ? (year ? `${title} (${year})` : title) : slug.replace(/-/g, ' '),
      rating,
      watched: tagText(block, 'letterboxd:watchedDate') || '',
      tmdbId: tagText(block, 'tmdb:movieId'),
    });
  }
  if (entries.length === 0) {
    throw new Error('Letterboxd RSS parsed to zero rated entries — feed shape may have changed.');
  }
  return entries;
}

function loadLedger() {
  if (!fs.existsSync(LEDGER_PATH)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    console.warn(`Could not read ${path.basename(LEDGER_PATH)}, starting a fresh ledger:`, error.message);
    return {};
  }
}

/** Latest rating wins, so a re-rated film moves rather than keeping its old score. */
function mergeIntoLedger(ledger, entries) {
  for (const entry of [...entries].reverse()) {
    ledger[entry.slug] = {
      title: entry.title,
      rating: entry.rating,
      watched: entry.watched,
      tmdbId: entry.tmdbId ?? ledger[entry.slug]?.tmdbId ?? null,
    };
  }
  return ledger;
}

function pickTopFilms(ledger, topN) {
  return Object.entries(ledger)
    .map(([slug, v]) => ({ slug, ...v }))
    .sort((a, b) => b.rating - a.rating || (b.watched || '').localeCompare(a.watched || '') || a.slug.localeCompare(b.slug))
    .slice(0, topN)
    .map((f) => ({ ...f, filmUrl: `https://letterboxd.com/film/${f.slug}/` }));
}

async function downloadAndOptimizePoster(tmdbUrl, slug) {
  let sharp;
  try {
    sharp = require('sharp');
  } catch {
    return null;
  }

  return withRetry(
    async () => {
      const res = await fetchWithTimeout(tmdbUrl);
      if (res.status === 429) {
        throw new RateLimitError('Poster CDN returned 429', getRetryAfterMs(res));
      }
      if (res.status >= 500) {
        throw new Error(`Poster CDN returned ${res.status}`);
      }
      if (!res.ok) {
        throw new Error(`Poster HTTP ${res.status}`);
      }
      const buffer = Buffer.from(await res.arrayBuffer());

      if (!fs.existsSync(FILMS_DIR)) fs.mkdirSync(FILMS_DIR, { recursive: true });

      const outPath = path.join(FILMS_DIR, slug + '.webp');
      await sharp(buffer)
        .resize(POSTER_WIDTH, POSTER_HEIGHT, { fit: 'cover', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toFile(outPath);

      return '/images/films/' + slug + '.webp';
    },
    { label: `Poster download (${slug})`, ...POSTER_DOWNLOAD_RETRY_OPTIONS }
  );
}

async function fetchTMDBPoster(apiKey, title) {
  const { title: q, year } = parseTitleYear(title);
  const url = `https://api.themoviedb.org/3/search/movie?api_key=${apiKey}&query=${encodeURIComponent(q)}${year ? '&year=' + year : ''}`;
  let res;
  try {
    res = await withRetry(async () => {
      const response = await fetchWithTimeout(url);
      if (response.status === 429) {
        throw new RateLimitError(`TMDB returned 429`, getRetryAfterMs(response));
      }
      if (response.status >= 500) {
        throw new Error(`TMDB returned ${response.status}`);
      }
      return response;
    }, { label: `TMDB lookup for "${q}"`, ...TMDB_RETRY_OPTIONS });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`Skipping poster for "${title}" after retries: ${detail}`);
    return null;
  }
  if (!res.ok) return null;
  const data = await res.json();
  const first = data.results && data.results[0];
  if (!first || !first.poster_path) return null;
  return TMDB_POSTER_BASE + first.poster_path;
}

/** The feed gives an exact TMDB id, so prefer it over searching by title. */
async function fetchTMDBPosterById(apiKey, movieId) {
  const url = `https://api.themoviedb.org/3/movie/${encodeURIComponent(movieId)}?api_key=${apiKey}`;
  try {
    const res = await withRetry(async () => {
      const response = await fetchWithTimeout(url);
      if (response.status === 429) {
        throw new RateLimitError('TMDB returned 429', getRetryAfterMs(response));
      }
      if (response.status >= 500) {
        throw new Error(`TMDB returned ${response.status}`);
      }
      return response;
    }, { label: `TMDB lookup for id ${movieId}`, ...TMDB_RETRY_OPTIONS });
    if (!res.ok) return null;
    const data = await res.json();
    return data.poster_path ? TMDB_POSTER_BASE + data.poster_path : null;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`Skipping poster for TMDB id ${movieId} after retries: ${detail}`);
    return null;
  }
}

/** By id where the feed supplied one, else by title for older ledger rows. */
async function resolvePosterUrl(apiKey, film) {
  if (film.tmdbId) {
    const byId = await fetchTMDBPosterById(apiKey, film.tmdbId);
    if (byId) return byId;
  }
  return fetchTMDBPoster(apiKey, film.title);
}

async function main() {
  const apiKey = process.env.NEXT_PUBLIC_TMDB_API_KEY || process.env.TMDB_API_KEY;
  if (!apiKey) {
    console.error('Set NEXT_PUBLIC_TMDB_API_KEY or TMDB_API_KEY (free at themoviedb.org/settings/api)');
    process.exit(1);
  }

  const entries = await fetchRecentRatings();
  const ledger = mergeIntoLedger(loadLedger(), entries);
  const topFilms = pickTopFilms(ledger, TOP_N);
  console.log(`RSS: ${entries.length} rated entries; ledger holds ${Object.keys(ledger).length} films.`);
  for (const f of topFilms) console.log(`  ${f.rating.toFixed(1)}  ${f.title}`);

  const fallback = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="150" height="225" viewBox="0 0 150 225"><rect fill="#2a2a2a" width="150" height="225"/><text x="75" y="115" fill="#666" font-size="12" text-anchor="middle" font-family="sans-serif">?</text></svg>');
  const result = [];
  const keptSlugs = new Set();

  for (let i = 0; i < topFilms.length; i += 1) {
    const f = topFilms[i];
    if (i > 0) await sleep(TMDB_REQUEST_GAP_MS);
    const tmdbUrl = await resolvePosterUrl(apiKey, f);
    const slug = slugFromFilmUrl(f.filmUrl);
    let posterUrl = fallback;

    if (tmdbUrl && slug) {
      const localPath = await downloadAndOptimizePoster(tmdbUrl, slug).catch(() => null);
      posterUrl = localPath || tmdbUrl;
      if (localPath) keptSlugs.add(slug + '.webp');
    } else if (tmdbUrl) {
      posterUrl = tmdbUrl;
    }

    result.push({ title: f.title, filmUrl: f.filmUrl, posterUrl });
  }

  // Remove stale posters from previous runs
  if (fs.existsSync(FILMS_DIR)) {
    for (const file of fs.readdirSync(FILMS_DIR)) {
      if (!keptSlugs.has(file)) {
        fs.unlinkSync(path.join(FILMS_DIR, file));
        console.log('Removed stale poster:', file);
      }
    }
  }

  fs.writeFileSync(OUT_PATH, JSON.stringify(result, null, 2), 'utf8');
  console.log('Wrote', OUT_PATH, '—', result.length, 'films');

  // Sorted by key so the committed diff only moves when a rating actually changes.
  const sortedLedger = Object.fromEntries(Object.entries(ledger).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(sortedLedger, null, 2), 'utf8');
  console.log('Wrote', LEDGER_PATH, '—', Object.keys(sortedLedger).length, 'rated films');

  const { spawnSync } = require('child_process');
  const blurResult = spawnSync('node', ['scripts/generate-blur-placeholders.js'], {
    cwd: path.join(__dirname, '..'),
    stdio: 'inherit',
  });
  if (blurResult.status !== 0) {
    console.warn('Blur placeholder generation exited with', blurResult.status);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
