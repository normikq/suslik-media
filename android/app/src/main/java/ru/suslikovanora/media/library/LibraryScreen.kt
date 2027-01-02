package ru.suslikovanora.media.library

import ru.suslikovanora.media.core.*
import ru.suslikovanora.media.ui.*

import android.content.Context
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.ImageLoader
import coil.compose.AsyncImage
import coil.request.ImageRequest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.launch
import ru.suslikovanora.media.net.Api
import ru.suslikovanora.media.Tv
import ru.suslikovanora.media.tr
import java.util.Locale

/** What the play sheet needs: one file, its display title and (for series) every episode of its season, in order. */
/** [episodeSides]: subtitles and voice-overs of the season's other episodes, by each episode's link (signed when it starts). */
data class PlayTarget(
    val magnetId: Long, val file: MFile, val label: String, val season: List<MFile>,
    val subs: List<MFile> = emptyList(), val audio: List<MFile> = emptyList(),
    val episodeSides: Map<String, Pair<List<MFile>, List<MFile>>> = emptyMap()
)

/** How long a tile stays on screen before its video info is asked from the server. */
private const val MEDIA_ASK_DELAY_MS = 700L

object Posters {
    @Volatile private var loader: ImageLoader? = null
    /** Shares the API's HTTP client (cookie + keep-alive); Coil keeps decoded posters in memory and files on disk. */
    fun loader(context: Context): ImageLoader = loader ?: synchronized(this) {
        loader ?: ImageLoader.Builder(context.applicationContext)
            .okHttpClient(Api.plain)
            .crossfade(150)
            .build().also { loader = it }
    }
}

/** The category and sort mode the page shows; the side panel's «Коллекция» (TV) sets category. Each page («Библиотека», «Мои фильмы») remembers its own. */
object LibraryNav {
    var category by androidx.compose.runtime.mutableStateOf(Category.All)
    var mineCategory by androidx.compose.runtime.mutableStateOf(Category.All)
    var sort by androidx.compose.runtime.mutableStateOf(LibrarySort.Title)
    var mineSort by androidx.compose.runtime.mutableStateOf(LibrarySort.Title)
    fun of(mine: Boolean) = if (mine) mineCategory else category
    fun set(mine: Boolean, c: Category) { if (mine) mineCategory = c else category = c }
    fun sortOf(mine: Boolean) = if (mine) mineSort else sort
    fun setSort(mine: Boolean, s: LibrarySort) { if (mine) mineSort = s else sort = s }
}

private fun sortModeLabel(sort: LibrarySort, hasAddedAt: Boolean): String = when (sort) {
    LibrarySort.Title -> tr("library.nazvanie")
    LibrarySort.Newest -> tr(if (hasAddedAt) "library.snachala_novye" else "library.po_id")
    LibrarySort.Size -> tr("library.razmer")
    LibrarySort.Favorites -> tr("library.izbrannoe")
}

private val TAG_DV = Regex("""\b(dolby[ ._-]?vision|dovi|dv)\b""", RegexOption.IGNORE_CASE)
private val TAG_HDR = Regex("""\bhdr(10)?(\+|plus)?\b""", RegexOption.IGNORE_CASE)
private val TAG_DTS = Regex("""\bdts(?:[ ._:-]?(hd|x))?(?:[ ._-]?(ma))?\b""", RegexOption.IGNORE_CASE)

/** One mark for the picture, one for the sound: «Dolby Vision» (or «HDR» when there is none) and «DTS» — not every variant of every version. */
fun collapseTags(all: List<String>): List<String> = buildList {
    if (all.any { it.startsWith("Dolby") }) add("Dolby Vision") else if (all.any { it == "HDR" }) add("HDR")
    if (all.any { it.startsWith("DTS") }) add("DTS")
}

/** Marks of the release for the poster (a guess by the names; the server's answer, see LibraryStore.tagsOf, replaces it). */
fun itemTags(item: LibraryItem): List<String> {
    val text = item.m.name + "\n" + item.m.files.joinToString("\n") { it.path }
    val out = ArrayList<String>(3)
    if (TAG_DV.containsMatchIn(text)) out += "Dolby Vision"
    if (TAG_HDR.containsMatchIn(text)) out += "HDR"
    TAG_DTS.find(text)?.let { m ->
        val kind = m.groupValues[1].lowercase(); val ma = m.groupValues[2].isNotEmpty()
        out += when { kind == "hd" -> if (ma) "DTS-HD MA" else "DTS-HD"; kind == "x" -> "DTS:X"; else -> "DTS" }
    }
    return out
}

enum class Category(val label: String) {
    All(tr("library.vse")),
    Movies(tr("library.filmy")),
    Series(tr("library.serialy")),
    Anime(tr("library.anime")),
    Cartoons(tr("library.multfilmy")),
    Other(tr("library.drugoe"))
}

fun itemYear(item: LibraryItem): String = releaseYear(item)?.toString().orEmpty()

fun isAnime(item: LibraryItem): Boolean = isAnime(item, Animation.of(item))

private val CARTOON = Regex("""мульт(?!сериал)|анимаци|\bcartoons?\b|\banimation\b|\bPixar\b|\bDreamWorks\b|\bDisney\b""", RegexOption.IGNORE_CASE)

fun isCartoon(item: LibraryItem): Boolean =
    CARTOON.containsMatchIn(item.m.name) || CARTOON.containsMatchIn(item.baseTitle) || Animation.of(item) != PosterGenre.Other

fun itemCategory(item: LibraryItem): Category = when {
    isAnime(item) -> Category.Anime
    isCartoon(item) -> Category.Cartoons
    isCollection(item.playable, item.m) -> Category.Movies
    item.playable is Playable.Series -> Category.Series
    item.playable is Playable.Movie -> Category.Movies
    else -> Category.Other
}

private fun computeCategoryCounts(items: List<LibraryItem>, mine: Boolean, store: LibraryStore): Map<Category, Int> {
    val byCat = items
        .filter { it.m.ready && (!mine || it.m.mine) }
        .groupBy(::itemCategory)
    val counts = HashMap<Category, Int>(byCat.size)
    for ((cat, list) in byCat) {
        counts[cat] = groupVersions(canonicalLibraryOrder(list), VersionGrouping.AllMovieEditions, store::posterPathOf).first.size
    }
    return counts
}

@Composable
internal fun groupedCategoryCounts(store: LibraryStore, mine: Boolean): Map<Category, Int> {
    val state by produceState(
        initialValue = emptyMap<Category, Int>(),
        store.items, mine, store.structuralVersion
    ) {
        value = withContext(Dispatchers.Default) { computeCategoryCounts(store.items, mine, store) }
    }
    return state
}

fun itemTypeLabel(item: LibraryItem): String {
    val films = collectionFilms(item)
    if (films.isNotEmpty()) return tr(collectionKind(films.size, item.m.name).trKey)
    return when (itemCategory(item)) {
        Category.Anime -> tr("library.anime")
        Category.Cartoons -> tr("library.multfilm")
        Category.Series -> tr("library.serial")
        Category.Movies -> tr("library.film")
        Category.Other -> tr("library.drugoe")
        Category.All -> tr("library.video")
    }
}

private val FPS_RE = Regex("""(\d+(\.\d+)?)\s*fps""")
private val BITRATE_RE = Regex("""(\d+(\.\d+)?)\s*мбит/с""")

fun itemSpecs(
    item: LibraryItem,
    mediaStr: String?,
    serverProf: ru.suslikovanora.media.core.party.PartyVariant? = null,
    dims: Pair<Int, Int> = Pair(0, 0)
): Pair<String, String> {
    val name = item.m.name.lowercase()
    val str = mediaStr?.lowercase().orEmpty()

    val quality = when {
        serverProf != null && serverProf.quality.isNotBlank() -> serverProf.quality
        dims.first >= 3000 || dims.second >= 1600 -> "4K"
        dims.first >= 1600 || dims.second >= 900 -> "1080p"
        dims.first >= 1100 || dims.second >= 600 -> "720p"
        dims.first > 0 || dims.second > 0 -> "480p"
        str.contains("3840") || str.contains("2160") || name.contains("2160p") || name.contains("4k") || name.contains("uhd") -> "4K"
        str.contains("1920") || str.contains("1080") || name.contains("1080p") || name.contains("1080i") -> "1080p"
        str.contains("1280") || str.contains("720") || name.contains("720p") -> "720p"
        str.contains("480p") || name.contains("480p") || name.contains("576p") || name.contains("dvd") -> "480p"
        else -> ""
    }

    val codec = when {
        str.contains("av1") || name.contains("av1") -> "AV1"
        str.contains("hevc") || str.contains("h.265") || str.contains("h265") || name.contains("x265") || name.contains("hevc") || name.contains("h265") || name.contains("h.265") -> "H265"
        str.contains("avc") || str.contains("h.264") || str.contains("h264") || name.contains("x264") || name.contains("h264") || name.contains("h.264") -> "H264"
        quality == "4K" -> "H265"
        else -> ""
    }

    val fpsMatch = FPS_RE.find(str) ?: FPS_RE.find(name)
    val fps = fpsMatch?.value.orEmpty()

    val p1 = listOf(quality, codec, fps).filter { it.isNotBlank() }

    val brMatch = BITRATE_RE.find(str)
    val bitrate = if (brMatch != null) {
        brMatch.value
    } else if (serverProf != null && serverProf.bitrate > 0) {
        String.format(Locale.ROOT, "%.1f Мбит/с", serverProf.bitrate)
    } else if (item.m.size > 0) {
        val durH = 1.5
        val mbps = (item.m.size * 8.0) / (durH * 3600.0 * 1_000_000.0)
        String.format(Locale.ROOT, tr("library.f_mbit_s"), mbps)
    } else {
        tr("library.mbit_s_2")
    }

    val sz = formatBytes(item.m.size)
    val p2 = listOf(bitrate, sz).filter { it.isNotBlank() }
    return Pair(p1.joinToString(" • "), p2.joinToString(" • "))
}

data class ContinueEntry(
    val item: LibraryItem,
    val target: PlayTarget,
    val sub: String,
    val progress: Float,
    val pos: Long,
    val len: Long,
    val at: Long,
    val posterQueries: List<String> = item.posterQueries
) {
    val posterMagnet: Magnet? get() = item.m.takeUnless { isCollection(item.playable, it) }
}

private fun nextEpisode(p: Playable.Series, file: MFile): MFile? {
    val all = p.seasons.flatMap { it.items }
    val i = all.indexOfFirst { it.file.path == file.path }
    return if (i in 0 until all.size - 1) all[i + 1].file else null
}

internal fun targetFor(item: LibraryItem, file: MFile): PlayTarget? {
    val m = item.m
    val baseTitle = item.baseTitle
    return when (val p = item.playable) {
        is Playable.Movie -> if (p.file.path == file.path) PlayTarget(m.id, p.file, baseTitle, emptyList(), subtitlesFor(m, p.file), externalAudioFor(m, p.file)) else null
        is Playable.Series -> {
            val isColl = isCollection(p, m)
            for (s in p.seasons) {
                val i = s.items.indexOfFirst { it.file.path == file.path }
                if (i < 0) continue
                val e = s.items[i]
                // The whole season: «Предыдущая» goes back too (the player finds the episode in it by its link)
                val season = s.items.map { it.file }
                val sides = season.filter { it.path != e.file.path }.mapNotNull { f -> f.link?.let { it to (subtitlesFor(m, f) to externalAudioFor(m, f)) } }
                    .filter { (_, v) -> v.first.isNotEmpty() || v.second.isNotEmpty() }.toMap()
                val label = if (isColl) {
                    val fTitle = e.file.meta?.takeIf { it.authoritative }?.title
                        ?: e.title?.takeIf { it.isNotBlank() } ?: collectionFileTitle(m, e.file, baseTitle)
                    baseTitle + " • " + fTitle
                } else {
                    episodeLabel(baseTitle, s, e)
                }
                return PlayTarget(m.id, e.file, label, season, subtitlesFor(m, e.file), externalAudioFor(m, e.file), sides)
            }
            null
        }
        Playable.None -> null
    }
}

/** The room's film (`magnetId|path`) as a play target, if this library has it (the «Вместе» page). */
fun targetForKey(items: List<LibraryItem>, key: String): PlayTarget? {
    val id = key.substringBefore('|').toLongOrNull() ?: return null
    val path = key.substringAfter('|', "")
    val item = items.firstOrNull { it.m.id == id && it.m.ready } ?: return null
    val file = item.m.files.firstOrNull { it.path == path } ?: return null
    return targetFor(item, file)
}

private fun roomTargetLibrary(items: List<LibraryItem>): ru.suslikovanora.media.player.RoomVariantLibrary {
    val byId = HashMap<Long, LibraryItem>(items.size)
    for (it in items) byId.putIfAbsent(it.m.id, it)
    val index by lazy(LazyThreadSafetyMode.NONE) { FilmSourceIndex(items) }
    return object : ru.suslikovanora.media.player.RoomVariantLibrary {
        override fun filmSource(watchKey: String): FilmSource? {
            val id = watchKey.substringBefore('|').toLongOrNull() ?: return null
            val path = watchKey.substringAfter('|', "")
            val item = byId[id]?.takeIf { it.m.ready } ?: return null
            val file = item.m.files.firstOrNull { !it.isFolder && it.path == path } ?: return null
            return FilmSource(item, file)
        }

        override fun hasMagnet(magnetId: Long): Boolean = byId.containsKey(magnetId)

        override fun isSeriesMagnet(magnetId: Long): Boolean {
            val it = byId[magnetId] ?: return false
            return it.playable is Playable.Series && !isCollection(it.playable, it.m)
        }

        override fun isMovieOrCollectionMagnet(magnetId: Long): Boolean {
            val it = byId[magnetId] ?: return false
            return isCollection(it.playable, it.m) || it.playable is Playable.Movie
        }

        override fun canMatchFilmProgress(keyA: String, keyB: String): Boolean? {
            val a = filmSource(keyA) ?: return null
            val b = filmSource(keyB) ?: return null
            val aCol = isCollection(a.item.playable, a.item.m)
            val bCol = isCollection(b.item.playable, b.item.m)
            if (!aCol && !bCol && !(a.item.playable is Playable.Movie && b.item.playable is Playable.Movie)) return null
            return index.matches(a.item, a.file, b.item, b.file, VersionGrouping.SameEdition)
        }

        override fun localVariantsFor(watchKey: String): List<ru.suslikovanora.media.core.party.PartyVariant> = emptyList()
    }
}

internal fun roomPlayTarget(
    items: List<LibraryItem>,
    file: ru.suslikovanora.media.core.party.PartyFileRef,
    library: ru.suslikovanora.media.player.RoomVariantLibrary? = null
): PlayTarget? {
    val lib = library ?: roomTargetLibrary(items)
    fun readyTarget(key: String): Pair<LibraryItem, PlayTarget>? {
        val src = lib.filmSource(key)?.takeIf { it.item.m.ready } ?: return null
        val target = targetFor(src.item, src.file) ?: return null
        return src.item to target
    }
    readyTarget(file.key)?.let { return it.second }
    val coordinator = ru.suslikovanora.media.player.RoomVariantCoordinator(lib)
    fun matchesCandidate(item: LibraryItem, candidate: MFile): Boolean =
        coordinator.matchesRoomFile(
            file, watchKey(item.m.id, candidate), item.effectiveCanonicalId, emptyList(),
            knownSource = FilmSource(item, candidate)
        )
    file.variants.firstNotNullOfOrNull { variant ->
        val (item, target) = readyTarget(variant.key) ?: return@firstNotNullOfOrNull null
        target.takeIf { matchesCandidate(item, target.file) }
    }?.let { return it }
    return items.firstNotNullOfOrNull { item ->
        if (!item.m.ready) return@firstNotNullOfOrNull null
        val candidates = when (val playable = item.playable) {
            is Playable.Movie -> listOf(playable.file)
            is Playable.Series -> playable.seasons.flatMap { season -> season.items.map { it.file } }
            else -> emptyList()
        }
        candidates.firstOrNull { candidate -> matchesCandidate(item, candidate) }?.let { targetFor(item, it) }
    }
}

/** «Фильм 2 · Властелин колец: Две крепости» — which film of a collection the banner continues. */
internal fun filmSub(item: LibraryItem, file: MFile, title: String = collectionFileTitle(item.m, file, item.baseTitle)): String {
    val films = collectionFilms(item)
    val idx = films.indexOfFirst { it.file.path == file.path }
    return if (films.size > 1 && idx >= 0) tr("library.film_p", "p" to (idx + 1)) + " · " + title else title
}

internal fun continueEntries(items: List<LibraryItem>, store: LibraryStore): List<ContinueEntry> {
    val raw = items.mapNotNull { item ->
        if (!item.m.ready) return@mapNotNull null
        val (file, w) = store.lastWatched(item.m) ?: return@mapNotNull null
        if (System.currentTimeMillis() - w.at > 60L * 24 * 3600 * 1000) return@mapNotNull null
        if (store.continueHiddenAt(item.m.id) >= w.at) return@mapNotNull null
        val isColl = isCollection(item.playable, item.m)
        val vs = store.versionsOf(item.m.id)
        val rootId = vs.firstOrNull()?.m?.id ?: item.m.id
        val groupKey = if (isColl) "$rootId|${file.path}" else "$rootId"
        if (!w.watched) {
            val t = targetFor(item, file) ?: return@mapNotNull null
            val queries = continueItemPosterQueries(item, file)
            val sub = if (isColl) filmSub(item, file) else {
                t.label.removePrefix(item.baseTitle).removePrefix(" · ").ifBlank { tr("library.film") }
            }
            ContinueEntry(item, t, sub, w.fraction, w.pos, w.len, w.at, queries) to groupKey
        } else {
            val series = item.playable as? Playable.Series ?: return@mapNotNull null
            val next = nextEpisode(series, file) ?: return@mapNotNull null
            if (store.watchInfo(watchKey(item.m.id, next))?.watched == true) return@mapNotNull null
            val t = targetFor(item, next) ?: return@mapNotNull null
            val queries = continueItemPosterQueries(item, next)
            val sub = if (isColl) tr("library.dalshe") + filmSub(item, next) else {
                tr("library.dalshe") + t.label.removePrefix(item.baseTitle).removePrefix(" · ")
            }
            ContinueEntry(item, t, sub, 0f, 0L, 0L, w.at, queries) to groupKey
        }
    }.sortedByDescending { it.first.at }

    val seen = HashSet<String>()
    val result = ArrayList<ContinueEntry>()
    for ((entry, key) in raw) {
        if (seen.add(key)) {
            result.add(entry)
        }
    }
    return result
}

/** «Продолжить просмотр» shows the last four (the phone's row and the TV banner); «Очистить» hides them all. */
const val CONTINUE_SHOWN = 4

@Composable
fun LibraryScreen(
    store: LibraryStore,
    onPlay: (PlayTarget) -> Unit,
    onLogout: () -> Unit,
    query: String,
    onQuery: (String) -> Unit,
    gridState: LazyGridState,
    modifier: Modifier = Modifier,
    /** «Мои фильмы»: only the films in this user's own list (the bookmark on a poster). */
    mineOnly: Boolean = false,
    onRecap: (() -> Unit)? = null
) {
    val scope = rememberCoroutineScope()
    val category = LibraryNav.of(mineOnly)
    val sort = LibraryNav.sortOf(mineOnly)
    val tv = Tv.isTv(LocalContext.current)
    val all = store.items
    val counts = if (tv) emptyMap() else groupedCategoryCounts(store, mineOnly)
    data class LibraryView(
        val items: List<LibraryItem>? = null,
        val hasSource: Boolean = false,
        val shown: List<LibraryItem> = emptyList(),
        val versionsOf: Map<Long, List<LibraryItem>> = emptyMap(),
        val hasAddedAt: Boolean = false,
        val structuralVersion: Int = -1
    )
    val viewState by produceState(
        initialValue = LibraryView(),
        all, mineOnly, query, category, sort, store.structuralVersion
    ) {
        val ver = store.structuralVersion
        value = withContext(Dispatchers.Default) {
            val q = query.trim()
            val ready = all.filter { it.m.ready && (!mineOnly || it.m.mine) }
            val filtered = ready.filter { item ->
                (q.isEmpty() || matchesLibrarySearch(item, store.titleOf(item), q)) &&
                    (category == Category.All || itemCategory(item) == category)
            }
            val result = groupAndSortLibrary(
                filtered = filtered,
                sort = sort,
                titleOf = store::titleOf,
                posterOf = store::posterPathOf,
                grouping = VersionGrouping.AllMovieEditions
            )
            LibraryView(all, ready.isNotEmpty(), result.shown, result.versions, result.hasAddedAt, ver)
        }
    }
    val shown = viewState.shown
    val versionsOf = viewState.versionsOf
    val hasAddedAt = viewState.hasAddedAt

    // A page is 3 rows of posters on a TV and 5 on a phone: as many in a row as the screen fits (the grid's own rule:
    // 152 dp posters, 12 dp apart, 16 dp margins). A new search or category starts from the first page.
    var areaWidthPx by remember { mutableStateOf(0) }
    val density = androidx.compose.ui.platform.LocalDensity.current.density
    val columns = if (areaWidthPx <= 0) 2 else maxOf(1, ((areaWidthPx / density - 32f + 12f) / (152f + 12f)).toInt())
    val pageSize = columns * (if (tv) 3 else 5)
    val pageCount = ((shown.size + pageSize - 1) / pageSize).coerceAtLeast(1)
    var page by remember(query, category, mineOnly) { mutableStateOf(0) }
    val curPage = page.coerceIn(0, pageCount - 1)
    var anchorTileId by remember(mineOnly) { mutableStateOf<Long?>(null) }
    val pageItems = remember(shown, curPage, pageSize) { shown.drop(curPage * pageSize).take(pageSize) }

    LaunchedEffect(pageItems, curPage, query, category, sort, mineOnly) {
        if ((!store.lastSnapshotAutomatic || anchorTileId == null) && pageItems.isNotEmpty()) {
            anchorTileId = pageItems.first().m.id
        }
    }
    LaunchedEffect(gridState.isScrollInProgress) {
        if (gridState.isScrollInProgress) store.markCatalogInteracted()
    }
    LaunchedEffect(viewState, store.structuralVersion) {
        if (viewState.structuralVersion != store.structuralVersion) return@LaunchedEffect
        if (!store.consumeAutomaticSnapshot()) return@LaunchedEffect
        val anchor = anchorTileId ?: return@LaunchedEffect
        val idx = shown.indexOfFirst { item ->
            item.m.id == anchor || versionsOf[item.m.id].orEmpty().any { it.m.id == anchor }
        }
        if (idx >= 0) {
            anchorTileId = shown[idx].m.id
            val targetPage = idx / pageSize
            if (targetPage != page) page = targetPage
        }
    }
    val onSortSelect: (LibrarySort) -> Unit = { mode ->
        store.markCatalogInteracted()
        store.applyPendingRefinements()
        if (mode != sort) {
            val wasPaged = curPage > 0
            LibraryNav.setSort(mineOnly, mode)
            page = 0
            if (wasPaged) scope.launch { gridState.scrollToItem(0) }
        }
    }

    // Worked out here, not inside the grid's item: the item forgets it whenever it scrolls off the screen, and every
    // return read the progress of every file of the library again — scrolling stuttered while the row was there.
    val showContinue = query.isBlank() && category == Category.All && !mineOnly
    val continueAll = remember(all, store.watchVersion, showContinue) {
        if (showContinue) continueEntries(all, store) else emptyList()
    }

    LazyVerticalGrid(
        columns = GridCells.Adaptive(minSize = 152.dp),
        state = gridState,
        modifier = modifier.fillMaxSize().onSizeChanged { areaWidthPx = it.width },
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 80.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp)
    ) {
        item(key = "header", span = { GridItemSpan(maxLineSpan) }) { HeaderSlot() }
        // Phone and TV alike: the search line, the «Продолжить просмотр» banner, then (phone only) the categories and refresh.
        // The TV keeps the banner first: the remote walks from the sidebar down the page.
        if (!tv) item(key = "phonesearch", span = { GridItemSpan(maxLineSpan) }) {
            SearchField(value = query, onValue = {
                if (it != query) {
                    store.markCatalogInteracted()
                    store.applyPendingRefinements()
                }
                onQuery(it)
            }, placeholder = tr("library.poisk_po_nazvaniyu"))
        }
        if (!tv && showContinue && onRecap != null) item(key = "recap", span = { GridItemSpan(maxLineSpan) }) {
            OutlineButton(tr("recap.entry"), border = Sm.accentEdge, color = Sm.accent, onClick = onRecap)
        }

        if (showContinue) {
            item(key = "continue", span = { GridItemSpan(maxLineSpan) }) {
                TvContinueHero(continueAll, store) { onPlay(continueTarget(it, store)) }
            }
        }

        if (tv) item(key = "tvsearch", span = { GridItemSpan(maxLineSpan) }) {
            Column {
                SearchField(value = query, onValue = {
                    if (it != query) {
                        store.markCatalogInteracted()
                        store.applyPendingRefinements()
                    }
                    onQuery(it)
                }, placeholder = tr("library.poisk_po_nazvaniyu"))
                if (store.status.isNotBlank() && store.statusKind == StatusKind.Error) {
                    Text(store.status, color = Sm.bad, fontFamily = Onest, fontSize = 13.sp, lineHeight = 18.sp, modifier = Modifier.padding(top = 8.dp))
                }
            }
        } else item(key = "phonebar", span = { GridItemSpan(maxLineSpan) }) {
            PhoneBar(
                selected = category, counts = counts, onSelect = {
                    store.markCatalogInteracted()
                    store.applyPendingRefinements()
                    LibraryNav.set(mineOnly, it)
                },
                loading = store.loading, status = store.status, kind = store.statusKind,
                onRefresh = { store.applyPendingRefinements(); scope.launch { store.refresh() } }
            )
        }
        item(key = "libraryTotal", span = { GridItemSpan(maxLineSpan) }) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Row(
                        Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        val title = if (category != Category.All) category.label
                            else tr(if (mineOnly) "sidebar.moya_mediateka" else "navbar.biblioteka")
                        Text(title, fontFamily = Unbounded, fontSize = 17.sp, color = Sm.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(shown.size.toString(), color = Sm.muted, fontFamily = Onest, fontSize = 14.sp)
                    }
                    if (!tv) {
                        SortMenuButton(selected = sort, hasAddedAt = hasAddedAt, onSelect = onSortSelect)
                    }
                }
                if (tv) {
                    SortChipsRow(selected = sort, hasAddedAt = hasAddedAt, onSelect = onSortSelect)
                }
            }
        }

        // Empty state
        if (viewState.items === all && shown.isEmpty() &&
            !store.loading && (store.loadedOnce || store.magnets.isNotEmpty())
        ) {
            item(key = "empty", span = { GridItemSpan(maxLineSpan) }) {
                if (mineOnly && !viewState.hasSource) {
                    EmptyMine()
                } else {
                    Panel {
                        Text(
                            if (viewState.hasSource) tr("library.sovpadeniy_ne_naydeno")
                            else tr("library.emptyReady"),
                            color = Sm.muted, fontFamily = Onest, fontSize = 14.sp
                        )
                    }
                }
            }
        }
        itemsIndexed(pageItems, key = { _, it -> it.m.id }, contentType = { _, _ -> "tile" }) { index, item ->
            PosterTile(
                item = item, store = store, onPlay = onPlay, index = index,
                versions = versionsOf[item.m.id].orEmpty(),
                modifier = Modifier.animateItem(fadeInSpec = tween(320), fadeOutSpec = tween(220))
            )
        }
        if (pageCount > 1) item(key = "pager", span = { GridItemSpan(maxLineSpan) }, contentType = "pager") {
            PageBar(curPage, pageCount) { n -> store.markCatalogInteracted(); page = n; scope.launch { gridState.scrollToItem(0) } }
        }
    }
}

@Composable
private fun ContinueRow(
    all: List<ContinueEntry>,
    store: LibraryStore,
    onOpen: (PlayTarget) -> Unit
) {
    val entries = all.take(CONTINUE_SHOWN)
    if (entries.isEmpty()) return

    Column(Modifier.fillMaxWidth().padding(top = 2.dp, bottom = 4.dp)) {
        Row(
            Modifier.fillMaxWidth().padding(bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Row(
                Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    tr("library.prodolzhit_prosmotr"),
                    fontFamily = Unbounded,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 15.sp,
                    color = Color.White,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    entries.size.toString(),
                    color = Color.White,
                    fontFamily = Onest,
                    fontWeight = FontWeight.Medium,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(start = 6.dp).clip(RoundedCornerShape(10.dp))
                        .background(Sm.accent).padding(horizontal = 6.dp, vertical = 2.dp)
                )
            }
            Spacer(Modifier.width(8.dp))
            Row(
                Modifier.clip(RoundedCornerShape(8.dp)).background(Color(0x14FFFFFF))
                    .focusRing(RoundedCornerShape(8.dp))
                    .clickable { store.hideContinue(all.map { it.item.m.id }) } // all of them: the next four used to come up, five times over
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                CloseCrossIcon(color = Sm.muted, size = 9.dp)
                Text(
                    tr("library.ochistit"),
                    color = Sm.muted,
                    fontFamily = Onest,
                    fontWeight = FontWeight.Medium,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    softWrap = false
                )
            }
        }
        LazyRow(
            contentPadding = PaddingValues(bottom = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            items(entries, key = { it.item.m.id }) { e ->
                ContinueCard(e, store, onRemove = { store.hideContinue(listOf(e.item.m.id)) }) { onOpen(e.target) }
            }
        }
    }
}

@Composable
private fun ContinueCard(
    e: ContinueEntry,
    store: LibraryStore,
    onRemove: () -> Unit,
    onClick: () -> Unit
) {
    val context = LocalContext.current
    val magnet = e.posterMagnet
    var poster by remember(magnet?.id, magnet?.tid, e.posterQueries) {
        mutableStateOf(store.cachedPoster(e.posterQueries, magnet))
    }
    LaunchedEffect(magnet?.id, magnet?.tid, e.posterQueries) {
        if (poster == null) poster = store.poster(e.posterQueries, magnet)
    }

    Column(
        Modifier.width(170.dp).clip(RoundedCornerShape(14.dp))
            .background(Sm.glassFill).border(1.dp, Sm.glassEdge, RoundedCornerShape(14.dp))
            .focusRing(RoundedCornerShape(14.dp))
            .clickable(onClick = onClick).padding(8.dp)
    ) {
        Box(
            Modifier.fillMaxWidth().height(100.dp).clip(RoundedCornerShape(10.dp))
                .background(Color(0xFF13161F))
        ) {
            val url = poster
            if (url != null) {
                AsyncImage(
                    model = ImageRequest.Builder(context).data(url).memoryCacheKey(url).crossfade(150).build(),
                    imageLoader = Posters.loader(context),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize()
                )
            }
            Box(
                Modifier.align(Alignment.TopEnd).padding(4.dp).size(24.dp).clip(CircleShape)
                    .background(Color(0x99000000)).clickable(onClick = onRemove),
                contentAlignment = Alignment.Center
            ) { CloseCrossIcon(color = Color.White, size = 9.dp) }

            Box(
                Modifier.align(Alignment.Center).size(36.dp).clip(CircleShape)
                    .background(Color(0xB3000000)).border(1.dp, Color(0x33FFFFFF), CircleShape),
                contentAlignment = Alignment.Center
            ) { Text("▶", color = Color.White, fontSize = 14.sp, modifier = Modifier.padding(start = 2.dp)) }

            if (e.progress > 0.01f) {
                Box(Modifier.align(Alignment.BottomStart).fillMaxWidth().height(3.5.dp).background(Color(0x66000000))) {
                    Box(Modifier.fillMaxWidth(e.progress).height(3.5.dp).background(Sm.accent))
                }
            }
        }
        val cardTitle = remember(e.item, store.structuralVersion, store.visualVersion) { store.displayTitleOf(e.item) }
        Text(
            cardTitle,
            color = Color.White, fontFamily = Onest, fontWeight = FontWeight.SemiBold, fontSize = 13.sp,
            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 8.dp)
        )
        Text(
            e.sub,
            color = Color(0xFF60A5FA), fontFamily = Onest, fontWeight = FontWeight.Medium, fontSize = 11.5.sp,
            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 2.dp)
        )
    }
}

/** «Dolby Vision» / «HDR» / «DTS»: a small framed mark on a poster. */
@Composable
fun TagChip(t: String) {
    val c = when { t.startsWith("Dolby") -> Color(0xFFB794F6); t == "HDR" -> Color(0xFFFFC857); else -> Color(0xFF7DD3FC) }
    Box(
        Modifier.height(22.dp).clip(RoundedCornerShape(8.dp)).background(Color(0xCC0E0B1A))
            .border(1.dp, c.copy(alpha = 0.7f), RoundedCornerShape(8.dp)).padding(horizontal = 9.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            t, color = c, fontFamily = Onest, fontWeight = FontWeight.Bold, fontSize = 12.sp, maxLines = 1, softWrap = false,
            style = TextStyle(
                lineHeight = 12.sp,
                lineHeightStyle = androidx.compose.ui.text.style.LineHeightStyle(
                    androidx.compose.ui.text.style.LineHeightStyle.Alignment.Center, androidx.compose.ui.text.style.LineHeightStyle.Trim.Both
                )
            )
        )
    }
}

/** «‹ 1 2 3 … 9 ›» under the posters (the remote moves over the cells, OK picks). */
@Composable
private fun PageBar(page: Int, count: Int, onPage: (Int) -> Unit) {
    val nums = (0 until count).filter { it == 0 || it == count - 1 || kotlin.math.abs(it - page) <= 1 }
        .let { list -> buildList { list.forEachIndexed { i, n -> if (i > 0 && n - list[i - 1] > 1) add(-1); add(n) } } }
    Row(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 4.dp), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
        @Composable fun cell(label: String, active: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
            Box(
                Modifier.padding(horizontal = 3.dp).height(38.dp).widthIn(min = 38.dp).clip(RoundedCornerShape(10.dp))
                    .background(if (active) Sm.accent else Color(0x14FFFFFF))
                    .border(1.dp, if (active) Sm.accentEdge else Sm.glassEdge, RoundedCornerShape(10.dp))
                    .focusRing(RoundedCornerShape(10.dp), color = Color.White, width = 3.dp)
                    .clickable(enabled = enabled && !active, onClick = onClick).padding(horizontal = 10.dp),
                contentAlignment = Alignment.Center
            ) {
                Text(label, color = if (!enabled) Sm.dim else if (active) Sm.accentInk else Sm.text, fontFamily = Onest, fontWeight = if (active) FontWeight.Bold else FontWeight.Medium, fontSize = 14.sp)
            }
        }
        cell("‹", enabled = page > 0) { onPage(page - 1) }
        for (n in nums) if (n < 0) Text("…", color = Sm.muted, fontFamily = Onest, fontSize = 14.sp, modifier = Modifier.padding(horizontal = 4.dp))
            else cell((n + 1).toString(), active = n == page) { onPage(n) }
        cell("›", enabled = page < count - 1) { onPage(page + 1) }
    }
}

val LocalHeaderHeight = androidx.compose.runtime.compositionLocalOf { 46.dp }

@Composable
fun HeaderSlot() = Spacer(Modifier.fillMaxWidth().height(LocalHeaderHeight.current))

@Composable
fun BrandHeader(onLogout: (() -> Unit)?, onSettings: (() -> Unit)? = null, profile: ru.suslikovanora.media.core.auth.UserProfile? = null) {
    Row(Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 2.dp), verticalAlignment = Alignment.CenterVertically) {
        val b by breathing(2600, cycles = LOGO_PULSES)
        Box(
            Modifier.size(42.dp).drawBehind {
                val r = size.maxDimension * (0.62f + 0.12f * b)
                drawCircle(Brush.radialGradient(listOf(Color(0xFF6D5BF0).copy(alpha = 0.25f + 0.22f * b), Color.Transparent)), r)
            },
            contentAlignment = Alignment.Center
        ) {
            androidx.compose.foundation.Image(
                androidx.compose.ui.res.painterResource(ru.suslikovanora.media.R.drawable.brand_mark),
                null,
                Modifier.size(42.dp)
            )
        }
        Column(Modifier.padding(start = 12.dp).weight(1f)) {
            // Signed in with Discord: whose library this is (the PC shows it in the sidebar's profile card)
            Text(profile?.name?.ifBlank { null } ?: tr("library.privatnaya_mediateka"), color = Sm.muted, fontFamily = Onest,
                fontWeight = FontWeight.Medium, fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text("Suslik Media", color = Color.White, fontFamily = Unbounded, fontWeight = FontWeight.Bold, fontSize = 15.sp)
        }
        if (profile != null) { Avatar(profile.avatarUrl, profile.name, 36.dp, 14.sp); Spacer(Modifier.width(8.dp)) }
        if (onSettings != null) { SettingsButton(onSettings); Spacer(Modifier.width(8.dp)) }
        if (onLogout != null) OutlineButton(tr("library.vyyti"), onClick = onLogout)
    }
}

@Composable
private fun SettingsButton(onClick: () -> Unit) {
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val turn by animateFloatAsState(if (pressed) 30f else 0f, tween(260, easing = Sm.ease), label = "gear")
    Box(
        Modifier.size(40.dp).clip(RoundedCornerShape(12.dp)).background(Sm.glassFill).border(1.dp, Sm.glassEdge, RoundedCornerShape(12.dp))
            .focusRing(RoundedCornerShape(12.dp))
            .clickable(interactionSource = source, indication = null, onClick = onClick),
        contentAlignment = Alignment.Center
    ) {
        androidx.compose.foundation.Canvas(Modifier.size(20.dp).graphicsLayer { rotationZ = turn }) {
            val c = center; val r = size.minDimension / 2
            for (i in 0 until 8) {
                val a = Math.toRadians(i * 45.0)
                val o = androidx.compose.ui.geometry.Offset((c.x + kotlin.math.cos(a) * r * 0.62).toFloat(), (c.y + kotlin.math.sin(a) * r * 0.62).toFloat())
                val e = androidx.compose.ui.geometry.Offset((c.x + kotlin.math.cos(a) * r * 0.95).toFloat(), (c.y + kotlin.math.sin(a) * r * 0.95).toFloat())
                drawLine(Sm.text, o, e, strokeWidth = r * 0.28f, cap = androidx.compose.ui.graphics.StrokeCap.Round)
            }
            drawCircle(Sm.text, r * 0.62f, c, style = androidx.compose.ui.graphics.drawscope.Stroke(width = r * 0.22f))
            drawCircle(Sm.text, r * 0.16f, c)
        }
    }
}

@Composable
fun Panel(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Column(
        modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(Sm.glassFill)
            .border(1.dp, Sm.glassEdge, RoundedCornerShape(16.dp)).padding(16.dp)
    ) { content() }
}

@Composable
private fun LibraryPanel(
    title: String, subtitle: String,
    query: String, onQuery: (String) -> Unit,
    loading: Boolean, status: String, kind: StatusKind,
    totalCount: Int,
    selectedCategory: Category,
    onCategorySelect: (Category) -> Unit,
    showCategories: Boolean = true,
    onRefresh: () -> Unit
) {
    Panel {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f).padding(end = 10.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(title, fontFamily = Unbounded, fontWeight = FontWeight.SemiBold, fontSize = 20.sp, color = Color.White)
                    Text(totalCount.toString(), color = Sm.muted, fontFamily = Onest, fontWeight = FontWeight.Medium, fontSize = 13.sp, modifier = Modifier.padding(start = 8.dp, top = 2.dp))
                }
                Text(subtitle, color = Sm.muted, fontFamily = Onest, fontSize = 13.5.sp, modifier = Modifier.padding(top = 2.dp))
            }
            RefreshButton(loading = loading, onClick = onRefresh)
        }
        Spacer(Modifier.height(14.dp))
        SearchField(value = query, onValue = onQuery, placeholder = tr("library.poisk_po_nazvaniyu"))
        Spacer(Modifier.height(10.dp))
        if (showCategories) Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            for (cat in Category.entries) {
                val active = cat == selectedCategory
                Box(
                    Modifier.clip(RoundedCornerShape(14.dp))
                        .background(if (active) Sm.glassFillHover else Sm.glassFill)
                        .border(1.dp, if (active) Sm.accentEdge else Sm.glassEdge, RoundedCornerShape(14.dp))
                        .focusRing(RoundedCornerShape(14.dp))
                        .clickable { onCategorySelect(cat) }
                        .padding(horizontal = 13.dp, vertical = 7.dp)
                ) {
                    Text(cat.label, color = if (active) Sm.accent else Sm.muted, fontFamily = Onest,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium, fontSize = 12.5.sp)
                }
            }
        }
        if (status.isNotBlank()) {
            val color by animateColorAsState(
                when (kind) { StatusKind.Ok -> Sm.ok; StatusKind.Error -> Sm.bad; StatusKind.Info -> Sm.muted }, label = "status"
            )
            Text(status, color = color, fontFamily = Onest, fontSize = 13.sp, lineHeight = 18.sp, modifier = Modifier.padding(top = 10.dp))
        }
    }
}

@Composable
private fun SortMenuButton(selected: LibrarySort, hasAddedAt: Boolean, onSelect: (LibrarySort) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier.clip(RoundedCornerShape(10.dp))
                .background(Sm.glassFill)
                .border(1.dp, Sm.glassEdge, RoundedCornerShape(10.dp))
                .focusRing(RoundedCornerShape(10.dp))
                .clickable { open = true }
                .heightIn(min = 34.dp)
                .padding(horizontal = 12.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Text(
                sortModeLabel(selected, hasAddedAt),
                color = Sm.text, fontFamily = Onest, fontWeight = FontWeight.Medium, fontSize = 12.5.sp,
                maxLines = 1, softWrap = false
            )
            Text("▾", color = Sm.muted, fontSize = 11.sp)
        }
        if (open) {
            DropdownMenu(
                expanded = true,
                onDismissRequest = { open = false },
                modifier = Modifier.background(Sm.sheet).border(1.dp, Sm.sheetEdge, RoundedCornerShape(10.dp))
            ) {
                for (mode in LibrarySort.entries) {
                    val active = mode == selected
                    DropdownMenuItem(
                        text = {
                            Text(
                                (if (active) "✓  " else "    ") + sortModeLabel(mode, hasAddedAt),
                                color = if (active) Sm.accent else Sm.text,
                                fontFamily = Onest,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                fontSize = 13.5.sp
                            )
                        },
                        onClick = { open = false; onSelect(mode) }
                    )
                }
            }
        }
    }
}

@Composable
private fun SortChipsRow(selected: LibrarySort, hasAddedAt: Boolean, onSelect: (LibrarySort) -> Unit) {
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        for (mode in LibrarySort.entries) {
            val active = mode == selected
            Box(
                Modifier.clip(RoundedCornerShape(12.dp))
                    .background(if (active) Sm.accentSoft else Sm.glassSide)
                    .border(1.dp, if (active) Sm.accentEdge else Sm.line, RoundedCornerShape(12.dp))
                    .focusRing(RoundedCornerShape(12.dp), color = Color.White, width = 2.5.dp)
                    .clickable { onSelect(mode) }
                    .padding(horizontal = 14.dp, vertical = 8.dp)
            ) {
                Text(
                    sortModeLabel(mode, hasAddedAt),
                    color = if (active) Sm.accent else Sm.muted,
                    fontFamily = Onest,
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                    fontSize = 13.sp,
                    maxLines = 1,
                    softWrap = false
                )
            }
        }
    }
}

/** Phone, under the banner: the categories (scrolling) and the refresh button; the status line only when there is news. */
@Composable
private fun PhoneBar(
    selected: Category, counts: Map<Category, Int>, onSelect: (Category) -> Unit,
    loading: Boolean, status: String, kind: StatusKind,
    onRefresh: () -> Unit
) {
    Column {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Row(
                Modifier.weight(1f).horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                for (cat in Category.entries) {
                    val active = cat == selected
                    Box(
                        Modifier.clip(RoundedCornerShape(12.dp))
                            .background(if (active) Sm.glassFillHover else Sm.glassSide)
                            .border(1.dp, if (active) Sm.accentEdge else Sm.line, RoundedCornerShape(12.dp))
                            .focusRing(RoundedCornerShape(12.dp))
                            .clickable { onSelect(cat) }
                            .padding(horizontal = 14.dp, vertical = 9.dp)
                    ) {
                        val label = if (cat == Category.All) cat.label else "${cat.label} · ${counts[cat] ?: 0}"
                        Text(label, color = if (active) Sm.accent else Sm.muted, fontFamily = Onest,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium, fontSize = 13.sp)
                    }
                }
            }
            Spacer(Modifier.width(10.dp))
            RefreshButton(loading = loading, onClick = onRefresh)
        }
        if (status.isNotBlank()) {
            val color by animateColorAsState(
                if (kind == StatusKind.Error) Sm.bad else Sm.muted, label = "status"
            )
            Text(status, color = color, fontFamily = Onest, fontSize = 13.sp, lineHeight = 18.sp, modifier = Modifier.padding(top = 8.dp))
        }
    }
}

@Composable
internal fun RefreshButton(loading: Boolean, onClick: () -> Unit) {
    val src = remember { MutableInteractionSource() }
    val pressed by src.collectIsPressedAsState()
    val rot = remember { Animatable(0f) }
    LaunchedEffect(loading) {
        if (loading) {
            while (true) rot.animateTo(rot.value + 360f, tween(900, easing = androidx.compose.animation.core.LinearEasing))
        } else if (rot.value != 0f) {
            val end = kotlin.math.ceil(rot.value / 360f) * 360f
            rot.animateTo(end, tween(520, easing = Sm.ease))
            rot.snapTo(0f)
        }
    }
    val scale by animateFloatAsState(if (pressed) 0.94f else 1f, tween(180, easing = Sm.ease))
    Box(
        Modifier.graphicsLayer { scaleX = scale; scaleY = scale }.size(42.dp)
            .glass(RoundedCornerShape(12.dp), loading)
            .focusRing(RoundedCornerShape(12.dp))
            .clickable(interactionSource = src, indication = null, enabled = !loading, onClick = onClick),
        contentAlignment = Alignment.Center
    ) {
        RefreshIcon(Modifier.graphicsLayer { rotationZ = rot.value }, color = if (loading) Color(0xFF60A5FA) else Color.White, size = 16.dp)
    }
}

@Composable
fun SearchField(value: String, onValue: (String) -> Unit, placeholder: String, password: Boolean = false, onDone: (() -> Unit)? = null) {
    val focus = LocalFocusManager.current
    val tv = Tv.isTv(LocalContext.current)
    val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
    var focused by remember { mutableStateOf(false) }
    val border by animateColorAsState(if (focused) Sm.accentEdge else Sm.glassEdge, label = "border")
    BasicTextField(
        value = value, onValueChange = onValue, singleLine = true,
        textStyle = TextStyle(color = Sm.text, fontFamily = Onest, fontSize = 15.sp),
        cursorBrush = SolidColor(Color.White),
        visualTransformation = if (password) androidx.compose.ui.text.input.PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
        keyboardOptions = KeyboardOptions(
            imeAction = if (onDone != null) ImeAction.Go else ImeAction.Search,
            keyboardType = if (password) androidx.compose.ui.text.input.KeyboardType.Password else androidx.compose.ui.text.input.KeyboardType.Text,
            showKeyboardOnFocus = if (tv) false else null
        ),
        keyboardActions = androidx.compose.foundation.text.KeyboardActions(onAny = {
            // TV: focus stays on the field (cleared, the remote had nothing to move from), only the keyboard goes
            if (tv) keyboard?.hide() else focus.clearFocus()
            onDone?.invoke()
        }),
        modifier = Modifier.fillMaxWidth()
            .onFocusChanged {
                focused = it.isFocused
                // TV: the remote only walks over the field; the keyboard comes up on OK (below), not on the focus itself
                if (tv && it.isFocused) keyboard?.hide()
            }
            .onPreviewKeyEvent { ev ->
                if (tv && ev.type == androidx.compose.ui.input.key.KeyEventType.KeyUp &&
                    (ev.key == androidx.compose.ui.input.key.Key.DirectionCenter || ev.key == androidx.compose.ui.input.key.Key.Enter ||
                        ev.key == androidx.compose.ui.input.key.Key.NumPadEnter)) keyboard?.show()
                false
            }
            .clip(RoundedCornerShape(12.dp)).background(Sm.glassSide)
            .border(if (focused && tv) 2.5.dp else 1.dp, border, RoundedCornerShape(12.dp)),
        decorationBox = { inner ->
            Row(Modifier.padding(horizontal = 14.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                SearchIcon(modifier = Modifier.padding(end = 10.dp), color = Color(0xFF8E96A8), size = 16.dp)
                Box(Modifier.weight(1f)) {
                    if (value.isEmpty()) Text(placeholder, color = Sm.muted, fontFamily = Onest, fontSize = 14.5.sp)
                    inner()
                }
            }
        }
    )
}

@Composable
fun LampButton(text: String, enabled: Boolean = true, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val scale by animateFloatAsState(if (pressed && enabled) 0.96f else 1f, tween(180, easing = Sm.ease), label = "press")
    val bg by animateColorAsState(if (enabled) Sm.accent else Sm.accent.copy(alpha = 0.5f), tween(200))
    val edge by animateColorAsState(if (enabled) Sm.accentEdge else Color.Transparent, tween(240))
    Box(
        modifier.graphicsLayer { scaleX = scale; scaleY = scale; alpha = if (enabled) 1f else 0.55f }
            .shadow(10.dp, RoundedCornerShape(12.dp), ambientColor = Sm.accent, spotColor = Sm.accent)
            .clip(RoundedCornerShape(12.dp)).background(bg).border(1.dp, edge, RoundedCornerShape(12.dp))
            .focusRing(RoundedCornerShape(12.dp), color = Color.White)
            .clickable(interactionSource = source, indication = null, enabled = enabled, onClick = onClick)
            .heightIn(min = 40.dp).padding(horizontal = 16.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center
    ) { Text(text, color = Sm.accentInk, fontFamily = Onest, fontWeight = FontWeight.SemiBold, fontSize = 13.5.sp) }
}

@Composable
fun OutlineButton(text: String, modifier: Modifier = Modifier, color: Color = Color.White, border: Color = Sm.glassEdge, onClick: () -> Unit) {
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val scale by animateFloatAsState(if (pressed) 0.965f else 1f, tween(180, easing = Sm.ease), label = "press")
    Box(
        modifier.graphicsLayer { scaleX = scale; scaleY = scale }
            .clip(RoundedCornerShape(12.dp)).background(Sm.glassFill).border(1.dp, border, RoundedCornerShape(12.dp))
            .focusRing(RoundedCornerShape(12.dp))
            .clickable(interactionSource = source, indication = null, onClick = onClick)
            .heightIn(min = 40.dp).padding(horizontal = 14.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center
    ) { Text(text, color = color, fontFamily = Onest, fontWeight = FontWeight.Medium, fontSize = 13.5.sp) }
}

// ---- tile ------------------------------------------------------------------------------------

@Composable
private fun PosterTile(
    item: LibraryItem, store: LibraryStore, onPlay: (PlayTarget) -> Unit, index: Int = 0,
    versions: List<LibraryItem> = emptyList(), modifier: Modifier = Modifier
) {
    val m = item.m
    val playable = item.playable
    val queries = item.posterQueries
    val isColl = isCollection(playable, m)
    var poster by remember(m.id, m.tid, queries, isColl) {
        mutableStateOf(
            store.cachedPoster(queries, m, collectionScope = isColl)
                ?: if (isColl) store.cachedCollectionFallbackPoster(item) else null
        )
    }
    LaunchedEffect(m.id, m.tid, queries, isColl) {
        val cachedOwn = store.cachedPoster(queries, m, collectionScope = isColl)
        if (cachedOwn != null) {
            poster = cachedOwn
            return@LaunchedEffect
        }
        if (isColl && poster == null) {
            poster = store.cachedCollectionFallbackPoster(item)
        }
        val own = store.poster(queries, m, collectionScope = isColl)
        if (own != null) {
            poster = own
        } else if (isColl) {
            store.collectionFallbackPoster(item)?.let { poster = it }
        }
    }

    val series = playable as? Playable.Series
    var seasonIdx by remember(m.id) { mutableStateOf(0) }
    var episodeIdx by remember(m.id) { mutableStateOf(0) }
    val watchVersion = store.watchVersion
    // Read off the main thread: a season of 50+ episodes is 50+ lookups, and a tile is composed as it scrolls in
    var last by remember(m.id) { mutableStateOf<Pair<MFile, WatchInfo>?>(null) }
    LaunchedEffect(m.id, watchVersion) {
        val (lw, savedEpisode) = withContext(Dispatchers.Default) { store.lastWatched(m) to store.lastEpisode(m.id) }
        last = lw
        if (series != null) {
            val saved = lw?.first?.path ?: savedEpisode
            series.seasons.forEachIndexed { si, s ->
                val ei = s.items.indexOfFirst { it.file.path == saved }
                if (ei >= 0) { seasonIdx = si; episodeIdx = ei }
            }
        }
    }

    val currentFile: MFile? = when (playable) {
        is Playable.Movie -> playable.file
        is Playable.Series -> (playable.seasons.getOrNull(seasonIdx) ?: playable.seasons.first()).let { s -> (s.items.getOrNull(episodeIdx) ?: s.items.first()).file }
        Playable.None -> null
    }
    var media by remember(m.id, currentFile?.path) { mutableStateOf(currentFile?.let { store.memoryMediaLine(m.id, it) }) }
    LaunchedEffect(m.id, currentFile?.path) {
        if (media != null || currentFile == null || !m.ready) return@LaunchedEffect
        media = withContext(Dispatchers.Default) { store.cachedMediaLine(m.id, currentFile) }
        if (media != null) return@LaunchedEffect
        // Asked from the server only for a tile that stays on screen: one that flew past while scrolling has left
        // the grid by then (this effect is cancelled), and each answer coming in mid-scroll redrew its tile
        delay(MEDIA_ASK_DELAY_MS)
        media = store.mediaLine(m.id, currentFile)
    }

    // Initial entrance animation is only for the first visible batch when the screen opens.
    // Tiles scrolling into view later appear without translation/delay to keep scrolling fluid.
    val shouldAnimate = remember(m.id) { index < 6 && !store.seen(m.id) }
    val appear = remember(m.id) { Animatable(if (shouldAnimate) 0f else 1f) }
    LaunchedEffect(m.id) {
        if (shouldAnimate && appear.value < 1f) {
            delay(index * 40L)
            appear.animateTo(1f, tween(460, easing = Sm.ease))
        }
        store.markSeen(m.id)
    }
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val scale by animateFloatAsState(if (pressed) 0.975f else 1f, tween(200, easing = Sm.ease), label = "tile")
    val canPlay = m.ready && playable !is Playable.None

    val visualPoster = remember(m.id, m.tid, queries, isColl, store.visualVersion, store.structuralVersion) {
        store.cachedPoster(queries, m, collectionScope = isColl)
            ?: if (isColl) store.cachedCollectionFallbackPoster(item) else null
    }
    val activePoster = visualPoster ?: poster

    Column(modifier.graphicsLayer {
        val a = appear.value
        scaleX = scale * (0.97f + 0.03f * a); scaleY = scaleX
        alpha = a; translationY = (1f - a) * 22.dp.toPx()
    }) {
        PosterArtwork(
            item = item,
            poster = activePoster,
            store = store,
            source = source,
            canPlay = canPlay,
            currentFile = currentFile,
            watchVersion = watchVersion,
            versions = versions,
            onPlay = {
                store.markCatalogInteracted()
                val target = if (series != null && !isCollection(series, m)) groupedSeriesTarget(item, store)
                else (store.preferredVersion(versions)?.let { versionTarget(it, store) })
                (target ?: currentFile?.let { targetFor(item, it) })?.let(onPlay)
            }
        )
        TileDetails(
            item = item,
            media = media,
            last = last,
            series = series,
            store = store
        )
    }
}

@Composable
private fun PosterArtwork(
    item: LibraryItem,
    poster: String?,
    store: LibraryStore,
    source: MutableInteractionSource,
    canPlay: Boolean,
    currentFile: MFile?,
    watchVersion: Int,
    versions: List<LibraryItem> = emptyList(),
    onPlay: () -> Unit
) {
    val context = LocalContext.current
    val m = item.m
    val baseTitle = remember(item, store.structuralVersion, store.visualVersion) { store.displayTitleOf(item) }
    var focused by remember { mutableStateOf(false) }
    val pressed by source.collectIsPressedAsState()

    Box(
        Modifier.fillMaxWidth().aspectRatio(2f / 3f)
            .clip(RoundedCornerShape(14.dp))
            .background(Sm.film)
            .border(1.dp, Sm.line, RoundedCornerShape(14.dp))
            .focusRing(RoundedCornerShape(14.dp), width = 3.dp)
            .onFocusChanged { focused = it.isFocused }
            .clickable(interactionSource = source, indication = null, enabled = canPlay, onClick = onPlay)
    ) {
        var shownPoster by remember(m.id) { mutableStateOf<String?>(null) }
        var failedUrl by remember(m.id, poster) { mutableStateOf(false) }
        val activeUrl = if (poster != null && !failedUrl) poster else shownPoster
        if (shownPoster != null && activeUrl != shownPoster) {
            AsyncImage(
                model = ImageRequest.Builder(context).data(shownPoster).memoryCacheKey(shownPoster).crossfade(false).build(),
                imageLoader = Posters.loader(context),
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize()
            )
        }
        if (activeUrl != null) {
            AsyncImage(
                model = ImageRequest.Builder(context).data(activeUrl).memoryCacheKey(activeUrl).crossfade(150).build(),
                imageLoader = Posters.loader(context),
                contentDescription = tr("library.poster_basetitle", "baseTitle" to baseTitle),
                contentScale = ContentScale.Crop,
                onSuccess = { shownPoster = activeUrl },
                onError = { if (activeUrl == poster) failedUrl = true },
                modifier = Modifier.fillMaxSize()
            )
        } else {
            Text(
                baseTitle, color = Color.White, fontFamily = Unbounded, fontWeight = FontWeight.Medium,
                fontSize = 14.sp, lineHeight = 18.sp, maxLines = 4, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.align(Alignment.BottomStart).padding(start = 14.dp, end = 14.dp, bottom = 52.dp)
            )
        }
        val group = versions.ifEmpty { listOf(item) }
        MineMark(group.any { it.m.mine }, Modifier.align(Alignment.TopStart).padding(8.dp)) { on -> store.setMine(m, on) }
        FavStar(group.any { it.m.favorite }, Modifier.align(Alignment.TopEnd).padding(8.dp)) { on -> group.map { store.setFavorite(it.m, on) }.firstOrNull { it != null } }
        val tags = remember(item.m.id, versions, store.tagsVersion) { collapseTags(group.flatMap { store.tagsOf(it) }) }
        if (tags.isNotEmpty()) {
            Column(Modifier.align(Alignment.TopEnd).padding(top = 46.dp, end = 8.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                for (t in tags) TagChip(t)
            }
        }

        val watch = remember(m.id, currentFile?.path, watchVersion) { currentFile?.let { store.watchInfo(watchKey(m.id, it)) } }
        if (watch != null && watch.fraction > 0.01f) {
            Box(Modifier.align(Alignment.BottomStart).fillMaxWidth().height(4.dp).background(Color(0x66000000))) {
                Box(Modifier.fillMaxWidth(if (watch.watched) 1f else watch.fraction).height(4.dp).background(Sm.accent))
            }
        }
        val releaseBadge = remember(item, versions, store.items, store.structuralVersion) {
            val versionCount = if (item.playable is Playable.Series && !isCollection(item.playable, m)) {
                seriesSeasons(store.versionsOf(m.id)).maxOfOrNull { it.sources.size } ?: 0
            } else {
                versions.size
            }
            if (versionCount > 1) versionsWord(versionCount) else null
        }
        if (releaseBadge != null) {
            Text(
                releaseBadge, color = Color.White, fontFamily = Onest, fontWeight = FontWeight.Medium, fontSize = 11.sp,
                modifier = Modifier.align(Alignment.BottomStart).padding(start = 10.dp, bottom = 16.dp)
                    .clip(RoundedCornerShape(10.dp)).background(Color(0x99000000))
                    .border(1.dp, Color(0x33FFFFFF), RoundedCornerShape(10.dp)).padding(horizontal = 8.dp, vertical = 3.dp)
            )
        }
        if (canPlay && (focused || pressed)) {
            Box(
                Modifier.align(Alignment.Center).padding(bottom = 20.dp).size(50.dp)
                    .clip(CircleShape).background(Sm.scrim)
                    .border(1.dp, Color(0x40FFFFFF), CircleShape),
                contentAlignment = Alignment.Center
            ) { Text("▶", color = Color.White, fontSize = 20.sp, modifier = Modifier.padding(start = 3.dp)) }
        }
    }
}

@Composable
private fun TileDetails(
    item: LibraryItem,
    media: String?,
    last: Pair<MFile, WatchInfo>?,
    series: Playable.Series?,
    store: LibraryStore
) {
    val m = item.m
    val playable = item.playable
    val displayTitle = remember(item, store.structuralVersion, store.visualVersion) { store.displayTitleOf(item) }
    Column(Modifier.padding(start = 2.dp, end = 2.dp, top = 8.dp)) {
        // As on the PC: the plain title (the AI's one once accepted, else TMDB's Russian one), not the release name with its tags
        Text(displayTitle, color = Sm.text, fontFamily = Onest, fontWeight = FontWeight.SemiBold, fontSize = 13.5.sp, lineHeight = 18.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        val meta = listOf(itemYear(item), itemTypeLabel(item), formatBytes(m.size)).filter { it.isNotBlank() }.joinToString(" · ")
        Text(meta, color = Sm.muted, fontFamily = Onest, fontSize = 12.sp, modifier = Modifier.padding(top = 2.dp))
        if (m.ready && media != null) {
            val specs = remember(item, media, store.tagsVersion) { itemSpecs(item, media, store.serverProfiles[item.m.id]) }
            Text(specs.first, color = Color(0xFFB0B7C6), fontFamily = Onest, fontSize = 11.5.sp, modifier = Modifier.padding(top = 2.dp))
        }
        val lastNow = last
        if (m.ready && lastNow != null) {
            val (lf, lw) = lastNow
            val isColl = isCollection(playable, m)
            val ep = series?.seasons?.firstNotNullOfOrNull { s ->
                val idx = s.items.indexOfFirst { it.file.path == lf.path }
                if (idx < 0) null
                else if (isColl) tr("library.film_p", "p" to (idx + 1))
                else (if (s.season == 0) tr("library.spec") else "S" + s.season.toString().padStart(2, '0')) + "E" + s.items[idx].episode.toString().padStart(2, '0')
            }
            val text = when {
                lw.watched && ep != null -> tr("library.prosmotreno_do_ep", "ep" to ep)
                lw.watched -> tr("library.prosmotreno")
                ep != null -> tr("library.prodolzhit_ep_p", "ep" to ep, "p" to formatClock(lw.pos))
                else -> tr("library.prodolzhit_s_p", "p" to formatClock(lw.pos))
            }
            Text(text, color = Color(0xFF60A5FA), fontFamily = Onest, fontWeight = FontWeight.SemiBold, fontSize = 12.sp, modifier = Modifier.padding(top = 3.dp))
        }
        // season and episode are picked in the play sheet, not under the poster
        if (m.canRemove) RemoveButton(downloading = m.downloading) { store.remove(m) }
    }
}

@Composable
private fun SelectChip(label: String, options: List<String>, onPick: (Int) -> Unit, modifier: Modifier = Modifier) {
    var open by remember { mutableStateOf(false) }
    Box(modifier) {
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Sm.glassFill)
                .border(1.dp, Sm.glassEdge, RoundedCornerShape(10.dp)).focusRing(RoundedCornerShape(10.dp)).clickable { open = true }
                .heightIn(min = 36.dp).padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(label, color = Sm.text, fontFamily = Onest, fontWeight = FontWeight.Medium, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            Text("▾", color = Sm.muted, fontSize = 12.sp)
        }
        if (open) {
            DropdownMenu(
                expanded = true, onDismissRequest = { open = false },
                modifier = Modifier.background(Sm.sheet).border(1.dp, Sm.sheetEdge, RoundedCornerShape(10.dp)).heightIn(max = 360.dp)
            ) {
                options.forEachIndexed { i, o ->
                    DropdownMenuItem(
                        text = { Text(o, color = Sm.text, fontFamily = Onest, fontSize = 14.sp) },
                        onClick = { open = false; onPick(i) }
                    )
                }
            }
        }
    }
}

/** Two-tap confirm, like on the website: the first tap arms the button for 4 s. */
@Composable
internal fun RemoveButton(downloading: Boolean, onConfirm: suspend () -> String?) {
    val scope = rememberCoroutineScope()
    var armed by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(armed) { if (armed) { delay(4000); armed = false } }
    LaunchedEffect(error) { if (error != null) { delay(4000); error = null } }
    val label = when {
        error != null -> tr("add.oshibka_p", "p" to error!!.take(60))
        busy -> if (downloading) tr("library.otmena") else tr("library.udalenie")
        armed -> tr("library.tochno_nazhmite_esche_raz")
        downloading -> tr("library.otmenit")
        else -> tr("library.udalit")
    }
    val bg by animateColorAsState(if (armed) Color(0xFFFF4D4D) else if (downloading) Color(0x1AFFB86B) else Color(0x1AFF6B6B), label = "rmbg")
    val fg = if (armed) Color.White else if (downloading) Sm.warn else Color(0xFFFFB3B3)
    val br = if (armed) Color(0xFFFF4D4D) else if (downloading) Color(0x66FFB86B) else Color(0x66FF6B6B)
    Box(
        Modifier.padding(top = 8.dp).clip(RoundedCornerShape(8.dp)).background(bg).border(BorderStroke(1.dp, br), RoundedCornerShape(8.dp))
            .focusRing(RoundedCornerShape(8.dp))
            .clickable(enabled = !busy) {
                if (!armed) { armed = true; error = null }
                else {
                    armed = false; busy = true
                    scope.launch { val err = onConfirm(); busy = false; error = err }
                }
            }
            .heightIn(min = 30.dp).padding(horizontal = 10.dp, vertical = 6.dp),
        contentAlignment = Alignment.CenterStart
    ) { Text(label, color = fg, fontFamily = Onest, fontWeight = FontWeight.Medium, fontSize = 12.sp) }
}

private fun formatClock(ms: Long): String {
    val t = (ms / 1000).coerceAtLeast(0)
    val h = t / 3600; val mm = (t % 3600) / 60; val ss = t % 60
    return if (h > 0) "%d:%02d:%02d".format(h, mm, ss) else "%02d:%02d".format(mm, ss)
}

/** «Мои фильмы» bookmark in the poster's corner (blue when the film is in the list, pops when toggled). */
@Composable
private fun MineMark(on: Boolean, modifier: Modifier, onToggle: suspend (Boolean) -> String?) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    val pop = remember { Animatable(1f) }
    val bg by animateColorAsState(if (on) Color(0x99000000) else Color(0x55000000), tween(220), label = "minebg")
    Box(
        modifier.graphicsLayer { scaleX = pop.value; scaleY = pop.value }.size(34.dp).clip(CircleShape).background(bg)
            .border(1.dp, if (on) Color(0x33FFFFFF) else Color(0x22FFFFFF), CircleShape)
            .focusRing(CircleShape, color = Color.White)
            .clickable(enabled = !busy, interactionSource = remember { MutableInteractionSource() }, indication = null) {
                busy = true
                scope.launch {
                    launch { pop.animateTo(1.25f, tween(130)); pop.animateTo(1f, tween(220, easing = Sm.ease)) }
                    onToggle(!on); busy = false
                }
            },
        contentAlignment = Alignment.Center
    ) { BookmarkIcon(filled = on, color = if (on) Color(0xFF7FB2FF) else Color.White, size = 16.dp) }
}

@Composable
private fun EmptyMine() {
    Column(Modifier.fillMaxWidth().padding(vertical = 48.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        BookmarkIcon(filled = false, color = Sm.muted, size = 40.dp)
        Text(tr("library.izbrannoe_pusto"), color = Color.White, fontFamily = Onest, fontWeight = FontWeight.SemiBold, fontSize = 16.sp,
            modifier = Modifier.padding(top = 14.dp))
        Text(tr("library.izbrannoe_pusto_podskazka"), color = Sm.muted, fontFamily = Onest, fontSize = 13.5.sp, lineHeight = 19.sp,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center, modifier = Modifier.padding(top = 4.dp, start = 12.dp, end = 12.dp))
    }
}

/** Favourite heart in the poster's corner (touch: always visible; pink when on, pops when toggled). */
@Composable
private fun FavStar(on: Boolean, modifier: Modifier, onToggle: suspend (Boolean) -> String?) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    val pop = remember { Animatable(1f) }
    val bg by animateColorAsState(if (on) Color(0x99000000) else Color(0x55000000), tween(220), label = "favbg")
    Box(
        modifier.graphicsLayer { scaleX = pop.value; scaleY = pop.value }.size(34.dp).clip(CircleShape).background(bg)
            .border(1.dp, if (on) Color(0x33FFFFFF) else Color(0x22FFFFFF), CircleShape)
            .focusRing(CircleShape, color = Color.White)
            .clickable(enabled = !busy, interactionSource = remember { MutableInteractionSource() }, indication = null) {
                busy = true
                scope.launch {
                    launch { pop.animateTo(1.25f, tween(130)); pop.animateTo(1f, tween(220, easing = Sm.ease)) }
                    onToggle(!on); busy = false
                }
            },
        contentAlignment = Alignment.Center
    ) { HeartIcon(filled = on, color = if (on) Color(0xFFFF6B8A) else Color.White, size = 16.dp) }
}
