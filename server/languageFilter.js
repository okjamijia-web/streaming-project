const ENGLISH_COUNTRIES = new Set([
  "united states",
  "united kingdom",
  "usa",
  "uk",
  "canada",
  "australia",
  "new zealand",
  "ireland"
]);

const NON_ENGLISH_PRIMARY = new Set([
  "south korea",
  "korea",
  "japan",
  "china",
  "hong kong",
  "taiwan",
  "india",
  "indonesia",
  "thailand",
  "vietnam",
  "philippines",
  "france",
  "spain",
  "germany",
  "italy",
  "brazil",
  "mexico",
  "argentina",
  "turkey",
  "russia",
  "poland",
  "sweden",
  "denmark",
  "norway",
  "finland",
  "netherlands",
  "iran",
  "egypt",
  "nigeria",
  "portugal",
  "colombia",
  "belgium",
  "switzerland",
  "austria",
  "greece",
  "israel",
  "saudi arabia",
  "united arab emirates",
  "pakistan",
  "bangladesh"
]);

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

class LanguageFilterService {
  constructor() {
    this.cache = new Map(); // imdbId -> { languages: string[]|null, isEnglish: boolean|null, ts: number }
  }

  getCached(imdbId) {
    const entry = this.cache.get(imdbId);
    if (!entry) return null;
    if (Date.now() - entry.ts > CACHE_TTL_MS) {
      this.cache.delete(imdbId);
      return null;
    }
    return entry;
  }

  parseCountries(countryStr) {
    if (!countryStr || typeof countryStr !== "string") return [];
    return countryStr
      .split(",")
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);
  }

  isEnglishByCountry(countryStr) {
    const parts = this.parseCountries(countryStr);
    if (parts.length === 0) return null;

    const primary = parts[0];
    if (ENGLISH_COUNTRIES.has(primary)) return true;
    if (NON_ENGLISH_PRIMARY.has(primary)) return false;

    const hasEnglish = parts.some(c => ENGLISH_COUNTRIES.has(c));
    const hasNonEnglish = parts.some(c => NON_ENGLISH_PRIMARY.has(c));
    if (hasEnglish && !hasNonEnglish) return true;
    if (!hasEnglish && hasNonEnglish) return false;
    return null;
  }

  async batchFetchWikidataLanguages(imdbIds) {
    const validIds = [...new Set(imdbIds)].filter(id => /^tt\d+$/.test(id) && !this.getCached(id));
    if (validIds.length === 0) return;

    const chunkSize = 80;
    for (let i = 0; i < validIds.length; i += chunkSize) {
      const chunk = validIds.slice(i, i + chunkSize);
      const values = chunk.map(id => `"${id}"`).join(" ");
      const sparql = `SELECT ?imdb ?langLabel ?tmdbMovie ?tmdbTv WHERE { VALUES ?imdb { ${values} } ?item wdt:P345 ?imdb. OPTIONAL { ?item wdt:P364 ?lang. } OPTIONAL { ?item wdt:P4947 ?tmdbMovie. } OPTIONAL { ?item wdt:P4983 ?tmdbTv. } SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } }`;

      try {
        const res = await fetch(
          `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
          {
            headers: {
              "User-Agent": "YukNonton/1.0 (https://github.com/okjamijia-web/streaming-project)",
              Accept: "application/sparql-results+json"
            },
            signal: AbortSignal.timeout(5000)
          }
        );
        if (!res.ok) continue;

        const data = await res.json();
        const grouped = new Map();
        for (const b of data?.results?.bindings || []) {
          const imdb = b.imdb?.value;
          if (!imdb) continue;
          if (!grouped.has(imdb)) {
            grouped.set(imdb, { languages: [], tmdbMovieId: null, tmdbTvId: null });
          }
          const entry = grouped.get(imdb);
          const lang = b.langLabel?.value;
          if (lang && !entry.languages.includes(lang)) entry.languages.push(lang);
          if (b.tmdbMovie?.value && !entry.tmdbMovieId) entry.tmdbMovieId = parseInt(b.tmdbMovie.value, 10) || null;
          if (b.tmdbTv?.value && !entry.tmdbTvId) entry.tmdbTvId = parseInt(b.tmdbTv.value, 10) || null;
        }

        const now = Date.now();
        for (const id of chunk) {
          const info = grouped.get(id);
          this.cache.set(id, {
            languages: info && info.languages.length ? info.languages : null,
            tmdbMovieId: info?.tmdbMovieId || null,
            tmdbTvId: info?.tmdbTvId || null,
            ts: now
          });
        }
      } catch (err) {
        console.warn("Wikidata language lookup skipped:", err.message);
      }
    }
  }

  evaluateItem(item, { allowUnknown = false } = {}) {
    const imdbId = item.imdbId || item.id;
    const cached = imdbId ? this.getCached(imdbId) : null;
    const langs = cached?.languages || null;

    if (Array.isArray(langs) && langs.length > 0) {
      const hasEnglish = langs.includes("English");
      if (!hasEnglish) return false;
      if (langs.length === 1) return true;

      // Multi-language entry: ensure primary production isn't predominantly non-English
      const countryCheck = this.isEnglishByCountry(item.country);
      if (countryCheck === false) return false;
      return true;
    }

    const countryCheck = this.isEnglishByCountry(item.country);
    if (countryCheck !== null) return countryCheck;

    return allowUnknown;
  }

  async filterEnglishOnly(items, options = {}) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const imdbIds = items.map(it => it.imdbId || it.id).filter(Boolean);
    await this.batchFetchWikidataLanguages(imdbIds);
    return items
      .filter(it => this.evaluateItem(it, options))
      .map(it => ({ ...it, audioLanguage: "English" }));
  }

  async checkSingleItem(item) {
    const imdbId = item?.imdbId || item?.id;
    if (!imdbId) return true;
    await this.batchFetchWikidataLanguages([imdbId]);
    return this.evaluateItem(item, { allowUnknown: true });
  }

  async resolveTmdbId(imdbId, type = "movie") {
    if (!imdbId || !/^tt\d+$/.test(imdbId)) return null;
    await this.batchFetchWikidataLanguages([imdbId]);
    const entry = this.getCached(imdbId);
    if (!entry) return null;
    return type === "series" ? (entry.tmdbTvId || entry.tmdbMovieId) : (entry.tmdbMovieId || entry.tmdbTvId);
  }
}

module.exports = new LanguageFilterService();
