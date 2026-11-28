const tmdb = require("./tmdb");
const languageFilter = require("./languageFilter");

const SUB_CACHE_TTL_MS = 30 * 60 * 1000;

function srtToVtt(srtText) {
  const cleaned = String(srtText || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
    .trim();

  if (cleaned.startsWith("WEBVTT")) {
    return `${cleaned}\n`;
  }
  return `WEBVTT\n\n${cleaned}\n`;
}

class StremioService {
  constructor() {
    this.demoStream = "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8";
    this.openSubtitlesBase = "https://opensubtitles-v3.strem.io";
    this.subListCache = new Map();
    this.subFileCache = new Map();
  }

  async getIndonesianSubtitles(type, imdbId, season = 1, episode = 1) {
    if (!imdbId || !/^tt\d+$/.test(imdbId)) return [];

    const cleanType = type === "series" ? "series" : "movie";
    const queryId = cleanType === "series" ? `${imdbId}:${season}:${episode}` : imdbId;
    const cacheKey = `${cleanType}:${queryId}`;

    const cached = this.subListCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < SUB_CACHE_TTL_MS)) {
      return cached.list;
    }

    try {
      const url = `${this.openSubtitlesBase}/subtitles/${cleanType}/${encodeURIComponent(queryId)}.json`;
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return [];

      const data = await res.json();
      const rawSubs = Array.isArray(data?.subtitles) ? data.subtitles : [];

      const indSubs = rawSubs
        .filter(s => s && (s.lang === "ind" || s.lang === "id") && s.url)
        .sort((a, b) => {
          const utfScore = (s) => (s.SubEncoding === "UTF-8" ? 1 : 0);
          return utfScore(b) - utfScore(a);
        });

      const seen = new Set();
      const normalized = [];
      for (const s of indSubs) {
        if (seen.has(s.url)) continue;
        seen.add(s.url);

        const idx = normalized.length;
        const vttPath = `/api/subtitles/${cleanType}/${encodeURIComponent(imdbId)}?season=${season}&episode=${episode}&index=${idx}`;
        normalized.push({
          index: idx,
          id: String(s.id || idx),
          lang: "id",
          label: s.subtitleFileName || s.movieReleaseName || `Bahasa Indonesia #${idx + 1}`,
          release: s.movieReleaseName || "",
          encoding: s.SubEncoding || "UTF-8",
          sourceUrl: s.url,
          vttUrl: vttPath,
          srtUrl: `${vttPath}&format=srt`
        });

        if (normalized.length >= 6) break;
      }

      this.subListCache.set(cacheKey, { list: normalized, ts: Date.now() });
      return normalized;
    } catch (err) {
      console.warn("OpenSubtitles v3 fetch skipped:", err.message);
      return [];
    }
  }

  async fetchSubtitleContent(type, imdbId, season = 1, episode = 1, index = 0, format = "vtt") {
    const subs = await this.getIndonesianSubtitles(type, imdbId, season, episode);
    if (subs.length === 0) return null;

    const chosen = subs[index] || subs[0];
    const cacheKey = `${chosen.sourceUrl}:${format}`;
    const cached = this.subFileCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < SUB_CACHE_TTL_MS)) {
      return cached;
    }

    try {
      const res = await fetch(chosen.sourceUrl, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;

      const rawText = await res.text();
      const content = format === "srt" ? rawText : srtToVtt(rawText);
      const entry = {
        content,
        filename: chosen.label,
        format,
        ts: Date.now()
      };
      this.subFileCache.set(cacheKey, entry);
      return entry;
    } catch (err) {
      console.warn("Failed to download subtitle file:", err.message);
      return null;
    }
  }

  async resolveStreams(type, id, season = 1, episode = 1, originBase = "") {
    const item = await tmdb.getDetail(id, type);
    const imdbId = (item && item.imdbId) || (id.startsWith("tt") ? id : "tt15398776");
    const resolvedType = (item && item.type) || type;
    let tmdbId = item ? item.tmdbId : (!isNaN(id) ? id : null);
    if (!tmdbId && /^tt\d+$/.test(imdbId)) {
      tmdbId = await languageFilter.resolveTmdbId(imdbId, resolvedType);
    }
    const title = item ? item.title : "Title";

    const indoSubs = await this.getIndonesianSubtitles(resolvedType, imdbId, season, episode);

    const targetId = tmdbId || imdbId;
    const isSeries = resolvedType === "series";
    const embedSegment = isSeries ? `tv/${targetId}/${season}/${episode}` : `movie/${targetId}`;

    const embedwaveNxshaUrl = `https://embedwave.cc/embed/${embedSegment}?server=nxsha&autoplay=1`;
    const embedwaveCinesrcUrl = `https://embedwave.cc/embed/${embedSegment}?server=cinesrc&autoplay=1`;
    const embedwaveVideasyUrl = `https://embedwave.cc/embed/${embedSegment}?server=videasy&autoplay=1`;

    const vidlinkTarget = (isSeries && tmdbId && !isNaN(tmdbId))
      ? `tv/${tmdbId}/${season}/${episode}`
      : `movie/${targetId}`;
    let vidlinkBase = isSeries && (!tmdbId || isNaN(tmdbId))
      ? `https://embedwave.cc/embed/${embedSegment}?server=cinesrc`
      : `https://vidlink.pro/${vidlinkTarget}?primaryColor=E50914&secondaryColor=141414&iconColor=ffffff&title=false&poster=true`;

    if (vidlinkBase.startsWith("https://vidlink.pro") && indoSubs.length > 0 && originBase.startsWith("https://")) {
      const subFileUrl = `${originBase}${indoSubs[0].vttUrl}`;
      vidlinkBase += `&sub_file=${encodeURIComponent(subFileUrl)}&sub_label=${encodeURIComponent("Bahasa Indonesia")}`;
    }

    const stremioDeepLink = `stremio:///detail/${resolvedType}/${imdbId}`;

    const hlsSubtitles = indoSubs.length > 0
      ? [
          { lang: "id", label: `Bahasa Indonesia (${indoSubs[0].label})`, url: indoSubs[0].vttUrl },
          { lang: "en", label: "English [Fallback]", url: "/api/subtitles/en" }
        ]
      : [
          { lang: "id", label: "Bahasa Indonesia", url: "/api/subtitles/id" },
          { lang: "en", label: "English [CC]", url: "/api/subtitles/en" }
        ];

    return {
      id,
      type: resolvedType,
      title,
      tmdbId,
      imdbId,
      season,
      episode,
      audioLanguage: (item && item.audioLanguage) || "English",
      hasIndonesianSubtitles: indoSubs.length > 0,
      subtitles: indoSubs,
      streams: [
        {
          id: "embedwave",
          name: "Server HD 1 · EmbedWave Multi HD (Bebas Iklan)",
          type: "embed",
          sandbox: true,
          url: embedwaveNxshaUrl,
          description: "Tanpa Pop-up & Iklan · Audio English & Multi-Subtitle"
        },
        {
          id: "embedwave-cinesrc",
          name: "Server HD 2 · EmbedWave Cinesrc (Bebas Iklan)",
          type: "embed",
          sandbox: false,
          url: embedwaveCinesrcUrl,
          description: "Server Alternatif Zero-Ads · Dukungan Subtitle Indonesia"
        },
        {
          id: "embedwave-videasy",
          name: "Server HD 3 · EmbedWave 4K (Bebas Iklan)",
          type: "embed",
          sandbox: false,
          url: embedwaveVideasyUrl,
          description: "Mirror 4K Jernih Tanpa Redirect Iklan"
        },
        {
          id: "vidlink",
          name: indoSubs.length > 0
            ? "Server HD 4 · VidLink Full HD (+ Auto Sub Indo)"
            : "Server HD 4 · VidLink Full HD",
          type: "embed",
          sandbox: false,
          url: vidlinkBase,
          supportsExternalSub: vidlinkBase.startsWith("https://vidlink.pro"),
          description: "Player Full HD dengan Injeksi Subtitle Indonesia (HTTPS)"
        },
        {
          id: "stremio",
          name: "Buka di Aplikasi Stremio (Torrentio + OpenSubtitles)",
          type: "app",
          url: stremioDeepLink,
          description: "Nonton langsung via Stremio Desktop / Smart TV"
        },
        {
          id: "hls",
          name: "Player Uji Kontrol + Test Sub Indo (HLS)",
          type: "hls",
          url: this.demoStream,
          description: "Player Uji Kontrol Internal dengan Track OpenSubtitles v3",
          subtitles: hlsSubtitles
        }
      ]
    };
  }

  getVttSubtitle(lang) {
    if (lang === "id") {
      return `WEBVTT

1
00:00:02.000 --> 00:00:06.000
Subtitle Bahasa Indonesia belum tersedia untuk judul ini di OpenSubtitles v3.
`;
    }

    return `WEBVTT

1
00:00:02.000 --> 00:00:06.000
English fallback subtitle preview on YukNonton.
`;
  }
}

module.exports = new StremioService();
