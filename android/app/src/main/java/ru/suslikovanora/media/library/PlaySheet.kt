package ru.suslikovanora.media.library

import ru.suslikovanora.media.ui.focusRing
import ru.suslikovanora.media.core.*

import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.style.TextOverflow
import coil.compose.AsyncImage
import coil.request.ImageRequest
import kotlinx.coroutines.launch
import kotlinx.coroutines.coroutineScope
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import ru.suslikovanora.media.ui.BookmarkIcon
import ru.suslikovanora.media.ui.ChevronDownIcon
import ru.suslikovanora.media.ui.CloseCrossIcon
import ru.suslikovanora.media.ui.HeartIcon
import ru.suslikovanora.media.ui.PlayTriangle
import ru.suslikovanora.media.ui.PeopleIcon
import ru.suslikovanora.media.ui.ReplayIcon
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.graphics.Color
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONArray
import org.json.JSONObject
import ru.suslikovanora.media.net.Api
import ru.suslikovanora.media.net.PlaybackApi
import ru.suslikovanora.media.core.PlaybackLinks
import ru.suslikovanora.media.core.party.PartyFileRef
import ru.suslikovanora.media.core.party.PartyVariant
import ru.suslikovanora.media.party.Party
import kotlinx.coroutines.CancellationException
import ru.suslikovanora.media.ui.Onest
import ru.suslikovanora.media.ui.Sm
import ru.suslikovanora.media.ui.Unbounded
import ru.suslikovanora.media.tr

/** Everything the player needs: stream, title, optional season playlist, sidecar subtitles, progress keys. */
data class PlayRequest(
    val url: String,
    val title: String,
    val playlistRequest: String?,
    val subUrls: List<String>,
    val watchKeys: List<String>,
    val audioUrls: List<String> = emptyList(),
    /** «С начала» chosen in the sheet: ignore the remembered place this time. */
    val fromStart: Boolean = false,
    /** The playlist's other episodes' subtitles and voice-overs (JSON, see [episodeSidesJson]); the player signs them. */
    val episodeSides: String? = null,
    /** Watch key of the chosen episode ([watchKeys] is the whole season); null — the first of [watchKeys]. */
    val watchKey: String? = null,
    /** The playlist is the films of a collection (shared isCollection): the player says «Фильмы», not «Серии». */
    val collection: Boolean = false,
    /** Intro and credits from the server: JSON array along [watchKeys] (player.PlayerExtras.MARKERS). */
    val markers: String? = null,
    /** Where to open (ms) instead of the remembered place (player.PlayerExtras.START_MS); null — as usual. */
    val startMs: Long? = null,
    /** Along [watchKeys]: what a room shows — the library's title and the episode (player.PlayerExtras.ROOM_TITLES). */
    val roomTitles: List<String> = emptyList(),
    /** Варианты качества фильма/серии */
    val variants: List<ru.suslikovanora.media.core.party.PartyVariant> = emptyList(),
    val canonicalId: String? = null,
    val series: Boolean = false
)

/** A collection ID identifies the whole release, so it cannot identify any of its films. */
internal val LibraryItem.effectiveCanonicalId: String?
    get() = m.aiTitle?.takeIf { it.accepted }?.canonicalId
        ?.takeIf { it.isNotBlank() && !isCollection(playable, m) }

internal fun requestFor(
    target: PlayTarget,
    item: LibraryItem?,
    url: String,
    subUrls: List<String>,
    audioUrls: List<String>,
    fromStart: Boolean,
    roomTitleOf: (MFile) -> String,
    variants: List<PartyVariant>
): PlayRequest {
    val series = item?.playable as? Playable.Series
    val collection = item != null && isCollection(item.playable, item.m)
    val canonicalId = item?.effectiveCanonicalId
    val files = target.season.takeIf { it.size > 1 && it.any { f -> f.path == target.file.path } } ?: listOf(target.file)
    val title = if (collection) roomTitleOf(target.file) else target.label
    val playlistRequest = if (files.size > 1) JSONObject()
        .put("magnetId", target.magnetId).put("title", title)
        .put("items", JSONArray(files.map { JSONObject().put("index", it.index).put("link", it.link ?: JSONObject.NULL) }))
        .toString() else null
    return PlayRequest(
        url = url,
        title = title,
        playlistRequest = playlistRequest,
        subUrls = subUrls,
        watchKeys = files.map { watchKey(target.magnetId, it) },
        audioUrls = audioUrls,
        fromStart = fromStart,
        episodeSides = episodeSidesJson(target),
        watchKey = watchKey(target.magnetId, target.file),
        collection = collection,
        markers = item?.let { markersJson(it, series, files, collection) },
        roomTitles = files.map(roomTitleOf),
        variants = variants,
        canonicalId = canonicalId,
        series = isPlaybackSeries(series, collection, canonicalId)
    )
}

internal fun roomRef(target: PlayTarget, item: LibraryItem?, title: String): PartyFileRef {
    val edition = item?.m?.let { magnet ->
        magnet.aiTitle?.takeIf { it.accepted }?.edition?.takeUnless { it.isBlank() || it == "default" }
            ?: parseEdition(magnet.name).takeUnless { it.isBlank() || it == "default" }
    }
    return PartyFileRef(watchKey(target.magnetId, target.file), title, item?.effectiveCanonicalId, edition)
}

private fun isPlaybackSeries(series: Playable.Series?, collection: Boolean, canonicalId: String?): Boolean =
    (series != null && !collection) || canonicalId?.startsWith("s:") == true

/**
 * What the player asks the server for the intro and credits of each episode (core.MarkersDetector.serverPath): the
 * original title (the AI's once accepted, otherwise the release's), the library's title, season and episode; for a film
 * of a collection — its own name and year, without an episode.
 */
private fun markersJson(item: LibraryItem, series: Playable.Series?, files: List<MFile>, collection: Boolean): String {
    val original = item.m.aiTitle?.takeIf { it.accepted }?.original?.takeIf { it.isNotBlank() } ?: cleanTitle(item.m.name)
    val out = org.json.JSONArray()
    if (series == null) {
        val nameWithYear = MarkersDetector.filmTitle(files.firstOrNull()?.name?.ifBlank { item.m.name } ?: item.m.name, item.baseTitle.ifBlank { original })
        out.put(org.json.JSONObject().put("title", nameWithYear ?: original).put("alt", item.baseTitle))
        return out.toString()
    }
    for (f in files) {
        val hit = series.seasons.firstNotNullOfOrNull { s -> s.items.find { it.file.path == f.path }?.let { s to it } }
        if (collection) {
            val t = hit?.let { (_, e) -> MarkersDetector.filmTitle(f.name.ifBlank { f.path.substringAfterLast('/') }, e.title) }
            out.put(t?.let { org.json.JSONObject().put("title", it) } ?: org.json.JSONObject.NULL)
            continue
        }
        out.put(hit?.let { (s, e) -> org.json.JSONObject().put("title", original).put("alt", item.baseTitle).put("season", s.season).put("episode", e.episode) }
            ?: org.json.JSONObject.NULL)
    }
    return out.toString()
}

/**
 * One way to watch: through our server (for series a playlist with the rest of the season). The direct AllDebrid
 * link stays on the server (security audit 25.10). The sheet looks like the PC's: poster and facts on top, where the
 * film was left, «Смотреть», for a series the season and episode pickers, and the two shelf buttons.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PlaySheet(
    initial: PlayTarget,
    store: LibraryStore,
    onDismiss: () -> Unit,
    /** After «Смотреть вместе», start at the room's position once the links are ready. */
    autoStartMs: (() -> Long)? = null,
    onRoomFilmSelected: () -> Unit = onDismiss,
    onPlay: (PlayRequest) -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val roomCard = autoStartMs == null && Party.inRoom
    val hostCard = roomCard && Party.isHost
    val guestCard = roomCard && Party.isGuest
    val queueLock = when {
        Party.activity.poll != null -> tr("party.room_poll_active")
        Party.activity.spin != null -> tr("party.room_spin_active")
        else -> null
    }
    var suggesting by remember { mutableStateOf(false) }

    val initialItem = store.items.firstOrNull { it.m.id == initial.magnetId }
    val releases = remember(initial.magnetId, initialItem, store.items, store.posterVersion, autoStartMs != null) {
        if (autoStartMs != null) listOfNotNull(initialItem)
        else store.versionsOf(initial.magnetId, VersionGrouping.AllMovieEditions)
    }
    val seasons = remember(releases) { seriesSeasons(releases) }
    var selectedTarget by remember(initial) { mutableStateOf(initial) }
    val target = selectedTarget
    var pickingVersion by remember(initial) { mutableStateOf(false) }
    val item = store.items.firstOrNull { it.m.id == target.magnetId }
    val series = item?.playable as? Playable.Series
    val isColl = item != null && isCollection(item.playable, item.m)
    val films = remember(series, isColl) {
        if (isColl && series != null) series.seasons.flatMap { it.items } else emptyList()
    }
    // The films' names for the picker: computed once per sheet, not on every recomposition
    val fallbackFilmNames = remember(films) {
        films.mapIndexed { idx, ep ->
            ep.file.meta?.takeIf { it.authoritative }?.title?.let { return@mapIndexed it }
            val raw = ep.title?.takeIf { it.isNotBlank() } ?: collectionFileTitle(item!!.m, ep.file, item.baseTitle)
            val stripped = cleanCollectionFilmTitle(raw)
            when {
                stripped.isNotBlank() && stripped != "${idx + 1}" && stripped.toIntOrNull() != idx + 1 -> stripped
                raw.isNotBlank() && raw != "${idx + 1}" && raw.toIntOrNull() != idx + 1 -> raw
                else -> tr("library.film_p", "p" to idx + 1)
            }
        }
    }
    val collectionHeroes = remember(films, item?.m?.id) {
        mutableStateMapOf<String, LibraryStore.HeroInfo>().apply {
            films.forEach { ep -> store.cachedCollectionHero(ep.file, item?.m)?.let { put(ep.file.path, it) } }
        }
    }
    LaunchedEffect(films, item?.m?.id) {
        coroutineScope {
            films.forEach { ep ->
                if (collectionHeroes[ep.file.path]?.hasCurrentSchema != true) launch {
                    store.collectionHero(ep.file, item?.m)?.let { collectionHeroes[ep.file.path] = it }
                }
            }
        }
    }
    val filmNames = films.mapIndexed { idx, ep ->
        ep.file.meta?.takeIf { it.authoritative }?.title
            ?: collectionHeroes[ep.file.path]?.collectionTitle ?: fallbackFilmNames[idx]
    }
    val currentSeason = series?.seasons?.firstOrNull { season -> season.items.any { it.file.path == target.file.path } }
    val currentEpisode = currentSeason?.items?.firstOrNull { it.file.path == target.file.path }
    val currentOption = seasons.firstOrNull { it.number == currentSeason?.season && target.magnetId in it.sources }
    val versionChoices = if (currentOption != null) releases.filter { it.m.id in currentOption.sources } else releases
    fun selectRelease(release: LibraryItem) {
        val next = if (currentOption == null) versionTarget(release, store)
            else currentOption.episodeFor(release.m.id, currentEpisode?.episode)?.let { targetFor(release, it.file) }
        if (next != null) {
            if (currentOption == null) store.savePreferredVersion(releases, release)
            else store.saveSeasonVersion(currentOption, release.m.id)
            selectedTarget = next
        }
    }

    var sub by remember(target) { mutableStateOf(tr("play.gotovim")) }
    var mirror by remember(target) { mutableStateOf<String?>(null) }
    var subUrls by remember(target) { mutableStateOf<List<String>>(emptyList()) }
    var audioUrls by remember(target) { mutableStateOf<List<String>>(emptyList()) }
    val canonicalId = item?.effectiveCanonicalId
    val isSeries = isPlaybackSeries(series, isColl, canonicalId)
    var prepared by remember(target) { mutableStateOf(false) }
    val compatibleFilmSources = remember(target, item, isColl, store.items, store.structuralVersion, store.posterVersion) {
        if (item != null && (isColl || item.playable is Playable.Movie)) {
            store.filmSourcesOf(item, target.file, VersionGrouping.SameEdition)
        } else {
            emptyList()
        }
    }
    fun matchingFileInVersion(ver: LibraryItem, targetEp: Pair<Int, Int>?): MFile? {
        if (targetEp != null) {
            val vs = ver.playable as? Playable.Series
            if (vs != null) {
                return vs.seasons.find { it.season == targetEp.first }?.items?.find { it.episode == targetEp.second }?.file
            }
            return ver.m.files.find { !it.isFolder && episodePair(it.path) == targetEp }
        }
        if (isSeries || isColl || ver.playable is Playable.Series) return null
        return (ver.playable as? Playable.Movie)?.file ?: mainVideo(ver.m)
    }
    val alternativeKeys = remember(target, compatibleFilmSources, isSeries, isColl, store.items, store.structuralVersion) {
        val wk = watchKey(target.magnetId, target.file)
        if (isColl || item?.playable is Playable.Movie) {
            compatibleFilmSources.map { watchKey(it.item.m.id, it.file) }.filter { it != wk }
        } else {
            val targetEp = episodePair(target.file.path)
            store.versionsOf(target.magnetId).mapNotNull { ver ->
                if (ver.m.id == target.magnetId) null
                else matchingFileInVersion(ver, targetEp)?.let { watchKey(ver.m.id, it) }
            }.filter { it != wk }
        }
    }
    // Same admissible source set drives both resumeAt and info; direct watchKey always wins.
    val resolvedWatch = remember(target, alternativeKeys, store.watchVersion, canonicalId, isSeries, isColl) {
        val wk = watchKey(target.magnetId, target.file)
        val directInfo = store.watchInfo(wk)
        if (directInfo != null) {
            directInfo to wk
        } else {
            var best: Pair<WatchInfo, String>? = null
            for (altKey in alternativeKeys) {
                val w = store.watchInfo(altKey) ?: continue
                if (best == null || w.at > best.first.at) best = w to altKey
            }
            if (best != null) best
            else {
                val partCid = if (isColl) target.file.tid?.takeIf { it.startsWith("tmdb:movie:") || (it.startsWith("cid:") && !it.startsWith("cid:s:")) } else canonicalId
                val fallbackEntry = CloudSync.watchFor(context, wk, partCid, isSeries)
                val allowedFallback = fallbackEntry?.takeIf { entry ->
                    if (!isColl && item?.playable !is Playable.Movie) true
                    else store.canMatchFilmProgress(wk, entry.key) ?: true
                }
                allowedFallback?.let { WatchInfo(it.pos, it.len, it.at) to it.key }
            }
        }
    }
    // Where the player stopped last time (the same place the player itself resumes from); null = nothing to resume.
    val resumeAt = remember(target, resolvedWatch, alternativeKeys, store.watchVersion) {
        val posPrefs = CloudSync.prefs(context, "positions")
        val wk = watchKey(target.magnetId, target.file)
        val info = resolvedWatch?.first
        val infoKey = resolvedWatch?.second
        if (info != null) {
            if (info.pos < 5_000L || (info.len > 0L && info.pos > info.len - 15_000L)) null
            else posPrefs.getLong("w:$infoKey", 0L).takeIf { it >= 5_000L } ?: info.pos
        } else {
            posPrefs.getLong("w:$wk", 0L).takeIf { it >= 5_000L }
                ?: alternativeKeys.firstNotNullOfOrNull { k -> posPrefs.getLong("w:$k", 0L).takeIf { it >= 5_000L } }
        }
    }
    val info = resolvedWatch?.first
    var fromStart by remember(target) { mutableStateOf(false) }
    var personalResume by remember(target, guestCard) { mutableStateOf(false) }

    val sheetQueries = remember(item, target.file.path, isColl) {
        if (item != null && isColl) continueItemPosterQueries(item, target.file) else item?.posterQueries.orEmpty()
    }
    val sheetMagnet = item?.m?.takeUnless { isColl }
    var ownCollectionPoster by remember(target.magnetId, item?.m?.tid, item?.posterQueries, isColl) {
        mutableStateOf(if (isColl) store.cachedPoster(item.posterQueries, item.m, collectionScope = true) else null)
    }
    var collectionFallback by remember(target.magnetId, item?.m?.tid, item?.posterQueries, isColl) {
        mutableStateOf(if (isColl) store.cachedCollectionFallbackPoster(item) else null)
    }
    var fallbackPoster by remember(target.magnetId, item?.m?.tid, target.file.path, sheetQueries) {
        mutableStateOf(item?.let { store.cachedPoster(sheetQueries, sheetMagnet) })
    }
    var releaseHero by remember(target.magnetId, item?.m?.tid, target.file.path, sheetQueries) {
        mutableStateOf(if (isColl) null else item?.let { store.cachedHero(sheetQueries, magnet = it.m) })
    }
    val hero = if (isColl) collectionHeroes[target.file.path] else releaseHero
    val selectedFilmPoster = if (isColl) hero?.poster ?: fallbackPoster else null
    val poster = if (isColl) {
        resolvePlaySheetPoster(ownCollectionPoster, selectedFilmPoster, collectionFallback)
    } else {
        fallbackPoster
    }
    LaunchedEffect(target.magnetId, item?.m?.tid, item?.posterQueries, isColl) {
        if (!isColl) return@LaunchedEffect
        val cachedOwn = store.cachedPoster(item.posterQueries, item.m, collectionScope = true)
        if (cachedOwn != null) {
            ownCollectionPoster = cachedOwn
            return@LaunchedEffect
        }
        val own = store.poster(item.posterQueries, item.m, collectionScope = true)
        if (own != null) {
            ownCollectionPoster = own
        } else if (collectionFallback == null) {
            store.collectionFallbackPoster(item)?.let { collectionFallback = it }
        }
    }
    LaunchedEffect(target.magnetId, item?.m?.tid, target.file.path, sheetQueries) {
        if (item == null) return@LaunchedEffect
        val needFilmPoster = if (isColl) selectedFilmPoster == null else fallbackPoster == null
        if (needFilmPoster) fallbackPoster = store.poster(sheetQueries, sheetMagnet)
        if (!isColl && releaseHero?.hasCurrentSchema != true) store.hero(sheetQueries, magnet = item.m)?.let { releaseHero = it }
    }

    val needMirror = !hostCard
    LaunchedEffect(target, needMirror) {
        if (!needMirror || prepared) return@LaunchedEffect
        val link = target.file.link
        if (link == null) { sub = tr("play.ssylka_na_fayl_esche"); prepared = true; return@LaunchedEffect }
        try {
            val signed = PlaybackApi.sign(target.file.mirrorSource(), target.audio.map(MFile::mirrorSource), target.subs.map(MFile::mirrorSource))
            subUrls = signed.subtitles.filterNotNull()
            audioUrls = signed.audio.filterNotNull()
            mirror = signed.url
            sub = if (subUrls.isEmpty()) tr("play.gotovo") else tr("play.gotovo_subtitrov", "size" to subUrls.size)
            if (audioUrls.isNotEmpty()) sub = tr("play.sub_ozvuchek_iz_razdachi", "sub" to sub, "size" to audioUrls.size)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            sub = Api.describe(e)
        }
        prepared = true
    }

    // What the room shows (as Discord on the PC): the library's title and the episode; a film of a collection by its name
    fun roomTitleOf(f: MFile): String {
        val base = item?.let(store::titleOf)?.takeIf { it.isNotBlank() } ?: target.label
        if (isColl) {
            val i = films.indexOfFirst { it.file.path == f.path }
            val name = filmNames.getOrNull(i) ?: return base
            return if (name == tr("library.film_p", "p" to i + 1)) "$base · $name" else name
        }
        val (s, e) = series?.seasons?.firstNotNullOfOrNull { s -> s.items.find { it.file.path == f.path }?.let { s to it } } ?: return base
        return "$base · " + if (s.season == 0) tr("library.specvypusk_n", "episode" to e.episode)
            else tr("library.sezon_seriya", "season" to s.season, "episode" to e.episode)
    }
    fun partyVariants(): List<ru.suslikovanora.media.core.party.PartyVariant> {
        val vars = ArrayList<ru.suslikovanora.media.core.party.PartyVariant>()
        if (isColl || item?.playable is Playable.Movie) {
            for (src in compatibleFilmSources) {
                vars += store.variantFor(src.item, src.file)
            }
        } else {
            val versions = store.versionsOf(target.magnetId)
            for (ver in versions) {
                val vFile = if (ver.m.id == target.magnetId) {
                    target.file
                } else {
                    matchingFileInVersion(ver, episodePair(target.file.path))
                }
                if (vFile != null) {
                    vars += store.variantFor(ver, vFile)
                }
            }
        }
        if (vars.isEmpty() && item != null) {
            vars += store.variantFor(item, target.file)
        }
        vars.sortByDescending { it.score }
        return vars
    }

    fun requestFor(url: String): PlayRequest {
        store.saveEpisode(target.magnetId, target.file.path)
        return requestFor(target, item, url, subUrls, audioUrls, fromStart, ::roomTitleOf, partyVariants())
    }

    fun roomRef() = roomRef(target, item, roomTitleOf(target.file))

    fun suggestFilm() {
        if (!Party.inRoom || queueLock != null || suggesting) return
        val ref = roomRef()
        val posterPath = resolveRoomSuggestPoster(isColl, ownCollectionPoster, selectedFilmPoster, poster)
            ?.removePrefix(Api.BASE)
        val year = (hero?.year ?: item?.let { itemYear(it) })?.toIntOrNull()
        suggesting = true
        scope.launch {
            try {
                Party.suggest(ref, posterPath, year)
                Toast.makeText(context, tr("party.card_added"), Toast.LENGTH_SHORT).show()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Toast.makeText(context, Api.describe(e), Toast.LENGTH_LONG).show()
            } finally {
                suggesting = false
            }
        }
    }
    LaunchedEffect(prepared) {
        val at = autoStartMs ?: return@LaunchedEffect
        val url = mirror
        if (prepared && url != null) onPlay(requestFor(url).copy(startMs = at()))
    }

    @Composable
    fun Pickers() {
        if (isColl && films.isNotEmpty()) {
            val filmItems = filmNames.mapIndexed { idx, name -> "${idx + 1}. $name" to fun() {
                item?.let { targetFor(it, films[idx].file) }?.let { selectedTarget = it }
            } }
            val episodeIdx = films.indexOfFirst { it.file.path == target.file.path }.coerceAtLeast(0)
            val currentName = filmNames[episodeIdx]
            Row(Modifier.fillMaxWidth().padding(top = 14.dp)) {
                SheetSelector(tr("library.film"), "${episodeIdx + 1}. $currentName", Modifier.fillMaxWidth(), filmItems)
            }
        } else if (currentSeason != null && currentEpisode != null) {
            val seasonItems = seasons.map { s ->
                (if (s.number == 0) tr("library.spec_materialy") else tr("library.season_sezon", "season" to s.number)) to {
                    val id = store.seasonVersion(s)
                    val release = releases.firstOrNull { it.m.id == id }
                    val episode = s.episodeFor(id, null)
                    if (release != null && episode != null) targetFor(release, episode.file)?.let { selectedTarget = it }
                }
            }
            val episodeItems = currentSeason.items.map { ep ->
                (if (ep.title != null) "${ep.episode}. ${ep.title}" else tr("library.episode_seriya", "episode" to ep.episode)) to fun() {
                    targetFor(item, ep.file)?.let { selectedTarget = it }
                }
            }
            Row(Modifier.fillMaxWidth().padding(top = 14.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                SheetSelector(tr("library.sezon"), if (currentSeason.season == 0) tr("library.spec") else tr("library.season_sezon", "season" to currentSeason.season), Modifier.weight(1f), seasonItems)
                SheetSelector(tr("library.seriya"), tr("library.episode_seriya", "episode" to currentEpisode.episode), Modifier.weight(1f), episodeItems)
            }
        }
        if (roomCard && item != null) {
            val label = store.variantFor(item, target.file).label
            val quality = tr("player.kachestvo")
            if (versionChoices.size > 1) {
                OutlineButton("$quality · $label", Modifier.fillMaxWidth().padding(top = 12.dp)) { pickingVersion = true }
            } else {
                Text("$quality · $label", color = Sm.muted, fontFamily = Onest, fontSize = 13.sp,
                    modifier = Modifier.padding(top = 12.dp))
            }
        } else if (versionChoices.size > 1) {
            OutlineButton(tr("library.vybrat_versiyu"), Modifier.fillMaxWidth().padding(top = 12.dp)) { pickingVersion = true }
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheet,
        containerColor = Sm.sheet,
        contentColor = Sm.text,
        scrimColor = Sm.scrim,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)
    ) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp).padding(bottom = 18.dp).navigationBarsPadding()
        ) {
            if (autoStartMs != null) {
                Text(tr("party.card_opening"), color = Sm.muted, fontFamily = Onest, fontSize = 13.sp)
                Text(item?.let(store::titleOf) ?: target.label, fontFamily = Unbounded, fontWeight = FontWeight.Bold, fontSize = 18.sp, lineHeight = 23.sp,
                    color = Color.White, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 4.dp))
                Text(if (!prepared || mirror != null) tr("play.gotovim") else sub, fontFamily = Onest, fontSize = 13.sp, color = Sm.muted,
                    modifier = Modifier.padding(top = 12.dp, bottom = 12.dp))
                OutlineButton(tr("library.zakryt"), modifier = Modifier.fillMaxWidth(), onClick = onDismiss)
                return@Column
            }
            val backdrop = hero?.backdrop?.takeUnless { isColl }
            var backdropReady by remember(backdrop) { mutableStateOf(false) }
            val heroShape = RoundedCornerShape(16.dp)
            Box(Modifier.fillMaxWidth().clip(heroShape).background(Sm.film).border(1.dp, Sm.glassEdge, heroShape)) {
                if (backdrop != null) {
                    AsyncImage(
                        model = ImageRequest.Builder(context).data(backdrop).crossfade(false).build(),
                        imageLoader = Posters.loader(context), contentDescription = null,
                        contentScale = ContentScale.Crop, alignment = Alignment.CenterEnd,
                        onSuccess = { backdropReady = true }, modifier = Modifier.matchParentSize()
                    )
                }
                if (backdropReady) {
                    Box(Modifier.matchParentSize().background(Brush.horizontalGradient(
                        listOf(Sm.film, Sm.film.copy(alpha = 0.9f), Sm.film.copy(alpha = 0.56f))
                    )))
                }
                Row(
                    Modifier.fillMaxWidth().heightIn(min = if (backdropReady) 150.dp else 118.dp).padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically
                ) {
                    if (!backdropReady) {
                        var shownPoster by remember(target.magnetId) { mutableStateOf<String?>(null) }
                        var failedUrl by remember(target.magnetId, poster) { mutableStateOf(false) }
                        val activeUrl = if (poster != null && !failedUrl) poster else shownPoster
                        if (isColl || activeUrl != null) {
                            Box(Modifier.width(80.dp).height(120.dp).clip(RoundedCornerShape(10.dp)).background(Sm.booth)) {
                                if (shownPoster != null && activeUrl != shownPoster) {
                                    AsyncImage(
                                        model = ImageRequest.Builder(context).data(shownPoster).memoryCacheKey(shownPoster).crossfade(false).build(),
                                        imageLoader = Posters.loader(context), contentDescription = null,
                                        contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize()
                                    )
                                }
                                if (activeUrl != null) {
                                    AsyncImage(
                                        model = ImageRequest.Builder(context).data(activeUrl).memoryCacheKey(activeUrl).build(),
                                        imageLoader = Posters.loader(context), contentDescription = null,
                                        contentScale = ContentScale.Crop,
                                        onSuccess = { shownPoster = activeUrl },
                                        onError = { if (activeUrl == poster) failedUrl = true },
                                        modifier = Modifier.fillMaxSize()
                                    )
                                }
                            }
                        }
                    }
                    Column(Modifier.weight(1f).padding(end = 36.dp)) {
                        if (roomCard) {
                            val ink = if (hostCard) Color(0xFF33200A) else Color.White
                            Row(
                                Modifier.padding(bottom = 7.dp).clip(RoundedCornerShape(12.dp))
                                    .background(if (hostCard) Color(0xFFECC277) else Color(0xFF345CA5))
                                    .padding(horizontal = 8.dp, vertical = 4.dp),
                                horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically
                            ) {
                                if (hostCard) Text("♛", color = ink, fontSize = 12.sp)
                                else PeopleIcon(color = ink, size = 12.dp)
                                Text(tr(if (hostCard) "party.card_host_badge" else "party.card_guest_badge", "code" to Party.roomId.orEmpty()),
                                    color = ink, fontFamily = Onest, fontWeight = FontWeight.Bold, fontSize = 10.sp, lineHeight = 12.sp)
                            }
                        }
                        Text(item?.let(store::titleOf) ?: target.label, fontFamily = Unbounded, fontWeight = FontWeight.Bold, fontSize = 18.sp, lineHeight = 24.sp, color = Sm.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        Row(Modifier.padding(top = 8.dp).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                            @Composable fun chip(t: String) = Text(t, color = Color(0xFFD6DBE4), fontFamily = Onest, fontWeight = FontWeight.Medium, fontSize = 11.5.sp, maxLines = 1, softWrap = false,
                                modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(Color(0x1AFFFFFF)).border(1.dp, Color(0x26FFFFFF), RoundedCornerShape(8.dp)).padding(horizontal = 8.dp, vertical = 3.dp))
                            (hero?.year ?: item?.let { itemYear(it) })?.takeIf { it.isNotBlank() }?.let { chip(it) }
                            item?.let { chip(itemTypeLabel(it)) }
                            if (isColl && films.isNotEmpty()) {
                                chip(filmCountRu(films.size))
                            }
                            (info?.len?.takeIf { it > 0 } ?: hero?.details?.runtime?.times(60_000L))?.let { chip(durationText(it)) }
                            hero?.rating?.let { r -> Text("TMDB ★ " + "%.1f".format(java.util.Locale.US, r), color = Sm.warn, fontFamily = Onest, fontWeight = FontWeight.SemiBold, fontSize = 12.5.sp) }
                        }
                        hero?.details?.let { details ->
                            listOfNotNull(details.country, details.genres.takeIf { it.isNotEmpty() }?.joinToString(", "))
                                .takeIf { it.isNotEmpty() }?.let {
                                    Text(it.joinToString(" · "), fontFamily = Onest, color = Sm.muted, fontSize = 12.sp)
                                }
                        }
                        hero?.overview?.let {
                            Text(it, color = Sm.text, fontFamily = Onest, fontSize = 13.sp, lineHeight = 18.sp, maxLines = 4, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 8.dp))
                        }
                    }
                }
                Box(
                    Modifier.align(Alignment.TopEnd).padding(8.dp).size(36.dp).clip(CircleShape).background(Sm.glassSide)
                        .border(1.dp, Sm.glassEdge, CircleShape).focusRing(CircleShape, color = Color.White).clickable(onClick = onDismiss),
                    contentAlignment = Alignment.Center
                ) { CloseCrossIcon(color = Color(0xFFB0B9C9), size = 11.dp) }
            }

            if (roomCard) {
                Pickers()
                Text(tr(if (hostCard) "party.card_host_choice" else "party.card_guest_choice"),
                    color = Sm.muted, fontFamily = Onest, fontSize = 13.sp,
                    modifier = Modifier.padding(top = 12.dp, bottom = 8.dp))
            } else if (prepared && mirror != null && subUrls.isEmpty() && audioUrls.isEmpty()) Spacer(Modifier.height(12.dp))
            else Text(sub, fontFamily = Onest, fontSize = 13.sp, color = Sm.muted, modifier = Modifier.padding(top = 12.dp, bottom = 8.dp))

            if (guestCard) {
                Row(Modifier.fillMaxWidth().padding(bottom = 12.dp).height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    StartOption(
                        title = if (isSeries && currentEpisode != null) tr("library.episode_seriya", "episode" to currentEpisode.episode) else tr("party.card_propose"),
                        hint = if (isSeries && currentEpisode != null) tr("party.card_propose") else "",
                        on = !personalResume,
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                        progress = null,
                        icon = { Text("+", color = Sm.text, fontSize = 17.sp) }
                    ) { personalResume = false }
                    if (resumeAt != null) StartOption(
                        title = tr("party.card_continue_at", "time" to clock(resumeAt)),
                        hint = tr("party.card_for_self"),
                        on = personalResume,
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                        progress = info?.fraction,
                        icon = { PlayTriangle(size = 14.dp) }
                    ) { personalResume = true }
                }
            } else resumeAt?.let { at ->
                Row(Modifier.fillMaxWidth().padding(bottom = 12.dp).height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    StartOption(
                        title = tr("play.det_s_p", "p" to clock(at)),
                        hint = tr(if (hostCard) "party.card_resume_all" else "play.prodolzhit"),
                        on = !fromStart,
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                        progress = info?.fraction,
                        icon = { PlayTriangle(size = 14.dp) }
                    ) { fromStart = false }
                    StartOption(
                        title = tr("play.det_s_nachala"),
                        hint = tr(if (hostCard) "party.card_restart" else "play.zanovo"),
                        on = fromStart,
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                        progress = null,
                        icon = { ReplayIcon(size = 16.dp) }
                    ) { fromStart = true }
                }
            }
            if (roomCard) {
                val canSuggest = item != null && queueLock == null && !suggesting
                LampButton(
                    if (hostCard) "▶  " + tr("party.card_select") else "+  " + tr("party.card_suggest"),
                    enabled = if (hostCard) item != null else canSuggest,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)
                ) {
                    if (hostCard) {
                        if (!Party.canControl) return@LampButton
                        Party.selectFilm(roomRef().copy(variants = partyVariants()), if (fromStart) 0L else resumeAt ?: 0L)
                        store.saveEpisode(target.magnetId, target.file.path)
                        onRoomFilmSelected()
                    } else if (Party.isGuest) suggestFilm()
                }
                val actionHint = if (hostCard) {
                    val count = Party.members.size
                    if (isSeries && currentEpisode != null) tr("party.card_select_episode_hint", "episode" to currentEpisode.episode, "count" to count)
                    else tr("party.card_select_hint", "count" to count)
                } else queueLock ?: tr("party.card_suggest_hint")
                Text(actionHint, color = Sm.muted, fontFamily = Onest, fontSize = 12.sp,
                    modifier = Modifier.padding(top = 5.dp, bottom = 8.dp))
                if (hostCard) {
                    ShelfButton("+  " + tr("party.card_queue"), false, Modifier.fillMaxWidth(),
                        icon = {}, enabled = canSuggest, onClick = ::suggestFilm)
                    queueLock?.let { Text(it, color = Sm.muted, fontFamily = Onest, fontSize = 12.sp, modifier = Modifier.padding(top = 5.dp)) }
                } else {
                    ShelfButton(tr(if (prepared) "party.card_watch_personally" else "play.gotovim"), false, Modifier.fillMaxWidth(),
                        icon = { PlayTriangle(size = 12.dp) }, enabled = mirror != null) {
                        val url = mirror ?: return@ShelfButton
                        if (!Party.isGuest) return@ShelfButton
                        val start = if (personalResume) resumeAt ?: 0L else 0L
                        val request = requestFor(url).copy(startMs = start, fromStart = start == 0L)
                        Party.leave()
                        Toast.makeText(context, tr("party.card_left"), Toast.LENGTH_SHORT).show()
                        onPlay(request)
                    }
                    if (prepared && mirror == null) {
                        Text(sub, color = Sm.muted, fontFamily = Onest, fontSize = 12.sp, modifier = Modifier.padding(top = 5.dp))
                    }
                }
            } else {
                LampButton(
                    tr("add.smotret"), enabled = mirror != null, modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)
                ) {
                    mirror?.let { onPlay(requestFor(it)) }
                }
            }

            if (!roomCard) Pickers()

            if (item != null) {
                val isMine = item.m.mine
                val isFav = item.m.favorite
                Row(Modifier.fillMaxWidth().padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    ShelfButton(
                        if (isMine) tr("play.det_iz_moey_mediateki") else tr("play.det_v_moyu_mediateku"), isMine, Modifier.weight(1f),
                        icon = { BookmarkIcon(filled = isMine, color = if (isMine) Color(0xFF7FB2FF) else Color(0xFFC4CBD8), size = 16.dp) }
                    ) { scope.launch { store.setMine(item.m, !isMine) } }
                    ShelfButton(
                        if (isFav) tr("play.det_iz_izbrannogo") else tr("play.det_v_izbrannoe"), isFav, Modifier.weight(1f),
                        icon = { HeartIcon(filled = isFav, color = if (isFav) Color(0xFFFF6B8A) else Color(0xFFC4CBD8), size = 16.dp) }
                    ) { scope.launch { store.setFavorite(item.m, !isFav) } }
                }
            }
        }
    }
    if (pickingVersion && versionChoices.size > 1) {
        VersionSheet(item?.let(store::titleOf) ?: target.label, versionChoices, store, onDismiss = { pickingVersion = false }) {
            pickingVersion = false
            selectRelease(it)
        }
    }
}

private fun durationText(ms: Long): String {
    val min = (ms / 60_000L).toInt().coerceAtLeast(1)
    return if (min >= 60) tr("play.det_ch_min", "h" to min / 60, "m" to min % 60) else tr("play.det_min", "m" to min)
}

/** «С 04:14 · продолжить» / «С начала · заново»: two halves of one choice, the chosen one lit; the first shows how far the film went. */
@Composable
private fun StartOption(
    title: String,
    hint: String,
    on: Boolean,
    modifier: Modifier,
    progress: Float?,
    icon: @Composable () -> Unit,
    onClick: () -> Unit
) {
    val edge by animateColorAsState(if (on) Color(0xFF3B82F6) else Sm.glassEdge, tween(220))
    val bg by animateColorAsState(if (on) Color(0xFF12203F) else Sm.glassFill, tween(220))
    Column(
        modifier
            .clip(RoundedCornerShape(16.dp))
            .background(bg)
            .border(if (on) 1.5.dp else 1.dp, edge, RoundedCornerShape(16.dp))
            .focusRing(RoundedCornerShape(16.dp), color = Color.White)
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 13.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(11.dp)
        ) {
            Box(
                Modifier
                    .size(38.dp)
                    .clip(CircleShape)
                    .background(if (on) Sm.glassFillHover else Sm.film),
                contentAlignment = Alignment.Center
            ) {
                icon()
            }
            Column(Modifier.weight(1f)) {
                Text(
                    title,
                    fontFamily = Onest,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 14.5.sp,
                    color = Color.White,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    hint,
                    fontFamily = Onest,
                    fontSize = 12.sp,
                    color = if (on) Color(0xFF93C5FD) else Sm.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        if (progress != null) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(top = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Box(
                    Modifier
                        .weight(1f)
                        .height(4.dp)
                        .clip(RoundedCornerShape(2.dp))
                        .background(Color(0x33FFFFFF))
                ) {
                    Box(
                        Modifier
                            .fillMaxWidth(progress.coerceIn(0f, 1f))
                            .fillMaxHeight()
                            .clip(RoundedCornerShape(2.dp))
                            .background(Sm.accent)
                    )
                }
                Text("${(progress * 100).toInt()}%", fontFamily = Onest, fontSize = 11.5.sp, color = Color(0xFFC3C9D6))
            }
        }
    }
}

@Composable
private fun ShelfButton(text: String, on: Boolean, modifier: Modifier, icon: @Composable () -> Unit, enabled: Boolean = true, onClick: () -> Unit) {
    Row(
        modifier.height(48.dp).clip(RoundedCornerShape(12.dp))
            .background(if (on) Color(0xFF16203A) else Color(0xFF141824))
            .border(1.dp, if (on) Color(0x553B82F6) else Color(0xFF242A3A), RoundedCornerShape(12.dp))
            .focusRing(RoundedCornerShape(12.dp), color = Color.White)
            .clickable(enabled = enabled, onClick = onClick).padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically
    ) {
        icon()
        Spacer(Modifier.width(7.dp))
        Text(text, fontFamily = Onest, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = if (enabled) Color.White else Sm.muted,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** A field with a drop-down list (season / episode). */
@Composable
private fun SheetSelector(label: String, value: String, modifier: Modifier, items: List<Pair<String, () -> Unit>>) {
    var open by remember { mutableStateOf(false) }
    Column(modifier) {
        Text(label, color = Sm.muted, fontFamily = Onest, fontSize = 12.5.sp, modifier = Modifier.padding(bottom = 6.dp))
        Box {
            Row(
                Modifier.fillMaxWidth().height(48.dp).clip(RoundedCornerShape(12.dp)).background(Sm.glassFill)
                    .border(1.dp, Sm.glassEdge, RoundedCornerShape(12.dp)).focusRing(RoundedCornerShape(12.dp), color = Color.White)
                    .clickable { open = true }.padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(value, color = Color.White, fontFamily = Onest, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                ChevronDownIcon(color = Sm.muted, size = 13.dp)
            }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }, modifier = Modifier.background(Color(0xFF181D2A))) {
                items.forEach { (text, pick) ->
                    DropdownMenuItem(text = { Text(text, color = Color.White, fontFamily = Onest, fontSize = 13.5.sp) }, onClick = { open = false; pick() })
                }
            }
        }
    }
}

private fun clock(ms: Long): String = ru.suslikovanora.media.core.clockText(ms)

private fun MFile.mirrorSource() = PlaybackLinks.Source(link, name.ifBlank { path.substringAfterLast('/') })

/** Unsigned sources indexed by the episode's original link. */
private fun episodeSidesJson(target: PlayTarget): String? {
    val sidesByLink = target.episodeSides.toMutableMap()
    target.file.link?.let { sidesByLink[it] = target.subs to target.audio }
    if (sidesByLink.isEmpty()) return null
    fun files(list: List<MFile>) = JSONArray(list.map { it.mirrorSource().json() })
    return JSONObject().apply {
        sidesByLink.forEach { (link, sides) ->
            put(link, JSONObject().put("subs", files(sides.first)).put("audio", files(sides.second)))
        }
    }.toString()
}
