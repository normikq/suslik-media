package ru.suslikovanora.media.core

import org.json.JSONObject
import java.text.Normalizer
import java.util.Locale
import kotlin.math.truncate

data class MediaMeta(
    val title: String?,
    val original: String?,
    val year: Int?,
    val kind: String?,
    val edition: String?,
    val source: String?,
    val posterQueries: List<String>,
    val poster: String? = null,
    val titleRu: String? = null,
    val animation: Boolean? = null,
    val lang: String? = null
) {
    val authoritative get() = source == "ai" || source == "tmdb"
}

private fun parseMediaMeta(json: JSONObject?): MediaMeta? {
    if (json == null) return null
    fun text(key: String) = (json.opt(key) as? String)?.trim()?.takeIf { it.isNotEmpty() }
    val queries = json.optJSONArray("posterQueries")
    return MediaMeta(
        title = text("title"), original = text("original"),
        year = json.optInt("year").takeIf { it > 0 },
        kind = text("kind"), edition = text("edition"), source = text("source"),
        posterQueries = if (queries == null) emptyList() else (0 until queries.length()).mapNotNull {
            (queries.opt(it) as? String)?.takeIf(String::isNotBlank)
        },
        poster = text("poster")?.takeIf { it.startsWith("/api/poster/img/") },
        titleRu = text("title_ru") ?: text("titleRu"),
        animation = if (json.has("animation") && !json.isNull("animation")) json.optBoolean("animation") else null,
        lang = text("lang")
    )
}

/** One entry of a torrent's file tree, flattened by the server (folders included, so indexes match the server). */
data class MFile(
    val index: Int,
    val name: String,
    val path: String,
    val isFolder: Boolean,
    val size: Long,
    val link: String?,
    val meta: MediaMeta? = null,
    val tid: String? = null
)

data class Magnet(
    val id: Long,
    val name: String,
    val status: String,
    val statusCode: Int,
    val size: Long,
    val downloaded: Long,
    val files: List<MFile>,
    val canRemove: Boolean,
    val favorite: Boolean = false, // per device, shown first in the library
    val mine: Boolean = false, // in the owner's own list «Мои фильмы» (server: services/shelf.js)
    val aiTitle: AiTitle? = null, // suggested by the server's AI (services/aititle.js)
    val canAiTitle: Boolean = false, // this user added the ready torrent (or is admin): may ask the AI and accept / reject
    val tid: String? = null, // resolved title ID from /api/library
    val meta: MediaMeta? = null,
    val addedAt: Long? = null // confirmed upload timestamp (ms Unix) when provided by the server
) {
    val ready get() = statusCode == 4
    val downloading get() = statusCode < 4
    val failed get() = statusCode >= 5
    val progress: Float get() = if (size > 0) (downloaded.toFloat() / size).coerceIn(0f, 1f) else 0f
}

/**
 * Title and season the server's AI suggested for a torrent (services/aititle.js). [status]: "suggested", "accepted",
 * "rejected" or "none" (the answer failed the server's check). Only an accepted one is used for grouping; the regexes
 * stay the main way.
 */
data class AiTitle(
    val base: String,
    val season: Int?,
    val model: String,
    val at: Long,
    val status: String,
    val kind: String? = null, // "movie" | "series" | "collection": what the release is, applied once accepted
    val stale: Boolean = false, // answered by an older server version: may be asked again
    val original: String? = null, // original title (English when not in Latin letters) — for the TMDB poster
    val year: Int? = null, // the film's year / the show's first season
    val edition: String? = null,
    val canonicalId: String? = null
) {
    val accepted get() = status == "accepted" && base.isNotBlank()
    /** «Dune (2021)»: the server picks the TMDB result of that year. Null without an original title. */
    val posterQuery: String? get() = original?.takeIf { it.isNotBlank() }?.let { o -> if (year != null) "$o ($year)" else o }
}

private val AI_STATUSES = setOf("suggested", "accepted", "rejected", "none")
private val AI_KINDS = setOf("movie", "series", "collection")

fun parseAiTitle(a: JSONObject?): AiTitle? {
    if (a == null) return null
    val status = a.optString("status")
    if (status !in AI_STATUSES) return null
    return AiTitle(
        base = a.optString("base").trim(),
        season = if (a.has("season") && !a.isNull("season")) a.optInt("season") else null,
        model = a.optString("model"),
        at = a.optLong("at", 0L),
        status = status,
        kind = a.optString("kind").takeIf { it in AI_KINDS },
        stale = a.optBoolean("stale", false),
        original = a.optString("original").trim().takeIf { it.isNotEmpty() && !a.isNull("original") },
        year = if (a.has("year") && !a.isNull("year")) a.optInt("year").takeIf { it in 1880..2100 } else null,
        edition = a.optString("edition").trim().takeIf { it.isNotEmpty() && !a.isNull("edition") },
        canonicalId = a.optString("canonical_id").trim().takeIf { it.isNotEmpty() && !a.isNull("canonical_id") }
    )
}

/** When this user may ask the AI again (server ms, 0 — now): top-level `aiTitleReadyAt` of /api/library. */
fun aiTitleReadyAt(json: JSONObject): Long = json.optLong("aiTitleReadyAt", 0L)

private fun parseAddedAt(raw: Any?): Long? {
    if (raw !is Number) return null
    val d = raw.toDouble()
    if (!d.isFinite() || d <= 0.0 || d >= 9e15 || truncate(d) != d) return null
    return d.toLong().takeIf { it > 0L }
}

fun parseLibrary(json: JSONObject): List<Magnet> {
    val arr = json.optJSONArray("magnets") ?: return emptyList()
    val out = ArrayList<Magnet>(arr.length())
    for (i in 0 until arr.length()) {
        val m = arr.optJSONObject(i) ?: continue
        val filesArr = m.optJSONArray("files")
        val files = ArrayList<MFile>()
        if (filesArr != null) for (j in 0 until filesArr.length()) {
            val f = filesArr.optJSONObject(j) ?: continue
            val ftid = (f.opt("tid") as? String)?.trim()?.takeIf {
                it.startsWith("tmdb:movie:") || it.startsWith("tmdb:tv:") || it.startsWith("cid:")
            }
            files += MFile(
                index = j,
                name = f.optString("name"),
                path = f.optString("path"),
                isFolder = f.optString("type") == "folder",
                size = f.optLong("size", 0L),
                link = f.optString("sourceLink").takeIf { it.startsWith("https://") },
                meta = parseMediaMeta(f.optJSONObject("meta")),
                tid = ftid
            )
        }
        out += Magnet(
            id = m.optLong("id"),
            name = m.optString("name").ifBlank { "Magnet ${m.optLong("id")}" },
            status = m.optString("status"),
            statusCode = m.optInt("statusCode", 0),
            size = m.optLong("size", 0L),
            downloaded = m.optLong("downloaded", 0L),
            files = files,
            canRemove = m.optBoolean("canRemove", true),
            favorite = m.optBoolean("favorite", false),
            mine = m.optBoolean("mine", false),
            aiTitle = parseAiTitle(m.optJSONObject("aiTitle")),
            canAiTitle = m.optBoolean("canAiTitle", false),
            tid = (m.opt("tid") as? String)?.takeIf { it.isNotBlank() },
            meta = parseMediaMeta(m.optJSONObject("meta")),
            addedAt = parseAddedAt(m.opt("addedAt"))
        )
    }
    return out
}

/** A stretch of a video, [startMs] to [endMs]. */
data class TimeRange(val startMs: Long, val endMs: Long) {
    operator fun contains(t: Long) = t in startMs until endMs
    val lengthMs get() = endMs - startMs
}

/** Where the opening and the end credits of a video are (core/MarkersDetector.kt: chapters of the file, then the server). */
data class MediaMarkers(
    val intro: TimeRange? = null,
    val credits: TimeRange? = null // to the end of the video
) {
    val isEmpty get() = intro == null && credits == null
}

// ---- the same rules as the website (buildPlaylist / parseEpisode / escapeTitle) ----------------

private val VIDEO_EXT = Regex("""\.(mkv|mp4|avi|mov|webm|m4v|m2ts|ts|iso)$""", RegexOption.IGNORE_CASE)
private val SAMPLE = Regex("""(^|[/._ -])sample([/._ -]|$)""", RegexOption.IGNORE_CASE)
// Compiled once: building playlists for a few hundred torrents must not recompile patterns per file.
private val IC = RegexOption.IGNORE_CASE
private val NAT_TOKEN = Regex("""\d+|\D+""")
private val DIR_SEASON = Regex("""(?:^|/)(?:season|сезон)[ ._-]?(\d{1,2})(?:/|$)""", IC)
private val DIR_S = Regex("""(?:^|/)S(\d{1,2})(?:/|$)""", IC)
private val ANY_SEASON = Regex("""(?:season|сезон)[ ._-]?(\d{1,2})""", IC)
private val SXXEYY = Regex("""S(\d{1,2})[ ._-]?E(\d{1,3})""", IC)
private val NXNN = Regex("""(?:^|[^\d])(\d{1,2})x(\d{2,3})(?!\d)""", IC)
private val EP_WORD = Regex("""(?:^|[^a-z0-9а-я])(?:e|ep|episode|серия)[ ._-]?(\d{1,3})(?!\d)""", IC)
private val LEAD_NUM = Regex("""^\s*(\d{1,3})(?=[ ._-])""")
// One season in the release's name: «Show.S02.1080p», «Сезон: 2», «2-й сезон», «Season 2»; ranges («S01-S03», «Сезон: 1-3»,
// «1-3 сезон») say nothing. Without lookbehind and \p{L}: the website and the TV (Chromium 56) use the same patterns.
private val UNICODE_SPACES = Regex("""[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]""")
private val NAME_SEASON_EP_RANGE = Regex(
    """(\d{1,2}[ ._]*(?:-?(?:й|ый|ий|st|nd|rd|th))?[ ._]*(?:season|сезон))\s*:\s*\d{1,3}\s*[-–]\s*\d{1,3}(?:\s*(?:сери\p{L}*|эпиз\p{L}*|ep(?:isodes?)?))?(?:\s+из\s+(?:\d{1,3}|xx|\?+))?""", IC
)
private val NAME_SEASON_RANGE = Regex(
    """(?:season|сезон)[a-zа-яё]*[ ._:]*\d{1,2}[ ._]*[-–][ ._]*\d|\d[ ._]*[-–][ ._]*\d{1,2}[ ._]*(?:-?[a-zа-яё]{1,2}[ ._]*)?(?:season|сезон)|(?:^|[^a-zа-яё0-9])s\d{1,2}[ ._]*[-–][ ._]*s?\d""", IC
)
private val NAME_SEASON = Regex(
    """(?:^|[^a-zа-яё0-9])s(\d{1,2})(?=e\d|[^a-zа-яё0-9]|$)|(?:season|сезон)[ ._:]*(\d{1,2})(?!\d)|(?:^|\D)(\d{1,2})[ ._]*(?:-?(?:й|ый|ий|st|nd|rd|th))?[ ._]*(?:season|сезон)(?![a-zа-яё0-9])""", IC
)
private val BARE_BRACKETS = Regex("""\[([^\]]*)\]|\(([^)]*)\)|\{([^}]*)\}""")
private val BARE_NOT_SEASON_PASS1 = Regex(
    """(?:2160|1080|720|480|576)[pi]|[xh][ ._-]?26[45]|(?<!\d)\d+(?:[.,]\d+)?[ -]?(?:fps|kbps|mbps|bit|gb|mb)(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(?:[248]k|uhd|3d|av1|hevc|avc|xvid|hdr10?\+?|sdr|dv|dovi|remux|bdrip|dcp[- ]?rip|bdremux|brrip|web[ ._-]?dl|web[ ._-]?rip|blu[ ._-]?ray|hdtv|dvdrip|aac|ac3|eac3|dts(?:-?hd)?|truehd|atmos|flac|mp3|opus)(?![\p{L}\p{N}])|(?<!\d)(?:19|20)\d{2}(?!\d)""", IC
)
private val BARE_NOT_SEASON_AUDIO = Regex("""(?:^|[^0-9])[1-9]\.[01](?!\d)""")
private val BARE_BRACKET_RELEASE_WORDS = Regex(
    """(?<![\p{L}\p{N}])(?:rus|eng|jap|jpn|ukr|ger|fra|spa|ita|kor|chi|sub|subs|multi(?:-\d+)?|dub|mvo|dvo|lvo|avo|raw|raws|proper|repack|limited|internal|hybrid|upscale|ai|web|dl|rip|bd|tv|hdr|dolby|vision|amzn|nf|dsnp|hmax|yts|rarbg|p\d+|v\d+|г\.?)(?![\p{L}\p{N}])""", IC
)
private val BARE_BRACKET_LEFTOVER = Regex("""[\p{L}\p{N}]""")
private val BARE_DIGIT_DOT_DIGIT = Regex("""(\d)\.(\d)""")
private val BARE_DOT_SENTINEL = Regex("""\u0001""")
private val BARE_TRAILING_NUM = Regex("""^(.+?)[\s_-]+(\d{1,2})$""")
private val BARE_PART_TAIL = Regex("""(?<![\p{L}\p{N}])(?:part|pt|часть|ч|cour|vol(?:ume)?|том|chapter|глава)\.?$""", IC)
private val BARE_EDGE_PUNCT = Regex("""^[\s:;,|/–—-]+|[\s:;,|/–—-]+$""")
private val DOTS = Regex("[._]+")
private val BRACKETS = Regex("""[\[\](){}]""")
private val SPACES = Regex("""\s+""")

data class Episode(val season: Int, val episode: Int, val file: MFile, val title: String? = null) // title: film of a collection
data class Season(val season: Int, val items: List<Episode>)

sealed class Playable {
    data class Movie(val file: MFile) : Playable()
    data class Series(val seasons: List<Season>) : Playable()
    object None : Playable()
}

private fun basename(path: String) = path.replace('\\', '/').substringAfterLast('/')

/** Natural order: "Episode 2" before "Episode 10" (like localeCompare with numeric: true). */
private val natural = Comparator<String> { a, b ->
    val ra = NAT_TOKEN.findAll(a.lowercase(Locale.ROOT)).map { it.value }.toList()
    val rb = NAT_TOKEN.findAll(b.lowercase(Locale.ROOT)).map { it.value }.toList()
    for (i in 0 until minOf(ra.size, rb.size)) {
        val x = ra[i]; val y = rb[i]
        val c = if (x[0].isDigit() && y[0].isDigit()) {
            val nx = x.trimStart('0'); val ny = y.trimStart('0')
            if (nx.length != ny.length) nx.length - ny.length else nx.compareTo(ny)
        } else x.compareTo(y)
        if (c != 0) return@Comparator c
    }
    ra.size - rb.size
}

private fun seasonOf(path: String): Int? {
    val p = path.replace('\\', '/')
    val m = DIR_SEASON.find(p) ?: DIR_S.find(p)
    return m?.groupValues?.get(1)?.toInt()
}

/**
 * The season the release's name gives, if it names exactly one ([NAME_SEASON]). Episodes whose files do not say their
 * season («Show.S02/Show.E01.mkv», «Сериал (2 сезон)/01 [1080p].mkv») take it instead of season 1, or a merged show
 * would call its second season «Сезон 1» on the banner and in the version picker.
 */
private fun normalizeSpaces(s: String): String = UNICODE_SPACES.replace(s, " ")

fun nameSeason(name: String): Int? {
    val normalized = NAME_SEASON_EP_RANGE.replace(normalizeSpaces(name), "$1")
    if (NAME_SEASON_RANGE.containsMatchIn(normalized)) return null
    val nums = NAME_SEASON.findAll(normalized).mapNotNull { m -> m.groupValues.drop(1).firstOrNull { it.isNotEmpty() }?.toInt() }.toSet()
    return nums.singleOrNull()?.takeIf { it > 0 }
}

private fun hasExplicitFileSeason(path: String): Boolean {
    val p = normalizeSpaces(path.replace('\\', '/'))
    val name = p.substringAfterLast('/')
    return seasonOf(p) != null ||
        SXXEYY.containsMatchIn(name) || SXXEYY.containsMatchIn(p) ||
        NXNN.containsMatchIn(name) ||
        ANY_SEASON.containsMatchIn(p) || DIR_S.containsMatchIn(p)
}

private fun withSingleSeason(p: Playable, season: Int): Playable {
    val one = (p as? Playable.Series)?.seasons?.singleOrNull() ?: return p
    if (one.season == season) return p
    return Playable.Series(listOf(Season(season, one.items.map { it.copy(season = season) })))
}

private fun tmdbTvIdOf(tid: String?): String? =
    tid?.takeIf { it.startsWith("tmdb:tv:") && it.length > 8 }

private fun hasDisallowedBracketText(normalizedName: String): Boolean {
    for (m in BARE_BRACKETS.findAll(normalizedName)) {
        if (normalizedName.substring(0, m.range.first).isBlank()) continue
        var inner = m.groupValues[1].ifBlank { m.groupValues[2].ifBlank { m.groupValues[3] } }
        inner = BARE_NOT_SEASON_PASS1.replace(inner, " ")
        inner = BARE_NOT_SEASON_AUDIO.replace(inner, " ")
        inner = BARE_BRACKET_RELEASE_WORDS.replace(inner, " ")
        if (BARE_BRACKET_LEFTOVER.containsMatchIn(inner)) return true
    }
    return false
}

private data class BareRefInfo(
    val eligible: Boolean,
    val tmdbTvId: String? = null,
    val peerKey: String = "",
    val metaTitleKey: String = "",
    val metaOrigKey: String = ""
)

private fun bareNameSeason(m: Magnet, p: Playable, ownAuthKeys: List<String>, refKeys: List<String>): Int? {
    if (refKeys.isEmpty()) return null
    val one = (p as? Playable.Series)?.seasons?.singleOrNull() ?: return null
    if (one.season != 1 || isCollection(p, m)) return null
    if (m.aiTitle?.takeIf { it.accepted }?.season != null) return null
    val normName = normalizeSpaces(m.name)
    val normalizedSeasonCheck = NAME_SEASON_EP_RANGE.replace(normName, "$1")
    if (nameSeason(normName) != null || NAME_SEASON_RANGE.containsMatchIn(normalizedSeasonCheck)) return null
    if (one.items.any { hasExplicitFileSeason(it.file.path) }) return null
    if (hasDisallowedBracketText(normName)) return null

    var s = normName.replace(BARE_BRACKETS, " ")
    s = s.replace(BARE_NOT_SEASON_PASS1, " ")
    s = s.replace(BARE_NOT_SEASON_AUDIO, " ")
    s = s.replace(BARE_DIGIT_DOT_DIGIT, "$1\u0001$2")
    s = s.replace(DOTS, " ")
    s = s.replace(BARE_DOT_SENTINEL, ".")
    s = s.replace(TAGS, "")
    s = s.replace(SPACES, " ").trim().replace(BARE_EDGE_PUNCT, "").trim()
    val tm = BARE_TRAILING_NUM.find(s) ?: return null
    val prefix = tm.groupValues[1].replace(BARE_EDGE_PUNCT, "").trim()
    if (prefix.isBlank() || BARE_PART_TAIL.containsMatchIn(prefix)) return null
    val n = tm.groupValues[2].toIntOrNull() ?: return null
    if (n !in 2..30) return null
    val prefixKey = titleKey(prefix)
    if (prefixKey.isBlank()) return null
    if (ownAuthKeys.isNotEmpty()) {
        val fullKey = titleKey("$prefix $n")
        if (prefixKey !in ownAuthKeys && fullKey in ownAuthKeys) return null
    }
    return if (prefixKey in refKeys) n else null
}

fun episodePair(path: String, defaultSeason: Int = 1): Pair<Int, Int>? = parseEpisode(path, defaultSeason)

private fun parseEpisode(path: String, defaultSeason: Int = 1): Pair<Int, Int>? {
    val p = path.replace('\\', '/')
    val name = p.substringAfterLast('/')
    val folderSeason = (ANY_SEASON.find(p) ?: DIR_S.find(p))?.groupValues?.get(1)?.toInt()
    (SXXEYY.find(name) ?: SXXEYY.find(p))
        ?.let { return it.groupValues[1].toInt() to it.groupValues[2].toInt() }
    NXNN.find(name)
        ?.let { return it.groupValues[1].toInt() to it.groupValues[2].toInt() }
    EP_WORD.find(name)
        ?.let { return (folderSeason ?: defaultSeason) to it.groupValues[1].toInt() }
    if (folderSeason != null) {
        LEAD_NUM.find(name)?.let { return folderSeason to it.groupValues[1].toInt() }
    }
    return null
}

/**
 * Образ диска (.iso). Плееры его по ссылке зеркала не открывают (mpv читает Blu-ray-образ только через libbluray
 * с диска, FFmpeg по HTTP видит байты UDF и бесконечно «грузит»): плеер сразу говорит об этом (ТВ — `support.js`).
 * [nameOrUrl] — путь файла в раздаче или адрес зеркала (имя файла — в пути, до `?`).
 */
fun isDiscImage(nameOrUrl: String): Boolean =
    nameOrUrl.substringBefore('?').substringBefore('#').endsWith(".iso", ignoreCase = true)

fun mainVideo(m: Magnet): MFile? {
    val vids = m.files.filter { !it.isFolder && VIDEO_EXT.containsMatchIn(it.path) }
    val real = vids.filter { !isDiscImage(it.path) }
    return (real.ifEmpty { vids }).maxByOrNull { it.size }
}

/** What to play: from the files, then the kind and season the owner accepted from the AI ([applyAiTitle]). */
fun buildPlayable(m: Magnet): Playable {
    var p = applyAiTitle(playableByFiles(m), m)
    val meta = m.meta
    if (meta != null && meta.authoritative) {
        val ownKeys = listOfNotNull(
            meta.title?.takeIf { it.isNotBlank() }?.let(::titleKey)?.takeIf { it.isNotBlank() },
            meta.original?.takeIf { it.isNotBlank() }?.let(::titleKey)?.takeIf { it.isNotBlank() }
        )
        bareNameSeason(m, p, ownKeys, ownKeys)?.let { p = withSingleSeason(p, it) }
    }
    return p
}

// Word boundaries by letters and digits of any script. Java's \b (JDK 19+) treats Cyrillic as non-word, so
// "\bтрилогия\b" never matched on the PC while Android (ICU) matched it: the same torrent was a show on one, a trilogy on the other.
private const val NB = """(?<![\p{L}\p{N}])"""
private const val NA = """(?![\p{L}\p{N}])"""
/** Words that name a set of films («трилогия», «Trilogy», «3 в 1», «все части», «8 фильмов»): a collection unless the name says season. */
private val COLLECTION_STRONG = Regex(
    NB + """(?:(?:кино)?(?:трилоги[яи]|дилоги[яи]|тетралоги[яи]|квадр[ио]логи[яи]|пенталоги[яи]|гексалоги[яи]|франшиз[аеы])|киносаг[аеиы]|trilogy|duology|dilogy|tetralogy|quadrilogy|franchise|\d{1,2}\s*[-–—]?\s*(?:в|in)\s*1|все\s+части|все\s+фильмы|\d{1,2}\s+фильм(?:а|ов))""" + NA,
    IC
)
/**
 * Words that name a set of films or a whole show («Сага о Винланде», «Complete Collection», an anthology series): they count
 * only when the files are films of different years.
 */
private val COLLECTION_WEAK = Regex(NB + """(?:коллекци[яи]|сборник|антологи[яи]|саг[аеиы]|boxset|box[- ]set|collection|anthology|saga)""" + NA, IC)
/** Both kinds of words: stripped from a collection's name when its films are titled. */
private val COLLECTION_WORDS = Regex(COLLECTION_STRONG.pattern + "|" + COLLECTION_WEAK.pattern, IC)

/** Every file has a year in its name or immediate parent folder and the years differ: films of a franchise, not episodes. */
private fun filmsByYear(files: List<MFile>): Boolean {
    val years = files.map { file ->
        val parts = file.path.replace('\\', '/').split('/').filter { it.isNotEmpty() }
        val start = (parts.size - 2).coerceAtLeast(0)
        (parts.lastIndex downTo start).firstNotNullOfOrNull { idx -> YEAR_IN_NAME.find(parts[idx])?.value } ?: return false
    }
    return years.toSet().size >= 2
}

/** The torrent's name says it is a set of films ([COLLECTION_STRONG], or a weak word with films by year) and not a season. */
private fun namedCollection(m: Magnet, files: List<MFile>): Boolean =
    !SERIES_HINT.containsMatchIn(m.name) &&
        (COLLECTION_STRONG.containsMatchIn(m.name) || (COLLECTION_WEAK.containsMatchIn(m.name) && filmsByYear(files)))

/**
 * A set of films played as a list: the owner accepted «сборник» from the AI (and «сериал» / «фильм» from it rule it out),
 * the films are titled ([collectionOf]), or the name says so ([COLLECTION_STRONG] without season marks).
 */
fun isCollection(p: Playable, m: Magnet? = null): Boolean {
    m?.meta?.takeIf { it.authoritative }?.kind?.let { return it == "collection" }
    m?.aiTitle?.takeIf { it.accepted }?.kind?.let { return it == "collection" }
    if (p !is Playable.Series) return false
    if (p.seasons.firstOrNull()?.items?.firstOrNull()?.title != null) return true
    return m != null && COLLECTION_STRONG.containsMatchIn(m.name) && !SERIES_HINT.containsMatchIn(m.name)
}

/** What kind of a set of films a collection is; [trKey] — its string in the apps' strings/ru.json. */
enum class CollectionKind(val label: String, val trKey: String) {
    Trilogy("Кинотрилогия", "library.kinotrilogiya"),
    Dilogy("Дилогия", "library.dilogiya"),
    Tetralogy("Кинотетралогия", "library.kinotetralogiya"),
    Compilation("Сборник", "library.sbornik"),
    Anthology("Антология", "library.antologiya"),
    Collection("Коллекция", "library.kollektsiya"),
    Franchise("Кинофраншиза", "library.kinofranshiza")
}

private val KIND_TRILOGY = Regex(NB + """(?:(?:кино)?трилоги[яи]|trilogy)""" + NA, IC)
private val KIND_DILOGY = Regex(NB + """(?:(?:кино)?дилоги[яи]|duology|dilogy)""" + NA, IC)
private val KIND_TETRALOGY = Regex(NB + """(?:(?:кино)?(?:квадр[ио]логи[яи]|тетралоги[яи])|quadrilogy|tetralogy)""" + NA, IC)
private val KIND_COMPILATION = Regex(NB + """сборник""" + NA, IC)
private val KIND_ANTHOLOGY = Regex(NB + """(?:антологи[яи]|anthology)""" + NA, IC)
private val KIND_COLLECTION = Regex(NB + """(?:коллекци[яи]|collection|boxset|box[- ]set)""" + NA, IC)

/** The words of the name first («Дилогия» with three files is still a dilogy), then the number of films. */
fun collectionKind(filmCount: Int, name: String = ""): CollectionKind = when {
    KIND_TRILOGY.containsMatchIn(name) -> CollectionKind.Trilogy
    KIND_DILOGY.containsMatchIn(name) -> CollectionKind.Dilogy
    KIND_TETRALOGY.containsMatchIn(name) -> CollectionKind.Tetralogy
    filmCount == 2 -> CollectionKind.Dilogy
    filmCount == 3 -> CollectionKind.Trilogy
    filmCount == 4 -> CollectionKind.Tetralogy
    KIND_COMPILATION.containsMatchIn(name) -> CollectionKind.Compilation
    KIND_ANTHOLOGY.containsMatchIn(name) -> CollectionKind.Anthology
    KIND_COLLECTION.containsMatchIn(name) -> CollectionKind.Collection
    else -> CollectionKind.Franchise
}

/** Russian plural: pluralRu(3, "фильм", "фильма", "фильмов") = "фильма". */
fun pluralRu(n: Int, one: String, few: String, many: String): String = when {
    n % 10 == 1 && n % 100 != 11 -> one
    n % 10 in 2..4 && n % 100 !in 12..14 -> few
    else -> many
}

fun filmCountRu(count: Int): String = "$count " + pluralRu(count, "фильм", "фильма", "фильмов")

/** Films of a collection, in play order (empty for anything else). */
fun collectionFilms(item: LibraryItem): List<Episode> =
    if (isCollection(item.playable, item.m)) (item.playable as? Playable.Series)?.seasons?.flatMap { it.items }.orEmpty() else emptyList()

private val COLLECTION_BONUS_PATH = Regex(
    """(?:^|/)(?:extras?|bonus(?:es)?|featurettes?|behind[ ._-]?the[ ._-]?scenes|making[ ._-]?of|deleted[ ._-]?scenes?|alternate[ ._-]?endings?|gag[ ._-]?reel|bloopers?|outtakes?|trailers?|teasers?|interviews?|sample|доп[^/]*|бонус[^/]*|допы|трейлер[^/]*|тизер[^/]*|интервью|удаленн[^/]*сцен[^/]*|вырезанн[^/]*сцен[^/]*|как[ ._-]*снимали|о[ ._-]*фильме|неудачн[^/]*дубл[^/]*)(?:/|$)""",
    IC
)
private val COLLECTION_BONUS_NAME = Regex(
    NB + """(?:extras?|bonus(?:es)?|featurettes?|behind[ ._-]?the[ ._-]?scenes|making[ ._-]?of|deleted[ ._-]?scenes?|alternate[ ._-]?endings?|gag[ ._-]?reel|bloopers?|outtakes?|trailers?|teasers?|interviews?|sample|бонус\p{L}*|доп(?:\.|олнительн\p{L}*)?[ ._-]*материал\p{L}*|допы|трейлер\p{L}*|тизер\p{L}*|интервью|удаленн\p{L}*[ ._-]*сцен\p{L}*|вырезанн\p{L}*[ ._-]*сцен\p{L}*|как[ ._-]*снимали|о[ ._-]*фильме|неудачн\p{L}*[ ._-]*дубл\p{L}*)""" + NA,
    IC
)

private fun isCollectionBonusFile(file: MFile): Boolean {
    val path = file.path.replace('\\', '/').lowercase(Locale.ROOT).replace('ё', 'е')
    val base = path.substringAfterLast('/').substringBeforeLast('.')
    val nameBase = file.name.lowercase(Locale.ROOT).replace('ё', 'е').substringBeforeLast('.')
    return EXTRAS.containsMatchIn(path) || SAMPLE.containsMatchIn(path) || COLLECTION_BONUS_PATH.containsMatchIn(path) ||
        COLLECTION_BONUS_NAME.containsMatchIn(base) || COLLECTION_BONUS_NAME.containsMatchIn(nameBase)
}

/** Main films of a collection for a fallback cover: picker order, excluding bonuses and duplicates, up to [limit]. */
fun collectionFallbackCandidates(item: LibraryItem, limit: Int = 3): List<MFile> {
    if (limit <= 0 || !isCollection(item.playable, item.m)) return emptyList()
    val out = ArrayList<MFile>(limit)
    val seenPaths = HashSet<String>()
    val seenTitles = HashSet<String>()
    for (ep in collectionFilms(item)) {
        val f = ep.file
        if (f.isFolder) continue
        val normalizedPath = f.path.replace('\\', '/').lowercase(Locale.ROOT)
        if (normalizedPath.isEmpty() && f.name.isBlank()) continue
        if (isCollectionBonusFile(f)) continue
        if (normalizedPath.isNotEmpty() && normalizedPath in seenPaths) continue

        val base = f.name.ifBlank { basename(f.path) }
        val raw = if (base.any { it.isLetter() } || f.path.isBlank()) base else f.path
        val titleForKey = f.meta?.takeIf { it.authoritative }?.title ?: cleanCollectionFilmTitle(raw)
        val keyTitle = titleKey(titleForKey)
        val year = f.meta?.year ?: extractYear(raw) ?: extractYear(f.path)
        val dedupKey = if (keyTitle.isEmpty()) "" else "$keyTitle|${year?.toString().orEmpty()}"
        if (dedupKey.isNotEmpty() && dedupKey in seenTitles) continue

        if (normalizedPath.isNotEmpty()) seenPaths.add(normalizedPath)
        if (dedupKey.isNotEmpty()) seenTitles.add(dedupKey)
        out.add(f)
        if (out.size >= limit) break
    }
    return out
}

val TRACK_PREFIX = Regex(
    """^\s*(?:\[[^\]]*\]\s*|\([^\)]*\)\s*|(?:фильм|серия|часть|part|movie|vol|cd|диск)?\s*\d{1,3}[\s._-]*)+""",
    RegexOption.IGNORE_CASE
)

fun cleanCollectionFilmTitle(raw: String): String {
    val withoutExt = raw.replace(EXT, "")
    val stripped = stripLeadingGroups(withoutExt).replace(TRACK_PREFIX, "").trim()
    if (withoutExt.startsWith('[') && stripLeadingGroups(withoutExt).startsWith('[')) return cleanTitle(withoutExt)
    val cleaned = cleanTitle(stripped.ifBlank { withoutExt })
    return cleaned.ifBlank { cleanTitle(raw) }
}

private val FILM_COUNT_NOISE = Regex(NB + """\d+\s*(?:фильм\p{L}*|сери\p{L}*|част\p{L}*)""" + NA, IC)

/** The collection's own titles («Гарри Поттер», «Harry Potter») without «Трилогия», «8 фильмов» and the part after «:». */
private fun collectionBases(baseTitle: String): List<String> =
    baseTitle.replace(COLLECTION_WORDS, " ").split('/').map {
        cleanTitle(it).substringBefore(':').replace(FILM_COUNT_NOISE, "").replace(SPACES, " ").trim()
    }.filter { it.isNotBlank() }

private fun collectionBase(baseTitle: String): String = collectionBases(baseTitle).firstOrNull().orEmpty()

fun collectionFileTitle(m: Magnet, file: MFile, baseTitle: String = cleanTitle(m.name)): String {
    file.meta?.takeIf { it.authoritative }?.title?.let { return it }
    val raw = file.name.ifBlank { file.path.substringAfterLast('/') }
    val cleaned = cleanCollectionFilmTitle(raw)
    val coreBase = collectionBase(baseTitle)
    return when {
        cleaned.isNotBlank() && coreBase.isNotBlank() && !cleaned.contains(coreBase, ignoreCase = true) ->
            "$coreBase: $cleaned"
        cleaned.isNotBlank() -> cleaned
        else -> cleanTitle(raw)
    }
}

/**
 * Poster lookups for one film of a collection, best first and at most [MAX_FILM_QUERIES]: every miss is a few more
 * TMDB requests on the server, so no long list of combinations. The film with its year, the film, the franchise and film,
 * the franchise (each of its titles), the torrent.
 */
fun collectionFilePosterQueries(m: Magnet, file: MFile, baseTitle: String = cleanTitle(m.name)): List<String> {
    file.meta?.takeIf { it.authoritative }?.let { meta ->
        if (meta.posterQueries.isNotEmpty()) return meta.posterQueries
        meta.title?.let { title -> return listOfNotNull(meta.year?.let { "$title ($it)" }, title) }
    }
    val raw = file.name.ifBlank { file.path.substringAfterLast('/') }
    val withoutExt = raw.replace(EXT, "")
    val year = extractYear(withoutExt) ?: extractYear(file.path.substringBeforeLast('/', ""))
    val film = cleanCollectionFilmTitle(withoutExt).split('/').map { it.trim() }.firstOrNull { it.isNotBlank() }.orEmpty()
    val base = collectionBase(baseTitle)
    val withYear = { q: String -> if (year != null) "$q ($year)" else q }
    val out = LinkedHashSet<String>()
    if (film.isNotBlank()) { out += withYear(film); out += film }
    if (base.length >= 2 && film.isNotBlank() && !film.contains(base, ignoreCase = true)) { out += withYear("$base: $film"); out += "$base: $film" }
    collectionBases(baseTitle).filter { it.length >= 2 }.forEach { out += it }
    out += cleanTitle(m.name)
    return out.take(MAX_FILM_QUERIES)
}

private const val MAX_FILM_QUERIES = 6

fun continueItemPosterQueries(item: LibraryItem, file: MFile): List<String> {
    if (isCollection(item.playable, item.m)) {
        return collectionFilePosterQueries(item.m, file, item.baseTitle)
    }
    return item.posterQueries
}

fun continueItemTitle(item: LibraryItem, file: MFile): String {
    if (isCollection(item.playable, item.m)) {
        return collectionFileTitle(item.m, file, item.baseTitle)
    }
    return item.baseTitle
}

/**
 * The kind and season the owner accepted from the AI (server services/aititle.js) over what the files say:
 * "series" — the videos in name order are the episodes of one season, "collection" — separate films, "movie" — the main
 * file. The season is applied only when the release has one season (a show with season folders keeps its own numbers).
 */
fun applyAiTitle(p: Playable, m: Magnet): Playable {
    val ai = m.aiTitle?.takeIf { it.accepted }
    val kind = m.meta?.takeIf { it.authoritative }?.kind ?: ai?.kind
    if (kind == null && ai?.season == null) return p
    val vids = m.files.filter { !it.isFolder && VIDEO_EXT.containsMatchIn(it.path) && !SAMPLE.containsMatchIn(it.path) }
    val main = vids.filter { !EXTRAS.containsMatchIn(it.path) }.ifEmpty { vids }
    val sorted = { main.sortedWith(compareBy(natural) { basename(it.path) }) }
    var out = p
    when (kind) {
        "movie" -> if (p is Playable.Series) mainVideo(m)?.let { out = Playable.Movie(it) }
        "series" -> if ((p is Playable.Movie || isCollection(p)) && main.size >= 2) {
            val s = ai?.season?.takeIf { it > 0 } ?: 1
            out = Playable.Series(listOf(Season(s, sorted().mapIndexed { i, f -> Episode(s, i + 1, f) })))
        }
        "collection" -> if ((p is Playable.Movie || (p is Playable.Series && !isCollection(p))) && main.size >= 2) {
            out = Playable.Series(listOf(Season(1, sorted().mapIndexed { i, f ->
                Episode(1, i + 1, f, f.meta?.takeIf { it.authoritative }?.title ?: cleanTitle(basename(f.path)).ifBlank { "Фильм ${i + 1}" })
            })))
        }
    }
    val s = ai?.season
    val one = (out as? Playable.Series)?.seasons?.singleOrNull()
    if (s != null && s > 0 && one != null && !isCollection(out) && one.season != s) {
        out = Playable.Series(listOf(Season(s, one.items.map { it.copy(season = s) })))
    }
    return out
}

private fun playableByFiles(m: Magnet): Playable {
    val vids = m.files.filter { !it.isFolder && VIDEO_EXT.containsMatchIn(it.path) && !SAMPLE.containsMatchIn(it.path) }
    // Directory structure first: many releases name episodes without SxxEyy.
    val bySeason = LinkedHashMap<Int, MutableList<MFile>>()
    for (f in vids) { val s = seasonOf(f.path) ?: continue; bySeason.getOrPut(s) { ArrayList() }.add(f) }
    if (bySeason.size >= 2 || (bySeason.size == 1 && vids.size > 1)) {
        val seasons = bySeason.entries.sortedBy { it.key }.map { (s, files) ->
            Season(s, files.sortedWith(compareBy(natural) { basename(it.path) })
                .mapIndexed { i, f -> Episode(s, i + 1, f) })
        }
        return Playable.Series(seasons)
    }
    // Files without their own season mark get the one the release's name gives
    val named = nameSeason(m.name) ?: 1
    val eps = vids.mapNotNull { f -> parseEpisode(f.path, named)?.let { (s, e) -> Episode(s, e, f) } }
    if (eps.size >= 2) {
        val seasons = eps.groupBy { it.season }.entries.sortedBy { it.key }.map { (s, items) ->
            Season(s, items.sortedWith(compareBy<Episode> { it.episode }.thenBy { it.file.path }))
        }
        return Playable.Series(seasons)
    }
    // Episodes named only by a number ("Show - 01 [1080p].mkv"): a series, not a collection of films.
    numberedEpisodesOf(m, vids, named)?.let { return it }
    // Collection (trilogy, several films / parts in one torrent, no episode numbers): every full-size film is listed.
    collectionOf(vids)?.let { return it }
    return mainVideo(m)?.let { Playable.Movie(it) } ?: Playable.None
}

private val NUM_NOISE = Regex("""(?:2160|1080|720|480|576)[pi]|[xh][ .]?26[45]|\d+(?:[.,]\d+)?\s?(?:fps|kbps|mbps|bit|gb|mb)|(?<!\d)(?:19|20)\d{2}(?!\d)|(?<!\d)[1-9]\.[01](?!\d)""", IC)
private val NUM = Regex("""(?<!\d)\d{1,3}(?!\d)""")
private val SERIES_HINT = Regex("""(?<![\p{L}\p{N}])(?:сезон\p{L}*|season\p{L}*|серии|серия|series|episodes?|эпизод\p{L}*|s\d{1,2}|ova|ona)(?![\p{L}\p{N}])""", IC)

/**
 * Files that differ only by one number ("Show - 01", "Show - 02" …) are episodes when the torrent says so (season / series
 * in its name) or looks like a season: five or more files of similar size numbered one after another.
 * Without that a trilogy ("Film 1", "Film 2") stays a collection.
 */
private fun numberedEpisodesOf(m: Magnet, vids: List<MFile>, season: Int): Playable.Series? {
    if (vids.size < 2 || vids.any { BLURAY_DIR.containsMatchIn(it.path) }) return null
    val main = vids.filter { !EXTRAS.containsMatchIn(it.path) }
    if (main.size < 2) return null
    // «Пила: Трилогия», «Коллекция 1996-2018» with films by year: films, not episodes ([collectionOf] takes them)
    if (namedCollection(m, main)) return null
    val parsed = main.map { f ->
        val base = basename(f.path).replace(EXT, "").replace(DOTS, " ").replace(NUM_NOISE, " ")
        base to NUM.findAll(base).toList()
    }
    val slots = parsed.minOf { it.second.size }
    for (slot in 0 until slots) {
        val nums = parsed.map { it.second[slot].value.toInt() }
        if (nums.toSet().size != nums.size) continue
        val templates = parsed.map { (b, ms) -> b.replaceRange(ms[slot].range, "#") }
        if (templates.toSet().size != 1) continue
        val sorted = nums.sorted()
        val consecutive = sorted.zipWithNext().all { (a, b) -> b - a == 1 }
        val sizes = main.map { it.size }
        val similar = sizes.max() <= sizes.min() * 2
        val looksLikeSeason = main.size >= 5 && consecutive && similar
        if (!SERIES_HINT.containsMatchIn(m.name) && !looksLikeSeason) continue
        val eps = main.mapIndexed { i, f -> Episode(season, nums[i], f) }.sortedBy { it.episode }
        return Playable.Series(listOf(Season(season, eps)))
    }
    return null
}

private val EXTRAS = Regex("""(?:^|/)(?:extras?|bonus|featurettes?|behind[ ._-]?the[ ._-]?scenes|trailers?|доп[^/]*|бонус[^/]*|допы)(?:/|$)""", RegexOption.IGNORE_CASE)
private val BLURAY_DIR = Regex("""(?:^|/)(?:BDMV|STREAM|VIDEO_TS)(?:/|$)""", RegexOption.IGNORE_CASE)

/** Several feature-length files (each at least 1/4 of the largest and 300 MB) outside Blu-ray/DVD folders. */
private fun collectionOf(vids: List<MFile>): Playable.Series? {
    if (vids.size < 2 || vids.any { BLURAY_DIR.containsMatchIn(it.path) }) return null
    val main = vids.filter { !EXTRAS.containsMatchIn(it.path) }
    val largest = main.maxOfOrNull { it.size } ?: return null
    val films = main.filter { it.size >= 300L * 1024 * 1024 && it.size >= largest / 4 }
    if (films.size < 2) return null
    val sorted = films.sortedWith(compareBy(natural) { basename(it.path) })
    val items = sorted.mapIndexed { i, f -> Episode(1, i + 1, f, f.meta?.takeIf { it.authoritative }?.title ?: cleanTitle(basename(f.path)).ifBlank { "Фильм ${i + 1}" }) }
    return Playable.Series(listOf(Season(1, items)))
}

private val EXT = Regex("""\.(?!\d{4}$)[a-z0-9]{2,5}$""", RegexOption.IGNORE_CASE)
private val TAGS = Regex(
    """\b(2160p|1080p|720p|480p|4k|8k|web[- ]?dl|web[- ]?rip|bluray|blu[- ]?ray|bdrip|bdremux|remux|hdr10?\+?|dv|dovi|hevc|h\.?265|x265|h\.?264|x264|aac|dts|ddp?5?\.?1|proper|repack|extended|limited|internal|amzn|nf|dsnp|hmax|yts|rarbg)\b.*$""",
    RegexOption.IGNORE_CASE
)
// Release grammar shared with website/src/services/title-parser.js.
private val TITLE_TECH = Regex("""(?<![\p{L}\p{N}])(?:\d{3,5}\s*[x×]\s*\d{3,5}|\d{3,4}[piр]|[248][kк]|(?:\d{1,3}[.,]\d{1,3}|\d+)\s*(?:[km]bps|fps)|web[ ._-]?(?:dl(?:rip)?|rip)|blu[ ._-]?ray|uhd|dvd(?:[ ._-]?(?:rip|[59]))?|hd(?:tv(?:rip)?|rip)|(?:dcp|cam)[ ._-]?rip|sdr|bd[ ._-]?(?:rip|remux)|remux|[hx][ ._-]?26[45]|hevc|avc|av1|xvid|hdr(?:10\+?)?|dovi|dv|dolby[ ._-]+vision|dts(?:[ ._-]?hd)?|truehd|atmos|ddp?(?:[ ._-]?[257](?:\.1|[ ._-]1)?)?|aac|ac3|flac|\d+[ ._-]?bit|dub|mvo|dvo|lvo|avo|lostfilm|hdrezka|subs?|repack|amzn|nf|dsnp|hmax|yts|rarbg)(?![\p{L}\p{N}])""", IC)
private val RELEASE_LABEL_SEPARATOR = """[\s._,;+|()\[\]{}–—-]+"""
private val RELEASE_DATE = """(?<![\p{L}\p{N}])((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2})|\s*г\.?)?(?:\s*[\])])?"""
private val OPEN_MATTE_TAIL = Regex("""[\s._(\[–—-]+(?:custom[ ._-]+)?open[ ._-]+matte(?:[ ._-]+hybrid)?[\s._()\[\]–—-]*$""", IC)
private val LEADING_BIT_TITLE = Regex("""^\d+[ ._-]?bit(?![\p{L}\p{N}])""", IC)
private val SLASH_YEAR_SEG = Regex("""^[\[(]?\s*((?:19|20)\d{2})(?:\s*[–—-]\s*((?:19|20)\d{2}))?\s*[\])]?$""", IC)
private val TITLE_EPISODE_PAIR = Regex("""(?<![\p{L}\p{N}])[sс](\d{1,2})[ ._-]*e(\d{1,3})(?!\d)|(?<![\p{L}\p{N}])(\d{1,2})x(\d{2,3})(?![\p{L}\p{N}])""", IC)
private val TITLE_SEASON_MARK = Regex("""(?<![\p{L}\p{N}])(?:[sс]|seasons?|сезоны?)[ ._:-]*(\d{1,2})(?![\p{L}\p{N}])(?:[ .]*[-–][ .]*[sс]?\d{1,2})?|(?<!\d)(\d{1,2})(?:\s*[-–]\s*\d{1,2})?[ ._-]*(?:й[ ._-]*)?(?:сезоны?|season)(?!\p{L})""", IC)
private val TITLE_EPISODE_MARK = Regex("""(?<![\p{L}\p{N}])(?:e|episodes?|серия|серии|эпизоды?)[ ._:-]*(\d{1,3})(?![\p{L}\p{N}])""", IC)
private val TITLE_RUTOR_EP_PACK = Regex("""[\[(]\s*(?:(\d{1,2})\s*[xх]\s*)?(\d{1,3})(?:\s*[-–]\s*(\d{1,3}))?(?:\s+сери[яий])?\s+из\s+(?:\d{1,3}|xx|\?+)\s*[\])]""", IC)
private val TITLE_SPECIAL_MARK = Regex("""(?<![\p{L}\p{N}])(?:specials?|спецвыпуск(?:и)?|ova|oad|ona)(?!\p{L})[ ._-]*(\d{1,3})?(?=\s*(?:[\[\])]|$))""", IC)
private val POST_YEAR_TAG = Regex("""^(.+?)([\[(](?:19|20)\d{2}(?:\s*[-–—]\s*(?:19|20)\d{2})?[\])]|(?<=[\s._])(?:19|20)\d{2})([\s._]+|-)([a-zA-Z]+)([\s._\[(-]*)$""", IC)
private val ROMAN_NUMERAL = Regex("""^(?=[IVXLCDM])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$""")
private val RELEASE_LABELS = """ts(?:[ ._-]?rip)?|tc|hd[ ._-]?cam(?:[ ._-]?rip)?|hd[ ._-]?ts|telesync|telecine|multi(?:lang)?|nordic|truefrench|vff|vfq|vfi|vostfr|french|english|russian|german|spanish|italian|rus|eng|fre|fra|ger|deu|spa|ita|v[1-9]\d*|ai[ ._-]+upscal(?:e|ed)|upscal(?:e|ed)[ ._-]+ai|lic|local|d|cc|jaskier|red[ ._-]+head[ ._-]+sound|\d{1,3}(?:st|nd|rd|th)[ ._-]+anniversary|criterion[ ._-]+collection|(?:uk[ ._-]+)?mubi|kino[ ._-]+lorber|arrow[ ._-]+films|shout[ ._-]+factory|(?:custom[ ._-]+)?open[ ._-]+matte|hybrid|imax(?:[ ._-]+edition)?"""
private val TITLE_EDITION = Regex("""(?<![\p{L}\p{N}])(?:(?:the[ ._-]+)?(?:director(?:['’]?s)?[ ._-]+cut|final[ ._-]+cut|assembly[ ._-]+cut|ultimate[ ._-]+cut)|redux|режисс[её]рская[ ._-]+версия|авторская[ ._-]+версия|(?:the[ ._-]+)?(?:extended(?:[ ._-]+(?:cut|edition))?|special[ ._-]+edition|collector(?:['’]?s)?[ ._-]+(?:cut|edition))|расширенная[ ._-]+версия|полная[ ._-]+версия|(?:the[ ._-]+)?theatrical(?:[ ._-]+(?:cut|edition))?|театральная[ ._-]+версия|unrated|uncut(?:[ ._-]+(?:cut|edition|version))?|без[ ._-]+цензуры|remaster(?:ed)?)(?![\p{L}\p{N}])""", IC)
private val BARE_UNCUT_PREFIX = Regex("""[\p{L}\p{N}][\s._(\[-]+\z""")
private val DATED_SCENE = Regex("""((?<![\p{L}\p{N}])(?:19|20)\d{2}[\s._()\[\]{}–—-]+)(?:proper|repack|limited|internal|imax|open[ ._-]+matte|hybrid|3d|(?:half[ ._-]?)?(?:h?sbs|h?ou|tab)|(?:dcp|tv|sat|dvd|hd[ ._-]?dvd|br|web)[ ._-]?rip|dc|itunes|лицензи\p{L}*|дубляж\p{L}*|многоголос\p{L}*|одноголос\p{L}*|авторск\p{L}*|перевод\p{L}*|озвуч\p{L}*|закадр\p{L}*|профессиональн\p{L}*|любительск\p{L}*|субтитр\p{L}*|оригинальн\p{L}*|полный[ ._-]+дубляж|чистый[ ._-]+звук|от[ ._-]+\p{L}+|kinozal(?:\.tv)?|rutor|nnmclub)(?![\p{L}\p{N}]).*$""", IC)
private val TITLE_YEAR = Regex("""[\[(]\s*((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2})|\s*г\.?)?\s*[\])]|(?<![\p{L}\p{N}])((?:19|20)\d{2})(?:\s*[-–—]\s*((?:19|20)\d{2})|\s*г\.?)?(?![\p{L}\p{N}])""", IC)
private val LEADING_GROUPS = Regex("""^(?:\[[^\]]+\][ ._-]*)+""")
private val GROUP_TOKEN = Regex("""\[([^\]]+)\]""")
private val STARTING_YEAR = Regex("""^[\[(]?\s*(?:19|20)\d{2}(?![\p{L}\p{N}])""")
private val TECH_PREFIX_END = Regex("""(?:\s*\|+\s*|(?<![\p{L}\p{N}])\d+\s*[xх]\s*)$""")
private val WORD_CHAR = Regex("""[\p{L}\p{N}]""")
private val RELEASE_SLASH = Regex("""\s+/\s+""")
private val YEAR_END_PUNCT = Regex("""^[\s._,;:\[\](){}–—-]*$""")
private val YEAR_COLON = Regex(""":\s*[\[(]?\s*$""")
private val TITLE_METADATA = Regex("""\s*\[\s*((?:19|20)\d{2})(?=[,;–—-])[^\]]*\]""")
private val TITLE_CREDITS = Regex("""\s*\((?:[^()]|\([^()]*\))*\)\s*$""")
private val DASH_TITLES = Regex("""^([^\d]+?)\s+[–—-]\s+([^\d]+?)$""")
private val CYRILLIC = Regex("""\p{IsCyrillic}""")
private val LATIN = Regex("""\p{IsLatin}""")
private val MIXED_TITLES = Regex("""^([^\p{IsLatin}:]*\p{IsCyrillic}(?:\s+\d+)?)\s+([A-Za-z][^\p{IsCyrillic}]*)$""")
private val DOT_BILINGUAL = Regex("""\p{IsCyrillic}\.(?:\d+\.)?[A-Za-z]""")
private val RELEASE_GROUP_CODE = Regex("""^[A-Z]{2,5}$""")
private val RELEASE_GROUP_LONG_CODE = Regex("""^[A-Z]{2,12}$""")
private val RELEASE_GROUP_CAMEL = Regex("""^(?=.{4,20}$)[A-Z][a-z]+(?:[A-Z][a-z]+)+$""")
private val RELEASE_GROUP_TITLE_WORD = Regex("""^(?:part|vol|volume|book|chapter|episode|season|final|live)$""", IC)
private val YEAR_DASH_BEFORE = Regex("""\s+[–—-]\s*$""")
private val YEAR_DASH_AFTER = Regex("""^\s*[–—-]\s+""")
private val RELEASE_CREDIT = Regex("""^\s*[\[(]\s*(?:от\s|by\s|перевод|озвуч|закадр|дубляж|лицензи|многоголос|одноголос|авторск|профессиональн|любительск|субтитр|itunes|kinozal|rutor|nnmclub)[^\])]*[\])]\s*$""", IC)


private val TECH_ONLY = Regex("""^(?:${TITLE_TECH.pattern}(?:$RELEASE_LABEL_SEPARATOR)?)+$""", IC)
private val POST_TECH_DATE = Regex("""^(?:${TITLE_TECH.pattern}$RELEASE_LABEL_SEPARATOR)+($RELEASE_DATE)(?=$RELEASE_LABEL_SEPARATOR|$)""", IC)
private val RELEASE_YEAR_AT_END = Regex("""$RELEASE_DATE[\s._()\[\]{}–—-]*$""", IC)
private val DATED_PAREN_TITLE = Regex("""^([^()\[\]]+)\(\s*((?:19|20)\d{2})\.\s*([^()\[\]]+)\)""")
private val PAREN_TITLE = Regex("""^([^()]+?)\s*\(\s*([^()]+?)\s*\)\s*$""")
private val EMPTY_GROUP_TAIL = Regex("""(?:\s*(?:\[\s*\]|\(\s*\)|\[|\())+\s*$""")
private val DASH_EPISODE = Regex("""\s(?:~\s*\d{1,3}|[-–]\s*(?:0\d|\d{2,3}|\d(?=v\d|\s*[-–~]\s*\d{1,3})))(?:v\d)?(?=[\s\[\]()_-]|$)""", IC)
private val DATED_RELEASE_LABEL_TAIL = Regex(
    """($RELEASE_DATE)(?:$RELEASE_LABEL_SEPARATOR(?:$RELEASE_LABELS))+(?:$RELEASE_LABEL_SEPARATOR)?$""", IC
)

private data class ReleaseName(val title: String, val year: Int?, val aliases: List<String> = emptyList())

private fun validReleaseYear(start: String, end: String = ""): Int? =
    start.toIntOrNull()?.takeIf { it <= (end.toIntOrNull() ?: it) && (end.toIntOrNull() ?: it) <= LATEST_YEAR }

private fun stripLeadingGroups(name: String): String {
    val groups = LEADING_GROUPS.find(name) ?: return name
    val rest = name.substring(groups.range.last + 1)
    if (rest.isNotEmpty() && !STARTING_YEAR.containsMatchIn(rest) && !TECH_ONLY.matches(rest)) return rest
    val title = GROUP_TOKEN.findAll(groups.value).lastOrNull {
        !SLASH_YEAR_SEG.matches(it.value) && TITLE_TECH.find(it.groupValues[1])?.range?.first != 0
    }
    return title?.let { name.substring(it.range.first) } ?: name
}

private fun stripReleaseLabels(segment: String, afterSlash: Boolean): String {
    val suffix = DATED_RELEASE_LABEL_TAIL.find(segment) ?: return segment
    val (_, date, start, end) = suffix.groupValues
    val prefix = segment.substring(0, suffix.range.first)
    if (validReleaseYear(start, end) == null || YEAR_COLON.containsMatchIn(prefix)
        || (!afterSlash && !WORD_CHAR.containsMatchIn(prefix))) return segment
    return prefix + date
}

private fun stripTitleEditions(title: String): String = TITLE_EDITION.replace(title) { match ->
    // Android ICU requires bounded lookbehind. Check the original prefix for bare "uncut".
    if (match.value.equals("uncut", ignoreCase = true) &&
        !BARE_UNCUT_PREFIX.containsMatchIn(title.subSequence(0, match.range.first))) match.value else " "
}

private fun stripUnknownReleaseGroup(segment: String, hasTech: Boolean): String {
    val match = POST_YEAR_TAG.matchEntire(segment) ?: return segment
    val (prefix, date, separator, label, tail) = match.destructured
    val bracketed = date.startsWith('(') || date.startsWith('[')
    val year = SLASH_YEAR_SEG.matchEntire(date) ?: return segment
    if (validReleaseYear(year.groupValues[1], year.groupValues[2]) == null || !WORD_CHAR.containsMatchIn(prefix)
        || (!bracketed && (YEAR_COLON.containsMatchIn(prefix) || YEAR_BRACKETED.containsMatchIn(prefix)))
        || (separator == "-" && !bracketed && !prefix.endsWith('.') && !prefix.endsWith('_'))
        || (!hasTech && (bracketed || tail.any { !it.isWhitespace() && it != '.' && it != '_' }))
        || ROMAN_NUMERAL.matches(label) || TITLE_SPECIAL_MARK.matches(label)
        || COLLECTION_WORDS.matches(label) || RELEASE_GROUP_TITLE_WORD.matches(label)) return segment
    return if (RELEASE_GROUP_CODE.matches(label) || (hasTech && RELEASE_GROUP_LONG_CODE.matches(label))
        || RELEASE_GROUP_CAMEL.matches(label)) prefix + date else segment
}

private fun releaseAliases(title: String, sceneName: String, datedSceneLabels: Boolean): Pair<String, List<String>> {
    val slash = title.split('/').map(String::trim)
    val ru = slash.firstOrNull { CYRILLIC.containsMatchIn(it) }
    val en = slash.firstOrNull { LATIN.containsMatchIn(it) && !CYRILLIC.containsMatchIn(it) }
    if (slash.size > 1 && ru != null && en != null) return ru to listOf(en, ru)
    DASH_TITLES.matchEntire(title)?.let { match ->
        val sides = match.groupValues.drop(1).map(String::trim)
        val cyr = sides.firstOrNull { CYRILLIC.containsMatchIn(it) && !LATIN.containsMatchIn(it) }
        val lat = sides.firstOrNull { LATIN.containsMatchIn(it) && !CYRILLIC.containsMatchIn(it) }
        if (cyr != null && lat != null && sides.all { !SPACES.containsMatchIn(it) } && lat.length >= 2
            && !ROMAN_NUMERAL.matches(lat)) return cyr to listOf(lat, cyr, title)
    }
    MIXED_TITLES.matchEntire(title)?.let { match ->
        val (localized, original) = match.destructured
        if (original.contains(' ')) return localized to listOf(original, localized, title)
        if (datedSceneLabels && localized.contains(' ') && original.length >= 5 && original.first().isLetter()
            && DOT_BILINGUAL.containsMatchIn(sceneName) && !ROMAN_NUMERAL.matches(original)) {
            return title to listOf(title, original, localized)
        }
    }
    return title to emptyList()
}

private fun alternateScripts(left: String, right: String): Boolean {
    val leftCyr = CYRILLIC.containsMatchIn(left)
    val rightCyr = CYRILLIC.containsMatchIn(right)
    return (leftCyr && !rightCyr && LATIN.containsMatchIn(right))
        || (rightCyr && !leftCyr && LATIN.containsMatchIn(left))
}

private fun parseReleaseName(value: String): ReleaseName {
    val sceneName = java.text.Normalizer.normalize(value.ifBlank { "Untitled" }, java.text.Normalizer.Form.NFKC)
        .replace(VIDEO_EXT, "").trim()
    var name = stripLeadingGroups(sceneName)
    val metadata = TITLE_METADATA.find(name)
    val metadataYear = metadata?.let { validReleaseYear(it.groupValues[1]) }
    if (metadata != null) {
        name = name.substring(0, metadata.range.first).trimEnd()
        val credits = TITLE_CREDITS.find(name)
        if (credits != null && !SLASH_YEAR_SEG.matches(credits.value.trim()) && !TITLE_SEASON_MARK.containsMatchIn(credits.value)
            && !TITLE_EPISODE_PAIR.containsMatchIn(credits.value) && !TITLE_EPISODE_MARK.containsMatchIn(credits.value)
            && !TITLE_SPECIAL_MARK.containsMatchIn(credits.value)) name = name.substring(0, credits.range.first)
    }

    val segments = mutableListOf<String>()
    var datedSceneLabels = false
    for ((index, segment) in name.split(RELEASE_SLASH).withIndex()) {
        val techStart = LEADING_BIT_TITLE.find(segment)?.value?.length ?: 0
        val tech = TITLE_TECH.find(segment, techStart)?.range?.first ?: -1
        if (index > 0 && tech == 0 && '|' in segment) break
        val hasTech = tech > 0 && WORD_CHAR.containsMatchIn(segment.substring(0, tech))
        val tail = if (hasTech) segment.substring(tech) else ""
        var title = if (hasTech) segment.substring(0, tech).replace(TECH_PREFIX_END, "") else segment
        if (hasTech) {
            val date = POST_TECH_DATE.find(tail)?.groupValues?.get(1)
            if (date != null && (TITLE_SEASON_MARK.containsMatchIn(title) || TITLE_EPISODE_PAIR.containsMatchIn(title))
                && !RELEASE_YEAR_AT_END.containsMatchIn(title)) title += " $date"
            title = title.replace(OPEN_MATTE_TAIL, "").ifEmpty { title }
        }
        val trimmed = title.trimEnd()
        val withoutLabels = stripReleaseLabels(trimmed, index > 0)
        datedSceneLabels = datedSceneLabels || (hasTech && withoutLabels != trimmed)
        title = stripUnknownReleaseGroup(withoutLabels, hasTech)
        title = stripReleaseLabels(stripTitleEditions(title).replace(DATED_SCENE, "$1").trim(), index > 0)
        if (title.isNotEmpty()) segments += title
        if ('|' in tail) break
    }

    val slashIndex = segments.indexOfFirst { SLASH_YEAR_SEG.matches(it) }.takeIf { it > 0 }
    val slashYear = slashIndex?.let { SLASH_YEAR_SEG.matchEntire(segments[it]) }?.let {
        validReleaseYear(it.groupValues[1], it.groupValues[2])
    }
    var releaseYear: Int? = null
    var seasonYear: Int? = null
    val titles = mutableListOf<String>()
    for (segment in segments.take(slashIndex ?: segments.size)) {
        var title = segment.replace(TITLE_RUTOR_EP_PACK, " ")
        val dashEpisode = DASH_EPISODE.find(title)?.takeUnless {
            STARTING_YEAR.containsMatchIn(title.substring(it.range.last + 1)) || metadataYear != null
        }
        val marker = listOfNotNull(TITLE_EPISODE_PAIR.find(title), TITLE_SEASON_MARK.find(title),
            TITLE_EPISODE_MARK.find(title) ?: dashEpisode, TITLE_SPECIAL_MARK.find(title)).minByOrNull { it.range.first }
        if (marker != null) {
            val tail = title.substring(marker.range.last + 1)
            val date = TITLE_YEAR.findAll(tail).firstOrNull {
                it.groupValues[1].isNotEmpty() || YEAR_END_PUNCT.matches(tail.substring(it.range.last + 1))
            }
            seasonYear = date?.let {
                validReleaseYear(it.groupValues[1].ifEmpty { it.groupValues[3] }, it.groupValues[2].ifEmpty { it.groupValues[4] })
            } ?: seasonYear
            title = title.substring(0, marker.range.first)
        }
        DATED_PAREN_TITLE.find(title)?.let { date ->
            val (outer, year, inner) = date.destructured
            if (alternateScripts(outer, inner) && validReleaseYear(year) != null) {
                releaseYear = year.toInt()
                title = "$outer($inner)" + title.substring(date.range.last + 1)
            }
        }
        // Confirm the date by its position, so a four-digit title number can stay before it.
        val years = TITLE_YEAR.findAll(title).filter {
            val before = title.substring(0, it.range.first)
            val after = title.substring(it.range.last + 1)
            WORD_CHAR.containsMatchIn(before) && (it.groupValues[1].isNotEmpty() || it.groupValues[4].isNotEmpty()
                || YEAR_END_PUNCT.matches(after) || (YEAR_DASH_BEFORE.containsMatchIn(before) && YEAR_DASH_AFTER.containsMatchIn(after)))
                && validReleaseYear(it.groupValues[1].ifEmpty { it.groupValues[3] }, it.groupValues[2].ifEmpty { it.groupValues[4] }) != null
        }.toList()
        val date = years.lastOrNull { it.groupValues[1].isNotEmpty() } ?: years.lastOrNull()
        if (date != null) {
            releaseYear = validReleaseYear(date.groupValues[1].ifEmpty { date.groupValues[3] }, date.groupValues[2].ifEmpty { date.groupValues[4] })
            val before = title.substring(0, date.range.first)
            val after = title.substring(date.range.last + 1)
            title = if (YEAR_DASH_BEFORE.containsMatchIn(before) && YEAR_DASH_AFTER.containsMatchIn(after))
                before.replace(YEAR_DASH_BEFORE, " - ") + after.replace(YEAR_DASH_AFTER, "") else "$before $after"
        }
        title = title.replace(TITLE_CREDITS) { if (RELEASE_CREDIT.matches(it.value)) "" else it.value }
            .replace(EMPTY_GROUP_TAIL, "")
        PAREN_TITLE.matchEntire(title.trim())?.let { match ->
            val (outer, inner) = match.destructured
            if (alternateScripts(outer, inner) && !(LATIN.containsMatchIn(outer) && LATIN.containsMatchIn(inner))) {
                title = "$outer / $inner"
            }
        }
        title = title.replace(DOTS, " ").replace(BRACKETS, " ").replace(BARE_EDGE_PUNCT, "").replace(SPACES, " ").trim()
        if (title.isNotEmpty()) titles += title
    }
    val clean = titles.joinToString(" / ").ifBlank { sceneName.replace(DOTS, " ").replace(BRACKETS, " ").trim().ifBlank { "Untitled" } }
    val (title, aliases) = releaseAliases(clean, sceneName, datedSceneLabels)
    return ReleaseName(title, metadataYear ?: slashYear ?: releaseYear ?: seasonYear, aliases)
}

/** Release name -> plain title for the poster search. */
fun cleanTitle(value: String): String = parseReleaseName(value).title

private val SEASON_NOISE = Regex(
    """(?<![\p{L}\p{N}])(?:\d{1,2}(?:\s*[-–]\s*\d{1,2})?\s*(?:сезон\p{L}*|season\p{L}*)|(?:сезон\p{L}*|season\p{L}*|серии|серия|series|episodes?)\s*\d{1,3}(?:\s*[-–]\s*\d{1,3})?|s\d{1,2}(?:\s*[-–]?\s*[se]\d{1,3})?|complete|полный|полностью|(?:сезон\p{L}*|season\p{L}*|серии|episodes))(?![\p{L}\p{N}])""",
    IC
)
private val NON_WORD = Regex("""[^\p{L}\p{N}]+""")

/**
 * Key of «the same title»: the release's plain title without season / episode marks, so "Show S01", "Show Season 2"
 * and "Show [1-3 сезон]" are one show. Different seasons and releases of it share the key.
 */
fun titleKey(baseTitle: String): String {
    val plain = baseTitle.lowercase(Locale.ROOT).replace('ё', 'е')
    val key = plain.replace(SEASON_NOISE, " ").replace(NON_WORD, " ").trim()
    return key.ifBlank { plain.replace(NON_WORD, " ").trim() }
}

fun formatBytes(value: Long): String {
    if (value <= 0) return "—"
    val units = arrayOf("B", "KB", "MB", "GB", "TB")
    var v = value.toDouble(); var i = 0
    while (v >= 1024 && i < units.size - 1) { v /= 1024; i++ }
    return if (i == 0) "$value B" else String.format(Locale.US, "%.1f %s", v, units[i])
}

fun statusRu(m: Magnet): String = when {
    m.ready -> "Готово"
    m.failed -> m.status.ifBlank { "Ошибка" }
    m.status.equals("Downloading", true) -> "Загрузка"
    m.status.isBlank() -> "Обработка"
    else -> m.status
}

/**
 * The title under a tile: the AI's one once the user accepted it, else the Russian title TMDB gave for a poster query
 * ([ruTitleOf] takes the lower-case query; the server's `title_ru`), else the release name. A collection keeps its own:
 * TMDB finds one film of it.
 */
private val CYRILLIC_RE = Regex("""\p{IsCyrillic}""")

fun tileTitle(item: LibraryItem, ruTitleOf: (String) -> String?): String {
    val meta = item.m.meta
    if (meta?.authoritative == true) {
        val ru = meta.titleRu?.trim()
        if (!ru.isNullOrEmpty()) return ru
        if (meta.title != null) return meta.title
    }
    if (item.m.aiTitle?.accepted == true) return item.baseTitle
    if (isCollection(item.playable, item.m)) {
        if (!CYRILLIC_RE.containsMatchIn(item.baseTitle)) {
            val metaRu = meta?.titleRu?.trim()?.takeIf { CYRILLIC_RE.containsMatchIn(it) }
            if (metaRu != null) return metaRu
            val ru = item.posterQueries.firstNotNullOfOrNull { q -> ruTitleOf(q.lowercase())?.takeIf { CYRILLIC_RE.containsMatchIn(it) } }
            if (ru != null) return ru
        }
        return item.baseTitle
    }
    meta?.titleRu?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
    return item.posterQueries.firstNotNullOfOrNull { q -> ruTitleOf(q.lowercase())?.takeIf { it.isNotBlank() } } ?: item.baseTitle
}

fun episodeLabel(base: String, s: Season, e: Episode): String = e.file.meta?.takeIf { it.authoritative }?.title ?: e.title ?:
    base + " · " + (if (s.season == 0) "Спец." else "S" + s.season.toString().padStart(2, '0')) + "E" + e.episode.toString().padStart(2, '0')

/**
 * The season of a show that holds [path]: the «Продолжить просмотр» banner shows that season (its year, description,
 * episodes), not the first one of a merged show. Null for a film or a collection.
 */
fun watchedSeason(item: LibraryItem, path: String): Season? {
    val p = item.playable as? Playable.Series ?: return null
    if (isCollection(p, item.m)) return null
    return p.seasons.firstOrNull { s -> s.items.any { it.file.path == path } }
}

/** Everything a tile needs, computed once per library load off the main thread (not while scrolling). */
data class LibraryItem(
    val m: Magnet,
    val playable: Playable,
    val baseTitle: String,
    val posterQueries: List<String>,
    val searchText: String
) {
    internal val groupKind: String = when {
        playable is Playable.Movie -> "m"
        isCollection(playable, m) -> "c"
        else -> "s"
    }
    internal val groupEdKey: String = run {
        val aiEd = m.meta?.edition ?: m.aiTitle?.takeIf { a -> a.accepted }?.edition
        val ed = aiEd.takeIf { e ->
            e == "theatrical" || e == "extended" || e == "directors_cut" || e == "unrated" || e == "remastered"
        } ?: if (m.meta?.edition != null) "" else parseEdition(m.name)
        if (ed.isNotEmpty()) "|$ed" else ""
    }
    internal val groupFallbackKey: String = if (baseTitle.isBlank()) "" else if (groupKind == "m") {
        "m|" + titleKey(baseTitle) + "|" + ((m.meta?.year ?: m.aiTitle?.takeIf { a -> a.accepted }?.year)?.toString() ?: YEAR_IN_NAME.find(m.name)?.value ?: "")
    } else {
        "$groupKind|" + titleKey(baseTitle)
    }
    internal val versionKey: VersionKey by lazy(LazyThreadSafetyMode.PUBLICATION) { VersionKey(this) }

    /** Same item with the AI's answer changed (accepted / rejected): title and poster queries follow, the rest stays. */
    fun withAiTitle(ai: AiTitle?): LibraryItem {
        val changed = m.aiTitle?.takeIf { it.accepted } != ai?.takeIf { it.accepted }
        val nm = m.copy(aiTitle = ai, meta = m.meta.takeUnless { changed })
        val base = titleOf(nm)
        val playable = buildPlayable(nm)
        return copy(m = nm, playable = playable, baseTitle = base, posterQueries = posterQueriesOf(nm, base, playable), searchText = searchTextOf(nm))
    }
}

/** What the library search looks in: the release name, its files and, once accepted, the AI's title and original title. */
private fun searchTextOf(m: Magnet): String {
    val ai = m.aiTitle?.takeIf { it.accepted }
    val titles = listOfNotNull(m.meta?.title, m.meta?.titleRu, m.meta?.original, ai?.base, ai?.original).distinct()
    return (listOf(m.name) + titles + m.files.map { it.path }).joinToString("\n").lowercase()
}

/** The tile's title: the AI's one once the owner accepted it (services/aititle.js), otherwise the regexes'. */
private fun titleOf(m: Magnet): String = m.meta?.title ?: m.aiTitle?.takeIf { it.accepted }?.base ?: cleanTitle(m.name)

/** Prefer a dated poster query from the accepted AI answer or the movie's release or file name. */
private fun posterQueriesOf(m: Magnet, base: String, playable: Playable): List<String> {
    m.meta?.posterQueries?.takeIf { it.isNotEmpty() }?.let { return it }
    val mainName = mainVideo(m)?.let { it.name.ifBlank { basename(it.path) } }
    val ai = m.aiTitle?.takeIf { it.accepted }
    val year = m.meta?.year?.takeIf { ai?.posterQuery == null } ?: if (ai?.year == null && playable is Playable.Movie && base.isNotBlank()) {
        extractYear(m.name) ?: mainName?.let(::extractYear)
    } else null
    val aiQuery = ai?.posterQuery
    val first = year?.let { "${aiQuery ?: base} ($it)" } ?: aiQuery
    val aliases = if (m.meta?.title == null && ai == null) parseReleaseName(m.name).aliases else emptyList()
    return (listOfNotNull(first, base, aiQuery, mainName?.let(::cleanTitle)) + aliases).distinct()
}

fun prepareItems(list: List<Magnet>): List<LibraryItem> = list.map { m ->
    val base = titleOf(m)
    val playable = buildPlayable(m)
    LibraryItem(
        m = m,
        playable = playable,
        baseTitle = base,
        posterQueries = posterQueriesOf(m, base, playable),
        searchText = searchTextOf(m)
    )
}

private val SEARCH_SEP = Regex("""[._\-–—:;,!?'"«»()\[\]{}|/\\\s]+""")

private fun searchNorm(s: String): String =
    s.lowercase(Locale.ROOT).replace('ё', 'е').replace(SEARCH_SEP, " ").trim()

private fun translitFold(norm: String): String {
    val sb = StringBuilder(norm.length)
    for (c in norm) {
        when (c) {
            'а' -> sb.append('a')
            'б' -> sb.append('b')
            'в' -> sb.append('v')
            'г' -> sb.append('g')
            'д' -> sb.append('d')
            'е', 'ё', 'э' -> sb.append('e')
            'ж' -> sb.append("zh")
            'з' -> sb.append('z')
            'и' -> sb.append('i')
            'й', 'ы' -> sb.append('y')
            'к' -> sb.append('k')
            'л' -> sb.append('l')
            'м' -> sb.append('m')
            'н' -> sb.append('n')
            'о' -> sb.append('o')
            'п' -> sb.append('p')
            'р' -> sb.append('r')
            'с' -> sb.append('s')
            'т' -> sb.append('t')
            'у' -> sb.append('u')
            'ф' -> sb.append('f')
            'х' -> sb.append('h')
            'ц' -> sb.append("ts")
            'ч' -> sb.append("ch")
            'ш' -> sb.append("sh")
            'щ' -> sb.append("sch")
            'ъ', 'ь' -> {}
            'ю' -> sb.append("yu")
            'я' -> sb.append("ya")
            else -> sb.append(c)
        }
    }
    return sb.toString().replace("shch", "sch").replace("kh", "h").replace("yo", "e")
}

/** Library search: normalizes punctuation/«ё» and folds Russian transliteration («завод 2018» finds «Zavod_2018_...»). */
fun matchesLibrarySearch(item: LibraryItem, displayTitle: String, query: String): Boolean {
    val nq = searchNorm(query)
    if (nq.isEmpty()) return true
    val hay = searchNorm(item.searchText + "\n" + displayTitle)
    if (nq in hay) return true
    val tq = translitFold(nq)
    return tq.isNotEmpty() && tq in translitFold(hay)
}

private fun episodesRu(n: Int) = "$n " + pluralRu(n, "серия", "серии", "серий")

/** «Сезоны 1–3 · 24 серии» for a series row of the picker («3 фильма» for a collection). */
fun seriesLine(p: Playable.Series): String {
    val nums = p.seasons.map { it.season }.filter { it > 0 }
    val eps = p.seasons.sumOf { it.items.size }
    if (p.seasons.firstOrNull()?.items?.firstOrNull()?.title != null) return filmCountRu(eps)
    val range = when {
        nums.isEmpty() -> ""
        nums.size == 1 -> "Сезон ${nums.first()} · "
        else -> "Сезоны ${nums.min()}–${nums.max()} · "
    }
    return "$range${episodesRu(eps)}"
}

private val YEAR_IN_NAME = Regex("""(?<!\d)(19\d{2}|20\d{2})(?!\d)""")
private val YEAR_BRACKETED = Regex("""[(\[{](19\d{2}|20\d{2})[)\]}]""")
private val SEASON_RANGE_REGEX = Regex(
    """(?:season|сезон)[s\p{L}]*[\s._-]*(\d{1,2})[\s._-]*[-–][\s._-]*(\d{1,2})|(\d{1,2})[\s._-]*[-–][\s._-]*(\d{1,2})[\s._-]*(?:season|сезон)[s\p{L}]*""",
    IC
)
/** «Part 2», «Часть 3», «Фильм 1», «Chapter II» (not «8 фильмов»). */
private val PART_EXPLICIT = Regex(NB + """(?:часть|ч\.|фильм|film|part|pt\.?|глава|chapter)\s*(\d{1,2}|[ivx]{1,4})""" + NA, IC)
/** «2-я часть», «3 фильм». */
private val PART_ORDINAL = Regex(NB + """(\d{1,2})\s*[-–]?\s*(?:я|ая|ья|ей|й|ый|ой)?\s*(?:часть|фильм)""" + NA, IC)
private val LATEST_YEAR = java.util.Calendar.getInstance().get(java.util.Calendar.YEAR) + 2

data class VersionSection(
    val title: String?,
    val items: List<LibraryItem>
)

/** Reads the date from the same release layout used for the title. */
fun extractYear(name: String): Int? = parseReleaseName(name).year

fun releaseYear(item: LibraryItem): Int? {
    item.m.meta?.year?.let { return it }
    item.m.aiTitle?.takeIf { it.accepted }?.year?.let { return it }
    extractYear(item.m.name)?.let { return it }
    extractYear(item.baseTitle)?.let { return it }
    return item.m.files.firstNotNullOfOrNull { extractYear(it.name.ifBlank { it.path }) }
}

private fun parseRoman(s: String): Int? = when (s.uppercase(Locale.ROOT)) {
    "I" -> 1
    "II" -> 2
    "III" -> 3
    "IV" -> 4
    "V" -> 5
    "VI" -> 6
    "VII" -> 7
    "VIII" -> 8
    "IX" -> 9
    "X" -> 10
    else -> null
}

/**
 * Explicit part or film number: «Part 2», «Часть 3», «2-я часть», or a number / Roman numeral right after the title
 * («Rocky IV», «Тачки 2»). A Roman numeral elsewhere in the name is not a part: «X-Men» is not part 10.
 */
private fun isAsciiDigit(c: Char): Boolean = c in '0'..'9'
private fun isRomanChar(c: Char): Boolean = c == 'i' || c == 'I' || c == 'v' || c == 'V' || c == 'x' || c == 'X'

private fun partAfterBase(text: String, baseTitle: String): Int? {
    val baseLen = baseTitle.length
    val textLen = text.length
    var from = 0
    while (from <= textLen - baseLen) {
        val idx = text.indexOf(baseTitle, startIndex = from, ignoreCase = true)
        if (idx < 0) return null
        from = idx + 1
        if (idx > 0 && text[idx - 1].isLetterOrDigit()) continue
        var i = idx + baseLen
        if (i >= textLen || !text[i].isWhitespace()) continue
        while (i < textLen && text[i].isWhitespace()) i++
        if (i >= textLen) return null
        val c = text[i]
        var end = i
        if (isAsciiDigit(c)) {
            while (end < textLen && end - i < 2 && isAsciiDigit(text[end])) end++
        } else if (isRomanChar(c)) {
            while (end < textLen && end - i < 4 && isRomanChar(text[end])) end++
        } else {
            continue
        }
        if (end < textLen && text[end].isLetterOrDigit()) continue
        val raw = text.substring(i, end)
        (raw.toIntOrNull() ?: parseRoman(raw))?.let { return it }
    }
    return null
}

fun itemPart(item: LibraryItem): Int? {
    val text = item.m.name
    PART_EXPLICIT.find(text)?.groupValues?.get(1)?.let { raw -> (raw.toIntOrNull() ?: parseRoman(raw))?.let { return it } }
    PART_ORDINAL.find(text)?.groupValues?.get(1)?.toIntOrNull()?.let { return it }
    if (item.baseTitle.isNotBlank()) {
        partAfterBase(text, item.baseTitle)?.let { return it }
    }
    return null
}

data class MediaVariant(
    val key: String,
    val adId: Long,
    val label: String,
    val resolution: String,
    val sourceType: String,
    val videoTech: String,
    val audioTech: String,
    val bitrateMbps: Double,
    val sizeBytes: Long,
    val durationSec: Long,
    val offsetMs: Long = 0L,
    val score: Int,
    val hardwareFlags: List<String> = emptyList()
)

private val Q_RES_4K = Regex("""(?:^|[^a-z0-9])(?:2160p|4k|uhd)(?![a-z])|(?:^|\D)3840(?!\d)""", IC)
private val Q_RES_1080 = Regex("""(?:^|\D)1080[pi](?![a-z])|(?:^|\D)1920(?!\d)""", IC)
private val Q_RES_720 = Regex("""(?:^|\D)720p(?![a-z])|(?:^|\D)1280(?!\d)""", IC)
private val Q_RES_480 = Regex("""(?:^|\D)(?:480|576)[pi](?![a-z])|(?:^|[^a-z])dvd""", IC)

private val Q_VID_DV = Regex("""dolby[\s._-]?vision|dovi|(?:^|[^a-z])dv(?![a-z])""", IC)
private val Q_VID_HDR10PLUS = Regex("""hdr10\+|hdr10plus""", IC)
private val Q_VID_HDR = Regex("""hdr10|(?:^|[^a-z])hdr(?![a-z])""", IC)
private val Q_VID_ANY_HDR = Regex("""hdr10\+|hdr10plus|hdr10|(?:^|[^a-z])hdr(?![a-z])""", IC)
private val Q_VID_10BIT = Regex("""10[\s._-]?bit|hi10p""", IC)

private val Q_AUD_ATMOS_DTSX = Regex("""atmos(?![a-z])|dts[:._-]?x(?![a-z0-9])""", IC)
private val Q_AUD_ATMOS = Regex("""atmos(?![a-z])""", IC)
private val Q_AUD_TRUEHD = Regex("""truehd""", IC)
private val Q_AUD_DTSX = Regex("""dts[:._-]?x(?![a-z0-9])""", IC)
private val Q_AUD_DTSHD = Regex("""dts[\s._-]?hd""", IC)
private val Q_AUD_DTS = Regex("""(?:^|[^a-z])dts(?![a-z])""", IC)
private val Q_AUD_DTS_OR_DDP = Regex("""(?:^|[^a-z])dts(?![a-z])|dd\+|(?:^|[^a-z])ddp(?![a-z])|(?:^|[^a-z])e[\s._-]?ac[\s._-]?3(?!\d)""", IC)
private val Q_AUD_DDP = Regex("""dd\+|(?:^|[^a-z])ddp(?![a-z])|(?:^|[^a-z])e[\s._-]?ac[\s._-]?3(?!\d)|dolby\s*digital\s*plus""", IC)
private val Q_AUD_AC3 = Regex("""(?:^|[^a-z])ac[\s._-]?3(?!\d)|(?:^|[^a-z])dd[\s._-]?5\.1|(?:^|[^\d.])5\.1(?!\d)""", IC)
private val Q_AUD_HI_PROF = Regex("""dts-hd|dts:x|atmos|truehd""", IC)

private val Q_SRC_REMUX = Regex("""remux""", IC)
private val Q_SRC_BLURAY = Regex("""bdrip|brrip|blu[\s._-]?ray""", IC)
private val Q_SRC_WEB = Regex("""(?:^|[^a-z])web(?:[\s._-]?(?:dl|rip))?(?![a-z])""", IC)
private val Q_SRC_WEBDL = Regex("""(?:^|[^a-z0-9])web[\s._-]?(?:dl|rip)(?![a-z0-9])""", IC)

private val ED_DIRECTORS_CUT = Regex("""director(?:'?s)?[\s._-]*cut""", IC)
private val ED_EXTENDED = Regex("""extended(?:\s+cut|\s+edition)?""", IC)
private val ED_THEATRICAL = Regex("""theatrical(?:\s+cut|\s+edition)?""", IC)
private val ED_UNRATED = Regex("""unrated""", IC)
private val ED_REMASTERED = Regex("""remaster(?:ed)?""", IC)

/** Smart Quality Score: resolution + video tech + audio tech + source type. */
fun smartQualityScore(name: String): Int {
    val lower = name.lowercase(Locale.ROOT)

    val rScore = when {
        Q_RES_4K.containsMatchIn(lower) -> 400
        Q_RES_1080.containsMatchIn(lower) -> 300
        Q_RES_720.containsMatchIn(lower) -> 200
        else -> 100
    }
    val vScore = when {
        Q_VID_DV.containsMatchIn(lower) -> 40
        Q_VID_HDR10PLUS.containsMatchIn(lower) -> 30
        Q_VID_HDR.containsMatchIn(lower) -> 20
        Q_VID_10BIT.containsMatchIn(lower) -> 10
        else -> 0
    }
    val aScore = when {
        Q_AUD_ATMOS_DTSX.containsMatchIn(lower) -> 40
        Q_AUD_TRUEHD.containsMatchIn(lower) -> 35
        Q_AUD_DTSHD.containsMatchIn(lower) -> 30
        Q_AUD_DTS_OR_DDP.containsMatchIn(lower) -> 20
        Q_AUD_AC3.containsMatchIn(lower) -> 10
        else -> 0
    }
    val sScore = when {
        Q_SRC_REMUX.containsMatchIn(lower) -> 25
        Q_SRC_BLURAY.containsMatchIn(lower) -> 15
        Q_SRC_WEB.containsMatchIn(lower) -> 10
        else -> 0
    }
    return rScore + vScore + aScore + sScore
}

fun buildPartyVariant(
    item: LibraryItem,
    file: MFile,
    serverProfile: ru.suslikovanora.media.core.party.PartyVariant? = null,
    sourceSuffix: String? = null
): ru.suslikovanora.media.core.party.PartyVariant {
    val key = watchKey(item.m.id, file)
    val isCol = isCollection(item.playable, item.m)
    val prof = serverProfile?.takeIf {
        if (isCol) it.key == key
        else it.key.isBlank() || it.key == key || it.key.startsWith("${item.m.id}|")
    }
    val combined = if (isCol) file.name.ifBlank { basename(file.path) }.trim() else "${item.m.name} ${file.name}".trim()
    val lower = combined.lowercase(Locale.ROOT)

    val has4k = Q_RES_4K.containsMatchIn(lower)
    val has1080 = !has4k && Q_RES_1080.containsMatchIn(lower)
    val has720 = !has4k && !has1080 && Q_RES_720.containsMatchIn(lower)

    val quality = when {
        has4k -> "4K"
        has1080 -> "1080p"
        has720 -> "720p"
        Q_RES_480.containsMatchIn(lower) -> "480p"
        prof != null && prof.quality.isNotEmpty() -> prof.quality
        else -> ""
    }

    var audio = when {
        Q_AUD_ATMOS.containsMatchIn(lower) -> "TrueHD Atmos"
        Q_AUD_TRUEHD.containsMatchIn(lower) -> "TrueHD"
        Q_AUD_DTSX.containsMatchIn(lower) -> "DTS:X"
        Q_AUD_DTSHD.containsMatchIn(lower) -> "DTS-HD MA"
        Q_AUD_DTS.containsMatchIn(lower) -> "DTS 5.1"
        Q_AUD_DDP.containsMatchIn(lower) -> "DD+"
        Q_AUD_AC3.containsMatchIn(lower) -> "AC3 5.1"
        else -> "Stereo"
    }
    if (prof != null && prof.audio.isNotEmpty() && prof.audio != "Stereo") {
        if (audio == "Stereo" || Q_AUD_HI_PROF.containsMatchIn(prof.audio)) {
            audio = prof.audio
        }
    }

    val hwFlags = ArrayList<String>()
    if (Q_VID_DV.containsMatchIn(lower)) hwFlags += "dv"
    if (Q_VID_ANY_HDR.containsMatchIn(lower)) hwFlags += "hdr"
    if (Q_AUD_DTS.containsMatchIn(lower)) hwFlags += "dts"
    if (prof != null) {
        for (f in prof.hardwareFlags) {
            if (f !in hwFlags) hwFlags += f
        }
    }

    var score = smartQualityScore(combined)
    if (!has4k && !has1080 && !has720 && quality.isNotEmpty()) {
        score += when (quality) {
            "4K" -> 300
            "1080p" -> 200
            "720p" -> 100
            else -> 0
        }
    }
    if (prof != null && prof.score > score) score = prof.score

    val isSeries = item.playable is Playable.Series && !isCol
    val sizeBytes = when {
        file.size > 0L -> file.size
        isCol -> 0L
        else -> item.m.size
    }
    val estDuration = if (isSeries) 2700.0 else 6600.0
    // Size of the whole torrent only stands for one film: a season or a collection over one episode's length gave
    // hundreds of Mbit/s and a false «lower the quality» (bitrate 0 = unknown)
    val rateBytes = if (file.size > 0L) file.size else if (isSeries || isCol) 0L else item.m.size
    var bitrate = if (rateBytes > 0) Math.round((rateBytes * 8.0) / (estDuration * 1_000_000.0) * 10.0) / 10.0 else 0.0
    var hasExactBitrate = false
    if (prof != null && prof.bitrate > 0) {
        bitrate = prof.bitrate
        hasExactBitrate = true
    }

    val parts = ArrayList<String>()
    if (quality.isNotEmpty()) parts += quality
    if ("dv" in hwFlags) parts += "Dolby Vision"
    else if ("hdr" in hwFlags) parts += "HDR"
    else if (Q_VID_10BIT.containsMatchIn(lower) || (prof != null && prof.label.contains("10-bit"))) parts += "10-bit"
    if (Q_SRC_REMUX.containsMatchIn(lower)) parts += "BDRemux"
    else if (Q_SRC_BLURAY.containsMatchIn(lower)) parts += "BDRip"
    else if (Q_SRC_WEBDL.containsMatchIn(lower)) parts += "WEB-DL"
    if (audio != "Stereo") parts += audio

    var label = parts.joinToString(" · ")
    if (hasExactBitrate) {
        if (label.isNotEmpty()) label += " "
        label += "(%.1f Мбит/с)".format(Locale.ROOT, bitrate)
    } else if (sizeBytes > 0L) {
        if (label.isNotEmpty()) label += " "
        label += "(${formatBytes(sizeBytes)})"
    }
    if (isCol) {
        val colName = item.baseTitle.ifBlank { cleanTitle(item.m.name) }
        val suffix = sourceSuffix?.takeIf { it.isNotBlank() } ?: "из сборника «$colName»"
        label = if (label.isNotEmpty()) "$label · $suffix" else suffix
    }

    return ru.suslikovanora.media.core.party.PartyVariant(
        key = key,
        label = label,
        quality = quality,
        audio = audio,
        bitrate = bitrate,
        offsetMs = prof?.offsetMs ?: 0L,
        score = score,
        hardwareFlags = hwFlags
    )
}

fun qualityScore(name: String): Int {
    val lower = name.lowercase(Locale.ROOT)
    return when {
        lower.contains("2160p") || lower.contains("4k") || lower.contains("3840") -> 4
        lower.contains("1080p") || lower.contains("1080i") || lower.contains("1920") -> 3
        lower.contains("720p") || lower.contains("1280") -> 2
        lower.contains("480p") || lower.contains("576p") || lower.contains("dvd") -> 1
        else -> 0
    }
}

/** Seasons covered by this item: Pair(minSeason, maxSeason) or null if not a series. */
fun itemSeasons(item: LibraryItem): Pair<Int, Int>? {
    item.m.aiTitle?.takeIf { it.accepted }?.season?.let { return it to it }
    val series = item.playable as? Playable.Series
    if (series != null) {
        val first = series.seasons.firstOrNull()?.items?.firstOrNull()
        if (first?.title != null) return null // film collection (trilogy), not a TV series
        val nums = series.seasons.map { it.season }
        if (nums.isNotEmpty()) return nums.min() to nums.max()
    }
    val rangeMatch = SEASON_RANGE_REGEX.find(item.m.name)
    if (rangeMatch != null) {
        val min = rangeMatch.groupValues[1].ifEmpty { rangeMatch.groupValues[3] }.toIntOrNull()
        val max = rangeMatch.groupValues[2].ifEmpty { rangeMatch.groupValues[4] }.toIntOrNull()
        if (min != null && max != null) return min to max
    }
    val singleMatch = ANY_SEASON.find(item.m.name) ?: SXXEYY.find(item.m.name)
    if (singleMatch != null) {
        val s = singleMatch.groupValues[1].toIntOrNull()
        if (s != null) return s to s
    }
    val file = (item.playable as? Playable.Movie)?.file
    if (file != null) {
        seasonOf(file.path)?.let { return it to it }
        parseEpisode(file.path)?.let { return it.first to it.first }
    }
    return null
}

/** What a version is sorted and sectioned by: computed once per item, not on every comparison. */
internal class VersionKey(val item: LibraryItem) {
    val seasons = itemSeasons(item)
    val part = itemPart(item)
    val year = releaseYear(item)
    val quality = smartQualityScore(item.m.name)
}

/**
 * Seasons in order (specials after them, then what has no season), then part, then year (what lacks one goes after),
 * then the best quality and the biggest size. One key compared field by field, so the order is total: a comparator that
 * skips a field when one side lacks it can loop (A < B < C < A) and TimSort then throws on long lists.
 */
private val VERSION_ORDER: Comparator<VersionKey> = compareBy<VersionKey>(
    { k -> k.seasons?.first?.let { if (it == 0) Int.MAX_VALUE - 1 else it } ?: Int.MAX_VALUE },
    { k -> k.seasons?.let { it.second - it.first } ?: 0 },
    { k -> k.part ?: Int.MAX_VALUE },
    { k -> k.year ?: Int.MAX_VALUE },
    { k -> -k.quality },
    { k -> -k.item.m.size },
    { k -> k.item.m.name },
    { k -> k.item.m.id }
)

private fun sortedKeys(versions: List<LibraryItem>): List<VersionKey> = versions.map { it.versionKey }.sortedWith(VERSION_ORDER)

/**
 * Sorts versions: series by season (Season 1 < Season 2; specials at the end), films and trilogies by part and year
 * (Part 1 < Part 2, 2001 < 2002), then the best quality (4K > 1080p > 720p) and the largest size (higher bitrate).
 */
fun sortVersions(versions: List<LibraryItem>): List<LibraryItem> =
    if (versions.size <= 1) versions else sortedKeys(versions).map { it.item }

/**
 * Sorted versions in sections («Сезон 1», «Сезон 2» or «2001 год», «2002 год»). When all of them are the same season
 * or the same film, one section with [VersionSection.title] = null.
 */
fun versionSections(versions: List<LibraryItem>): List<VersionSection> {
    if (versions.isEmpty()) return emptyList()
    val keys = sortedKeys(versions)
    val sorted = keys.map { it.item }
    val titles = if (keys.any { it.seasons != null }) {
        keys.map { k ->
            val s = k.seasons
            when {
                s == null -> "Дополнительно"
                s.first == 0 -> "Спецвыпуски"
                s.first == s.second -> "Сезон ${s.first}"
                else -> "Сезоны ${s.first}–${s.second}"
            }
        }
    } else {
        if (keys.mapNotNull { it.year }.distinct().size <= 1 && keys.mapNotNull { it.part }.distinct().size <= 1) {
            return listOf(VersionSection(null, sorted))
        }
        keys.map { k ->
            when {
                k.year != null && k.part != null -> "${k.year} год · Часть ${k.part}"
                k.year != null -> "${k.year} год"
                k.part != null -> "Часть ${k.part}"
                else -> "Другая версия"
            }
        }
    }
    if (titles.distinct().size <= 1) return listOf(VersionSection(null, sorted))
    val groups = LinkedHashMap<String, MutableList<LibraryItem>>()
    for (i in sorted.indices) groups.getOrPut(titles[i]) { ArrayList() }.add(sorted[i])
    return groups.map { (title, items) -> VersionSection(title, items) }
}

/**
 * First line of a row in the «which version» picker, without quality: «Кинотрилогия • 3 фильма», «Сезоны 1–3 · 24 серии»,
 * «2021 год». Inside a section its title already says the season or the year, so only what it does not say is left.
 */
fun versionLine(v: LibraryItem, inSection: Boolean): String {
    val films = collectionFilms(v)
    if (films.isNotEmpty()) return collectionKind(films.size, v.m.name).label + " • " + filmCountRu(films.size)
    val series = v.playable as? Playable.Series
    if (series != null) {
        if (!inSection) return seriesLine(series)
        val range = itemSeasons(v)
        val eps = episodesRu(series.seasons.sumOf { it.items.size })
        return if (range != null && range.first != range.second) "Сезоны ${range.first}–${range.second} · $eps" else eps
    }
    if (inSection) return ""
    return releaseYear(v)?.let { "$it год" } ?: ""
}

/**
 * Same film or show added more than once (different releases: 720p / 1080p / 4K, other voice-overs, other titles,
 * other seasons of a show): one tile for all of them. Only ready items are merged. Films merge with films, series
 * (and collections) with series: by the same poster (when [posterOf] knows it), otherwise by the title without season
 * marks (a film also by year). The title is [LibraryItem.baseTitle] — the AI's one once the owner accepted it.
 * The first one in the list order stays on screen; [Pair.second] maps its id to every version (itself included), sorted
 * by [sortVersions].
 */
fun parseEdition(name: String): String {
    val s = name.lowercase(Locale.ROOT)
    return when {
        ED_DIRECTORS_CUT.containsMatchIn(s) -> "directors_cut"
        ED_EXTENDED.containsMatchIn(s) -> "extended"
        ED_THEATRICAL.containsMatchIn(s) -> "theatrical"
        ED_UNRATED.containsMatchIn(s) -> "unrated"
        ED_REMASTERED.containsMatchIn(s) -> "remastered"
        else -> ""
    }
}

enum class VersionGrouping { SameEdition, AllMovieEditions }

fun groupVersions(list: List<LibraryItem>, posterOf: (LibraryItem) -> String? = { null }): Pair<List<LibraryItem>, Map<Long, List<LibraryItem>>> =
    groupVersions(list, VersionGrouping.SameEdition, posterOf)

fun groupVersions(
    list: List<LibraryItem>,
    grouping: VersionGrouping,
    posterOf: (LibraryItem) -> String? = { null }
): Pair<List<LibraryItem>, Map<Long, List<LibraryItem>>> {
    val byKey = HashMap<String, MutableList<LibraryItem>>()
    val groups = ArrayList<MutableList<LibraryItem>>()
    val shown = ArrayList<LibraryItem>(list.size)
    for (it in list) {
        val base = it.baseTitle
        if (it.playable is Playable.None || !it.m.ready || base.isBlank()) { shown += it; continue }
        val kind = it.groupKind
        val edKey = if (grouping == VersionGrouping.AllMovieEditions && it.playable is Playable.Movie) "" else it.groupEdKey
        val p = if (kind != "c") posterOf(it) else null
        val k1 = if (p != null) "$kind|poster|$p$edKey" else null
        val k2 = it.groupFallbackKey + edKey
        val group = (if (k1 != null) byKey[k1] else null) ?: byKey[k2]
        if (group == null) {
            val g = mutableListOf(it)
            groups += g
            shown += it
            if (k1 != null) byKey[k1] = g
            byKey[k2] = g
        } else {
            group += it
            if (k1 != null) byKey.putIfAbsent(k1, group)
            byKey.putIfAbsent(k2, group)
        }
    }
    val inferred = HashMap<Long, Playable>()
    for (g in groups) {
        if (g.size <= 1) continue
        val info = g.map { item ->
            val eligible = item.playable is Playable.Series && !isCollection(item.playable, item.m)
            if (!eligible) BareRefInfo(false)
            else {
                val cleaned = cleanTitle(item.m.name)
                val meta = item.m.meta?.takeIf { it.authoritative }
                BareRefInfo(
                    eligible = true,
                    tmdbTvId = tmdbTvIdOf(item.m.tid),
                    peerKey = if (cleaned.isNotBlank()) titleKey(cleaned) else "",
                    metaTitleKey = meta?.title?.takeIf { it.isNotBlank() }?.let(::titleKey) ?: "",
                    metaOrigKey = meta?.original?.takeIf { it.isNotBlank() }?.let(::titleKey) ?: ""
                )
            }
        }
        for (i in g.indices) {
            val cur = info[i]
            if (!cur.eligible) continue
            val ownKeys = buildList {
                if (cur.metaTitleKey.isNotEmpty()) add(cur.metaTitleKey)
                if (cur.metaOrigKey.isNotEmpty()) add(cur.metaOrigKey)
            }
            val refKeys = ArrayList(ownKeys)
            val myTvId = cur.tmdbTvId
            for (j in g.indices) {
                if (i == j) continue
                val peer = info[j]
                if (!peer.eligible) continue
                if (myTvId != null && peer.tmdbTvId != null && myTvId != peer.tmdbTvId) continue
                if (peer.peerKey.isNotEmpty()) refKeys += peer.peerKey
                if (peer.metaTitleKey.isNotEmpty()) refKeys += peer.metaTitleKey
                if (peer.metaOrigKey.isNotEmpty()) refKeys += peer.metaOrigKey
            }
            bareNameSeason(g[i].m, g[i].playable, ownKeys, refKeys)?.let { s ->
                val updated = withSingleSeason(g[i].playable, s)
                g[i] = g[i].copy(playable = updated)
                inferred[g[i].m.id] = updated
            }
        }
    }
    val finalShown = if (inferred.isEmpty()) shown else shown.map { s -> inferred[s.m.id]?.let { s.copy(playable = it) } ?: s }
    val versions = HashMap<Long, List<LibraryItem>>()
    for (g in groups) if (g.size > 1) versions[g.first().m.id] = sortVersions(g)
    return finalShown to versions
}

enum class LibrarySort { Title, Newest, Size, Favorites }

data class LibraryTitleToken(
    val isNumber: Boolean,
    val groupRank: Int, // 0 = space/punct, 1 = number, 2 = cyrillic, 3 = latin, 4 = other
    val subRank: Int,
    val digits: String
)

data class LibraryTitleKey(val tokens: List<LibraryTitleToken>)

private fun isSortSpace(cp: Int): Boolean =
    cp == 0x20 || cp == 0x09 || cp == 0x0A || cp == 0x0D || cp == 0x0B || cp == 0x0C ||
        cp == 0x00A0 || cp == 0x1680 || cp in 0x2000..0x200A || cp == 0x202F || cp == 0x205F || cp == 0x3000

private fun isSortPunct(cp: Int): Boolean =
    cp in 0x21..0x2F || cp in 0x3A..0x40 || cp in 0x5B..0x60 || cp in 0x7B..0x7E ||
        cp == 0x00AB || cp == 0x00BB || cp == 0x00B7 || cp == 0x2013 || cp == 0x2014 ||
        cp == 0x2018 || cp == 0x2019 || cp == 0x201C || cp == 0x201D || cp == 0x201E || cp == 0x2022 || cp == 0x2026

private fun sortCharRank(cp: Int): Pair<Int, Int> = when {
    isSortSpace(cp) -> 0 to 0x20
    isSortPunct(cp) -> 0 to cp
    cp in 0x0400..0x052F -> when {
        cp in 0x0430..0x0435 -> 2 to (cp - 0x0430)
        cp == 0x0451 -> 2 to 6
        cp in 0x0436..0x044F -> 2 to (cp - 0x0436 + 7)
        else -> 2 to (1000 + cp)
    }
    cp in 0x61..0x7A -> 3 to (cp - 0x61)
    cp in 0x00C0..0x024F && cp != 0x00D7 && cp != 0x00F7 -> 3 to (1000 + cp)
    else -> 4 to cp
}

/** Normalized title key (NFC, case-insensitive, digits → Cyrillic → Latin, Е → Ё → Ж, natural numeric order). */
fun buildLibraryTitleKey(title: String): LibraryTitleKey {
    val norm = Normalizer.normalize(
        Normalizer.normalize(title, Normalizer.Form.NFC).lowercase(Locale.ROOT),
        Normalizer.Form.NFC
    )
    val tokens = ArrayList<LibraryTitleToken>(norm.length)
    var i = 0
    while (i < norm.length) {
        val cp = norm.codePointAt(i)
        val step = Character.charCount(cp)
        if (cp in 0x30..0x39) {
            var j = i + step
            while (j < norm.length && norm[j] in '0'..'9') j++
            val digits = norm.substring(i, j).trimStart('0')
            tokens += LibraryTitleToken(isNumber = true, groupRank = 1, subRank = 0, digits = digits)
            i = j
            continue
        }
        val (groupRank, subRank) = sortCharRank(cp)
        tokens += LibraryTitleToken(isNumber = false, groupRank = groupRank, subRank = subRank, digits = "")
        i += step
    }
    return LibraryTitleKey(tokens)
}

fun compareLibraryTitleKeys(a: LibraryTitleKey, b: LibraryTitleKey): Int {
    val n = minOf(a.tokens.size, b.tokens.size)
    for (i in 0 until n) {
        val x = a.tokens[i]
        val y = b.tokens[i]
        if (x.groupRank != y.groupRank) return x.groupRank - y.groupRank
        if (x.isNumber && y.isNumber) {
            if (x.digits.length != y.digits.length) return x.digits.length - y.digits.length
            val c = x.digits.compareTo(y.digits)
            if (c != 0) return c
        } else if (x.subRank != y.subRank) {
            return x.subRank - y.subRank
        }
    }
    return a.tokens.size - b.tokens.size
}

fun compareLibraryTitles(a: String, b: String): Int =
    compareLibraryTitleKeys(buildLibraryTitleKey(a), buildLibraryTitleKey(b))

/** Deterministic input order for [groupVersions], independent of sort mode and server array permutation. */
fun canonicalLibraryOrder(list: List<LibraryItem>): List<LibraryItem> =
    list.sortedWith(
        compareBy<LibraryItem> { it.m.id }
            .thenBy { it.m.name }
            .thenByDescending { it.m.size }
    )

data class LibrarySortKey(
    val stableId: Long,
    val titleKey: LibraryTitleKey,
    val maxAddedAt: Long?,
    val maxVersionId: Long,
    val maxSize: Long,
    val anyFavorite: Boolean
)

fun buildLibrarySortKey(item: LibraryItem, group: List<LibraryItem>, displayTitle: String): LibrarySortKey {
    val members = group.ifEmpty { listOf(item) }
    var maxAddedAt: Long? = null
    var maxVersionId = item.m.id
    var maxSize = item.m.size
    var anyFavorite = false
    for (v in members) {
        val added = v.m.addedAt
        if (added != null && added > 0L) {
            if (maxAddedAt == null || added > maxAddedAt) maxAddedAt = added
        }
        if (v.m.id > maxVersionId) maxVersionId = v.m.id
        if (v.m.size > maxSize) maxSize = v.m.size
        if (v.m.favorite) anyFavorite = true
    }
    return LibrarySortKey(
        stableId = item.m.id,
        titleKey = buildLibraryTitleKey(displayTitle),
        maxAddedAt = maxAddedAt,
        maxVersionId = maxVersionId,
        maxSize = maxSize,
        anyFavorite = anyFavorite
    )
}

data class SortedLibraryResult(
    val shown: List<LibraryItem>,
    val versions: Map<Long, List<LibraryItem>>,
    val hasAddedAt: Boolean
)

/** Pipeline after filtering: canonical order → [groupVersions] → precomputed keys → sorted tiles. */
fun groupAndSortLibrary(
    filtered: List<LibraryItem>,
    sort: LibrarySort,
    titleOf: (LibraryItem) -> String,
    posterOf: (LibraryItem) -> String? = { null },
    grouping: VersionGrouping = VersionGrouping.AllMovieEditions
): SortedLibraryResult {
    val canonical = canonicalLibraryOrder(filtered)
    val (shown, versions) = groupVersions(canonical, grouping, posterOf)
    var hasAddedAt = false
    val entries = shown.map { it ->
        val grp = versions[it.m.id].orEmpty().ifEmpty { listOf(it) }
        val key = buildLibrarySortKey(it, grp, titleOf(it))
        if (key.maxAddedAt != null) hasAddedAt = true
        it to key
    }
    val comparator = Comparator<Pair<LibraryItem, LibrarySortKey>> { ea, eb ->
        val a = ea.second
        val b = eb.second
        when (sort) {
            LibrarySort.Newest -> {
                val aHas = a.maxAddedAt != null
                val bHas = b.maxAddedAt != null
                if (aHas != bHas) return@Comparator if (aHas) -1 else 1
                if (aHas && a.maxAddedAt != b.maxAddedAt) return@Comparator b.maxAddedAt!!.compareTo(a.maxAddedAt!!)
                if (!aHas && a.maxVersionId != b.maxVersionId) return@Comparator b.maxVersionId.compareTo(a.maxVersionId)
                return@Comparator a.stableId.compareTo(b.stableId)
            }
            LibrarySort.Size -> {
                if (a.maxSize != b.maxSize) return@Comparator b.maxSize.compareTo(a.maxSize)
                return@Comparator a.stableId.compareTo(b.stableId)
            }
            LibrarySort.Favorites -> {
                if (a.anyFavorite != b.anyFavorite) return@Comparator if (a.anyFavorite) -1 else 1
            }
            LibrarySort.Title -> {}
        }
        val tc = compareLibraryTitleKeys(a.titleKey, b.titleKey)
        if (tc != 0) tc else a.stableId.compareTo(b.stableId)
    }
    return SortedLibraryResult(entries.sortedWith(comparator).map { it.first }, versions, hasAddedAt)
}

/** Releases that contain a given season, in the order from the version list. */
data class SeasonOptions(val number: Int, val sources: Map<Long, Season>) {
    fun episodeFor(id: Long, number: Int?): Episode? {
        val episodes = sources[id]?.items ?: return null
        return episodes.firstOrNull { it.episode == number } ?: episodes.firstOrNull()
    }
}

fun seriesSeasons(versions: List<LibraryItem>): List<SeasonOptions> {
    val bySeason = LinkedHashMap<Int, MutableMap<Long, Season>>()
    for (item in versions) {
        val series = item.playable as? Playable.Series ?: continue
        if (isCollection(series, item.m)) continue
        for (season in series.seasons) {
            if (season.items.isNotEmpty()) bySeason.getOrPut(season.season) { LinkedHashMap() }[item.m.id] = season
        }
    }
    return bySeason.entries.sortedBy { if (it.key == 0) Int.MAX_VALUE else it.key }.map { SeasonOptions(it.key, it.value) }
}

/**
 * [name] (lower case, no folder) is [base] plus a suffix: "show.s01e01.rus.srt" for "show.s01e01", but not
 * "show.s01e10.srt" — the base must end where a word ends, or episode 1 would take episode 10's files.
 */
private fun sameBase(name: String, base: String): Boolean =
    name.startsWith(base) && (name.length == base.length || !name[base.length].isLetterOrDigit())

private val SUB_EXT = Regex("""\.(srt|ass|ssa|vtt|sub)$""", RegexOption.IGNORE_CASE)

/**
 * Subtitle files that belong to [video]: same base name first ("Show.S01E02.srt", "Show.S01E02.rus.ass"),
 * otherwise files in the same folder or its "Subs" subfolder; for a single-video torrent any subtitle file.
 */
fun subtitlesFor(m: Magnet, video: MFile): List<MFile> {
    val subs = m.files.filter { !it.isFolder && it.link != null && SUB_EXT.containsMatchIn(it.path) }
    if (subs.isEmpty()) return emptyList()
    val norm = { p: String -> p.replace('\\', '/') }
    val vPath = norm(video.path)
    val vDir = vPath.substringBeforeLast('/', "")
    val vBase = vPath.substringAfterLast('/').substringBeforeLast('.').lowercase(Locale.ROOT)
    val byName = subs.filter { sameBase(norm(it.path).substringAfterLast('/').lowercase(Locale.ROOT), vBase) }
    if (byName.isNotEmpty()) return byName.take(8)
    val videos = m.files.count { !it.isFolder && VIDEO_EXT.containsMatchIn(it.path) && !SAMPLE.containsMatchIn(it.path) }
    if (videos <= 1) return subs.take(8)
    val near = subs.filter {
        val d = norm(it.path).substringBeforeLast('/', "")
        d == vDir || (d.startsWith("$vDir/") && d.substringAfterLast('/').lowercase(Locale.ROOT).startsWith("sub"))
    }
    return near.take(8)
}

fun watchKey(magnetId: Long, file: MFile) = "$magnetId|${file.path}"

data class FilmSource(val item: LibraryItem, val file: MFile)

private val TMDB_MOVIE_ID_RE = Regex("""^tmdb:movie:[1-9][0-9]{0,15}$""")

private data class NormalizedMovieId(
    val reliableId: String?,
    val isSeriesId: Boolean,
    val isTmdbMovie: Boolean
)

private fun normalizeMovieId(raw: String?, allowBareCid: Boolean): NormalizedMovieId {
    val s = raw?.trim().orEmpty()
    if (s.isEmpty()) return NormalizedMovieId(null, false, false)
    if (s.startsWith("tmdb:tv:")) return NormalizedMovieId(null, true, false)
    if (s.startsWith("tmdb:movie:")) {
        return if (TMDB_MOVIE_ID_RE.matches(s)) NormalizedMovieId(s, false, true)
        else NormalizedMovieId(null, false, false)
    }
    if (s.startsWith("cid:")) {
        val body = s.substring(4).trim()
        if (body.isEmpty()) return NormalizedMovieId(null, false, false)
        if (body.startsWith("s:")) return NormalizedMovieId(null, true, false)
        if (body.startsWith("raw:") || body.startsWith("magnet:")) return NormalizedMovieId(null, false, false)
        return NormalizedMovieId("cid:$body", false, false)
    }
    if (s.startsWith("raw:") || s.startsWith("magnet:")) return NormalizedMovieId(null, false, false)
    if (!allowBareCid) return NormalizedMovieId(null, false, false)
    if (s.startsWith("s:")) return NormalizedMovieId(null, true, false)
    return NormalizedMovieId("cid:$s", false, false)
}

/** ID to put on a room file. Keep the existing spelling of an accepted legacy canonical ID. */
fun roomMovieId(tid: String?, canonicalId: String? = null): String? {
    val release = normalizeMovieId(tid, allowBareCid = false)
    if (release.isTmdbMovie) return release.reliableId
    val accepted = normalizeMovieId(canonicalId, allowBareCid = true)
    if (accepted.reliableId != null) return canonicalId?.trim()
    return release.reliableId
}

/** Match a room movie whose file is unavailable locally, using only independent movie IDs. */
fun matchesRoomMovieId(tid: String?, canonicalId: String?, roomId: String?): Boolean {
    val remote = normalizeMovieId(roomId, allowBareCid = true)
    val remoteId = remote.reliableId ?: return false
    val release = normalizeMovieId(tid, allowBareCid = false)
    val accepted = normalizeMovieId(canonicalId, allowBareCid = true)
    if (remote.isTmdbMovie && release.isTmdbMovie) return remoteId == release.reliableId
    return remoteId == release.reliableId || remoteId == accepted.reliableId
}

fun normalizeFilmEdition(raw: String?): String {
    val s = raw?.trim()?.lowercase(Locale.ROOT)?.replace('ё', 'е').orEmpty()
    if (s.isEmpty() || s == "default") return ""
    return parseEdition(s).ifEmpty { s }
}

/** Normalized movie edition for a standalone release or a specific collection part. */
fun effectiveFilmEdition(item: LibraryItem, file: MFile): String {
    if (isCollection(item.playable, item.m)) {
        normalizeFilmEdition(file.meta?.edition).takeIf { it.isNotEmpty() }?.let { return it }
        parseEdition(file.name.lowercase(Locale.ROOT).replace('ё', 'е')).takeIf { it.isNotEmpty() }?.let { return it }
        parseEdition(file.path.lowercase(Locale.ROOT).replace('ё', 'е')).takeIf { it.isNotEmpty() }?.let { return it }
        normalizeFilmEdition(item.m.meta?.edition).takeIf { it.isNotEmpty() }?.let { return it }
        return ""
    }
    val metaEd = item.m.meta?.edition
    if (!metaEd.isNullOrBlank()) return normalizeFilmEdition(metaEd)
    val aiEd = item.m.aiTitle?.takeIf { it.accepted }?.edition
    if (!aiEd.isNullOrBlank()) return normalizeFilmEdition(aiEd)
    return parseEdition(item.m.name.lowercase(Locale.ROOT).replace('ё', 'е'))
}

private fun extractPartYear(file: MFile): Int? {
    file.meta?.year?.takeIf { it > 0 }?.let { return it }
    if (file.name.isNotBlank()) extractYear(file.name)?.let { return it }
    val base = basename(file.path)
    if (base.isNotBlank()) extractYear(base)?.let { return it }
    return null
}

private fun extractStandaloneYear(item: LibraryItem, file: MFile): Int? {
    item.m.meta?.year?.takeIf { it > 0 }?.let { return it }
    item.m.aiTitle?.takeIf { it.accepted }?.year?.takeIf { it > 0 }?.let { return it }
    extractYear(item.m.name)?.let { return it }
    if (file.name.isNotBlank()) extractYear(file.name)?.let { return it }
    extractYear(basename(file.path))?.let { return it }
    return extractYear(file.path)
}

private fun addTitleKey(out: MutableSet<String>, raw: String?) {
    val s = raw?.trim().orEmpty()
    if (s.isEmpty()) return
    val k = titleKey(s)
    if (k.isNotEmpty()) out += k
}

private fun collectPartTitleKeys(file: MFile): Set<String> {
    val out = LinkedHashSet<String>()
    addTitleKey(out, file.meta?.title)
    addTitleKey(out, file.meta?.original)
    addTitleKey(out, file.meta?.titleRu)
    val raw = file.name.ifBlank { basename(file.path) }
    if (raw.isNotBlank()) {
        val withoutExt = raw.replace(EXT, "")
        val stripped = stripLeadingGroups(withoutExt).replace(TRACK_PREFIX, "").trim().ifBlank { withoutExt }
        val parsed = parseReleaseName(stripped)
        addTitleKey(out, parsed.title)
        for (alias in parsed.aliases) addTitleKey(out, alias)
        addTitleKey(out, cleanCollectionFilmTitle(raw))
    }
    return out
}

private fun collectStandaloneTitleKeys(item: LibraryItem, file: MFile): Set<String> {
    val out = LinkedHashSet<String>()
    addTitleKey(out, item.m.meta?.title)
    addTitleKey(out, item.m.meta?.original)
    addTitleKey(out, item.m.meta?.titleRu)
    item.m.aiTitle?.takeIf { it.accepted }?.let { ai ->
        addTitleKey(out, ai.base)
        addTitleKey(out, ai.original)
    }
    val hasAuthoritative = item.m.meta?.authoritative == true && !item.m.meta.title.isNullOrBlank()
    if (!hasAuthoritative) {
        addTitleKey(out, item.baseTitle)
        val parsed = parseReleaseName(item.m.name)
        addTitleKey(out, parsed.title)
        for (alias in parsed.aliases) addTitleKey(out, alias)
        val fileRaw = file.name.ifBlank { basename(file.path) }
        if (fileRaw.isNotBlank()) {
            val fParsed = parseReleaseName(fileRaw)
            addTitleKey(out, fParsed.title)
            for (alias in fParsed.aliases) addTitleKey(out, alias)
        }
    }
    return out
}

private fun isReliableFilmFile(item: LibraryItem, file: MFile): Boolean {
    if (!item.m.ready || file.isFolder || file.path.isBlank()) return false
    val owned = item.m.files.any { !it.isFolder && it.path == file.path }
    if (!owned) return false
    if (isCollection(item.playable, item.m)) {
        if (isCollectionBonusFile(file)) return false
        return collectionFilms(item).any { !it.file.isFolder && it.file.path == file.path }
    }
    val movie = item.playable as? Playable.Movie ?: return false
    return movie.file.path == file.path
}

private class FilmSourceProfile(
    val source: FilmSource,
    val watchKey: String,
    val isCollectionPart: Boolean,
    val tmdbMovieIds: Set<String>,
    val reliableIds: Set<String>,
    val edition: String,
    val year: Int?,
    val titleKeys: Set<String>,
    val titleYears: Set<String>
)

private fun analyzeFilmSource(item: LibraryItem, file: MFile): FilmSourceProfile? {
    if (!isReliableFilmFile(item, file)) return null
    val isCol = isCollection(item.playable, item.m)
    val tmdbIds = LinkedHashSet<String>()
    val reliableIds = LinkedHashSet<String>()
    if (isCol) {
        val norm = normalizeMovieId(file.tid, allowBareCid = false)
        if (norm.isSeriesId) return null
        if (norm.reliableId != null) {
            reliableIds += norm.reliableId
            if (norm.isTmdbMovie) tmdbIds += norm.reliableId
        }
    } else {
        val tidNorm = normalizeMovieId(item.m.tid, allowBareCid = false)
        if (tidNorm.isSeriesId) return null
        if (tidNorm.reliableId != null) {
            reliableIds += tidNorm.reliableId
            if (tidNorm.isTmdbMovie) tmdbIds += tidNorm.reliableId
        }
        val aiCid = item.m.aiTitle?.takeIf { it.accepted }?.canonicalId
        val cidNorm = normalizeMovieId(aiCid, allowBareCid = true)
        if (cidNorm.isSeriesId) return null
        if (cidNorm.reliableId != null) {
            reliableIds += cidNorm.reliableId
            if (cidNorm.isTmdbMovie) tmdbIds += cidNorm.reliableId
        }
    }
    val year = if (isCol) extractPartYear(file) else extractStandaloneYear(item, file)
    val titleKeys = if (isCol) collectPartTitleKeys(file) else collectStandaloneTitleKeys(item, file)
    val titleYears = if (year != null && titleKeys.isNotEmpty()) {
        titleKeys.mapTo(LinkedHashSet(titleKeys.size)) { "$it|$year" }
    } else emptySet()
    val edition = effectiveFilmEdition(item, file)
    return FilmSourceProfile(
        source = FilmSource(item, file),
        watchKey = watchKey(item.m.id, file),
        isCollectionPart = isCol,
        tmdbMovieIds = tmdbIds,
        reliableIds = reliableIds,
        edition = edition,
        year = year,
        titleKeys = titleKeys,
        titleYears = titleYears
    )
}

private fun hasTmdbMovieConflict(a: FilmSourceProfile, b: FilmSourceProfile): Boolean =
    a.tmdbMovieIds.isNotEmpty() && b.tmdbMovieIds.isNotEmpty() && a.tmdbMovieIds != b.tmdbMovieIds

private fun matchesFilmSourceProfiles(
    target: FilmSourceProfile,
    candidate: FilmSourceProfile,
    grouping: VersionGrouping,
    ambiguousTitleYears: Set<String>,
    isLegacyStandalonePair: Boolean
): Boolean {
    if (target.watchKey == candidate.watchKey) return true
    if (hasTmdbMovieConflict(target, candidate)) return false
    if (grouping == VersionGrouping.SameEdition && target.edition != candidate.edition) return false
    if (target.reliableIds.any { it in candidate.reliableIds }) return true
    if (target.year != null && candidate.year != null && target.year == candidate.year) {
        if (target.titleYears.any { it !in ambiguousTitleYears && it in candidate.titleYears }) return true
    }
    if (isLegacyStandalonePair && !target.isCollectionPart && !candidate.isCollectionPart) return true
    return false
}

class FilmSourceIndex(
    allItems: List<LibraryItem>,
    posterOf: (LibraryItem) -> String? = { null }
) {
    private val profiles = ArrayList<FilmSourceProfile>()
    private val byWatchKey = HashMap<String, Int>()
    private val byId = HashMap<String, MutableList<Int>>()
    private val byTitleYear = HashMap<String, MutableList<Int>>()
    private val ambiguousTitleYears = HashSet<String>()
    private val legacySameEditionByMagnet = HashMap<Long, List<Long>>()
    private val legacyAllEditionsByMagnet = HashMap<Long, List<Long>>()
    private val standaloneIndexByMagnet = HashMap<Long, Int>()

    init {
        val tmdbByTitleYear = HashMap<String, MutableSet<String>>()
        for (item in allItems) {
            if (!item.m.ready) continue
            if (isCollection(item.playable, item.m)) {
                for (ep in collectionFilms(item)) {
                    addCandidate(item, ep.file, tmdbByTitleYear)
                }
            } else if (item.playable is Playable.Movie) {
                val idx = addCandidate(item, item.playable.file, tmdbByTitleYear)
                if (idx != null) standaloneIndexByMagnet[item.m.id] = idx
            }
        }
        for ((ty, ids) in tmdbByTitleYear) {
            if (ids.size >= 2) ambiguousTitleYears += ty
        }
        if (standaloneIndexByMagnet.isNotEmpty()) {
            val standaloneItems = allItems.filter { it.m.id in standaloneIndexByMagnet }
            fillLegacyGroups(standaloneItems, VersionGrouping.SameEdition, posterOf, legacySameEditionByMagnet)
            fillLegacyGroups(standaloneItems, VersionGrouping.AllMovieEditions, posterOf, legacyAllEditionsByMagnet)
        }
    }

    private fun addCandidate(
        item: LibraryItem,
        file: MFile,
        tmdbByTitleYear: MutableMap<String, MutableSet<String>>
    ): Int? {
        val p = analyzeFilmSource(item, file) ?: return null
        val existing = byWatchKey[p.watchKey]
        if (existing != null) return existing
        val idx = profiles.size
        profiles += p
        byWatchKey[p.watchKey] = idx
        for (id in p.reliableIds) byId.getOrPut(id) { ArrayList() }.add(idx)
        for (ty in p.titleYears) {
            byTitleYear.getOrPut(ty) { ArrayList() }.add(idx)
            if (p.tmdbMovieIds.isNotEmpty()) {
                tmdbByTitleYear.getOrPut(ty) { HashSet() }.addAll(p.tmdbMovieIds)
            }
        }
        return idx
    }

    private fun fillLegacyGroups(
        standaloneItems: List<LibraryItem>,
        grouping: VersionGrouping,
        posterOf: (LibraryItem) -> String?,
        out: MutableMap<Long, List<Long>>
    ) {
        val (_, versionsMap) = groupVersions(standaloneItems, grouping, posterOf)
        for (group in versionsMap.values) {
            val ids = group.map { it.m.id }
            if (ids.size > 1) {
                for (id in ids) out[id] = ids
            }
        }
    }

    private fun legacyGroupOf(magnetId: Long, grouping: VersionGrouping): List<Long> =
        (if (grouping == VersionGrouping.SameEdition) legacySameEditionByMagnet else legacyAllEditionsByMagnet)[magnetId].orEmpty()

    /** Checks whether two concrete `(item, file)` sources refer to the same film under this snapshot's index. */
    fun matches(
        targetItem: LibraryItem,
        targetFile: MFile,
        candidateItem: LibraryItem,
        candidateFile: MFile,
        grouping: VersionGrouping = VersionGrouping.SameEdition
    ): Boolean {
        val target = analyzeFilmSource(targetItem, targetFile) ?: return false
        val candidate = analyzeFilmSource(candidateItem, candidateFile) ?: return false
        val legacyPair = !target.isCollectionPart && !candidate.isCollectionPart &&
            candidateItem.m.id in legacyGroupOf(targetItem.m.id, grouping)
        return matchesFilmSourceProfiles(target, candidate, grouping, ambiguousTitleYears, legacyPair)
    }

    /** Finds all admissible film sources matching `(targetItem, targetFile)` in this index. */
    fun find(
        targetItem: LibraryItem,
        targetFile: MFile,
        grouping: VersionGrouping = VersionGrouping.SameEdition
    ): List<FilmSource> {
        val target = byWatchKey[watchKey(targetItem.m.id, targetFile)]?.let { profiles[it] }
            ?: analyzeFilmSource(targetItem, targetFile)
            ?: return emptyList()
        val seenKeys = LinkedHashSet<String>()
        val result = ArrayList<FilmSource>()
        seenKeys += target.watchKey
        result += target.source

        val candidateIndices = LinkedHashSet<Int>()
        for (id in target.reliableIds) byId[id]?.let { candidateIndices.addAll(it) }
        for (ty in target.titleYears) {
            if (ty !in ambiguousTitleYears) byTitleYear[ty]?.let { candidateIndices.addAll(it) }
        }
        val legacyIds = if (!target.isCollectionPart) legacyGroupOf(targetItem.m.id, grouping).toSet() else emptySet()
        for (id in legacyIds) standaloneIndexByMagnet[id]?.let { candidateIndices += it }

        for (idx in candidateIndices) {
            val cand = profiles[idx]
            if (cand.watchKey in seenKeys) continue
            val isLegacyPair = !target.isCollectionPart && !cand.isCollectionPart && cand.source.item.m.id in legacyIds
            if (matchesFilmSourceProfiles(target, cand, grouping, ambiguousTitleYears, isLegacyPair)) {
                seenKeys += cand.watchKey
                result += cand.source
            }
        }
        return result
    }

    /** Returns the indexed film source for a full `watchKey` (`magnetId|path`), if eligible. */
    fun sourceForKey(key: String): FilmSource? = byWatchKey[key]?.let { profiles[it].source }

    /** Counts how many times index lookup touched candidate keys (exposed for tests). */
    internal fun isTitleYearAmbiguous(title: String, year: Int): Boolean = "${titleKey(title)}|$year" in ambiguousTitleYears
    val candidateCount: Int get() = profiles.size
}

fun findFilmSources(
    allItems: List<LibraryItem>,
    targetItem: LibraryItem,
    targetFile: MFile,
    grouping: VersionGrouping = VersionGrouping.SameEdition,
    posterOf: (LibraryItem) -> String? = { null }
): List<FilmSource> = FilmSourceIndex(allItems, posterOf).find(targetItem, targetFile, grouping)

/** Saved by the player: position, length, when. */
data class WatchInfo(val pos: Long, val len: Long, val at: Long) {
    val fraction: Float get() = if (len > 0) (pos.toFloat() / len).coerceIn(0f, 1f) else 0f
    val watched: Boolean get() = len > 0 && pos >= len - 15_000L
}

private val AUDIO_EXT = Regex("""\.(mka|ac3|eac3|dts|aac|flac|mp3|m4a|opus|thd|wav)$""", RegexOption.IGNORE_CASE)

/**
 * External voice-overs: Russian releases often keep dubs as separate files ("RUS Sound/Show.S01E02.mka").
 * Same base name as the video first; for a single-video torrent any audio file.
 */
fun externalAudioFor(m: Magnet, video: MFile): List<MFile> {
    val audio = m.files.filter { !it.isFolder && it.link != null && AUDIO_EXT.containsMatchIn(it.path) }
    if (audio.isEmpty()) return emptyList()
    val vBase = video.path.replace('\\', '/').substringAfterLast('/').substringBeforeLast('.').lowercase(Locale.ROOT)
    val byName = audio.filter { sameBase(it.path.replace('\\', '/').substringAfterLast('/').lowercase(Locale.ROOT), vBase) }
    if (byName.isNotEmpty()) return byName.take(8)
    val videos = m.files.count { !it.isFolder && VIDEO_EXT.containsMatchIn(it.path) && !SAMPLE.containsMatchIn(it.path) }
    return if (videos <= 1) audio.take(8) else emptyList()
}
