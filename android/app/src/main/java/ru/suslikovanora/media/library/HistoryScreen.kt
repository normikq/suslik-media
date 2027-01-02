package ru.suslikovanora.media.library

import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import ru.suslikovanora.media.core.LibraryItem
import ru.suslikovanora.media.core.Playable
import ru.suslikovanora.media.core.sync.WatchSync
import ru.suslikovanora.media.net.Api
import ru.suslikovanora.media.tr
import ru.suslikovanora.media.ui.Chip
import ru.suslikovanora.media.ui.Sm
import ru.suslikovanora.media.ui.focusRing
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

internal fun JSONObject.stringOrNull(key: String) = if (isNull(key)) null else optString(key).takeIf { it.isNotBlank() }
internal fun JSONObject.objects(key: String): List<JSONObject> = optJSONArray(key)?.let { array ->
    (0 until array.length()).mapNotNull(array::optJSONObject)
}.orEmpty()
internal fun JSONObject.years(): List<Int> = optJSONArray("years")?.let { array ->
    (0 until array.length()).map { array.optInt(it) }.filter { it in 1000..9999 }.distinct()
}.orEmpty()

internal data class HistoryEntry(
    val id: String, val title: String, val poster: String?, val lastWatched: Long,
    val progress: Float, val completed: Boolean, val rewatching: Boolean, val movieRewatch: Boolean,
    val season: Int?, val episode: Int?,
    val magnet: Long, val path: String?, val releaseYear: Int, val rating: Int
) {
    companion object {
        fun parse(json: JSONObject): HistoryEntry? {
            val id = json.stringOrNull("tid") ?: return null
            val kind = json.stringOrNull("kind")
            val season = if (json.isNull("s")) null else json.optInt("s", -1).takeIf { it >= 0 }
            val episode = if (json.isNull("e")) null else json.optInt("e", -1).takeIf { it >= 0 }
            val rawCompleted = json.optBoolean("completed", false)
            val rewatching = json.optBoolean("rewatching", false)
            val isMovie = episode == null && (kind == null || kind == "movie")
            val movieRewatch = isMovie && rawCompleted && rewatching
            val currentCompleted = if (json.isNull("currentCompleted")) null else json.optBoolean("currentCompleted")
            val completed = movieRewatch || (currentCompleted ?: (rawCompleted && !rewatching))
            return HistoryEntry(
                id, json.stringOrNull("title") ?: id,
                json.stringOrNull("poster")?.takeIf { it.startsWith("/api/poster/img/") },
                json.optLong("lastWatchedAt"), json.optDouble("progress", 0.0).toFloat().coerceIn(0f, 1f),
                completed, rewatching, movieRewatch, season, episode,
                json.optLong("magnetId").takeIf { json.optBoolean("inLibrary") } ?: 0L,
                json.stringOrNull("targetPath"), json.optInt("year"), json.optInt("myRating")
            )
        }
    }

    fun target(store: LibraryStore): PlayTarget? {
        val item = store.items.firstOrNull { it.m.id == magnet && it.m.ready } ?: return null
        val alternatives = if (episode == null) emptyList() else store.versionsOf(magnet).filter { it.m.id != magnet }
        return historyReleaseTarget(item, alternatives, season, episode, path) ?: versionTarget(item, store)
    }
}

internal fun historyReleaseTarget(
    item: LibraryItem, alternatives: List<LibraryItem>, season: Int?, episode: Int?, path: String?
): PlayTarget? {
    if (episode != null) {
        val matches = (listOf(item) + alternatives).asSequence().filter { it.m.ready }.flatMap { release ->
            val series = release.playable as? Playable.Series
            series?.seasons.orEmpty().asSequence()
                .filter { it.season == (season ?: 1) }
                .flatMap { it.items.asSequence() }
                .filter { it.episode == episode }
                .map { release to it.file }
        }.toList()
        val match = matches.firstOrNull { it.second.path == path } ?: matches.firstOrNull()
        if (match != null) return targetFor(match.first, match.second)
    }
    // The server can return a fallback path from another season or episode.
    return item.m.files.firstOrNull { it.path == path }?.let { targetFor(item, it) }
}

internal data class HistoryPages(
    val items: List<JSONObject>, val offset: Int, val hasMore: Boolean, val years: List<Int>
)

internal suspend fun loadHistoryPages(
    start: Int, minimum: Int, fetch: suspend (offset: Int, limit: Int) -> JSONObject
): HistoryPages {
    val items = mutableListOf<JSONObject>()
    var offset = start
    var hasMore: Boolean
    var years: List<Int>
    do {
        val response = fetch(offset, (minimum - offset).coerceIn(1, 100))
        val page = response.objects("items")
        items.addAll(page)
        offset += page.size
        hasMore = page.isNotEmpty() && response.optBoolean("hasMore")
        years = response.years()
    } while (hasMore && offset < minimum)
    return HistoryPages(items, offset, hasMore, years)
}

private enum class HistoryFilter(val value: String, val label: String) {
    All("all", "history.all"),
    InProgress("in_progress", "history.inProgress"),
    Completed("completed", "history.completed")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun HistoryScreen(
    store: LibraryStore, list: LazyListState, onOpen: (PlayTarget) -> Unit, onRecap: (() -> Unit)?
) {
    val user = store.profile?.id
    val scope = rememberCoroutineScope()
    var query by rememberSaveable(user) { mutableStateOf("") }
    var filter by rememberSaveable(user) { mutableStateOf(HistoryFilter.All) }
    var year by rememberSaveable(user) { mutableIntStateOf(0) }
    var entries by remember(user) { mutableStateOf(emptyList<HistoryEntry>()) }
    var years by remember(user) { mutableStateOf(emptyList<Int>()) }
    var offset by remember(user) { mutableIntStateOf(0) }
    var hasMore by remember(user) { mutableStateOf(false) }
    var loading by remember(user) { mutableStateOf(true) }
    var error by remember(user) { mutableStateOf<String?>(null) }
    var reload by remember(user) { mutableIntStateOf(0) }
    var more by remember(user) { mutableIntStateOf(0) }
    var append by remember(user) { mutableStateOf(false) }
    var deleting by remember(user) { mutableStateOf(false) }
    var removal by remember(user) { mutableStateOf<String?>(null) }
    val revision by CloudSync.historyChanges.collectAsState()
    val eligible = WatchSync.eligible(user)

    LaunchedEffect(user, filter, query, year, reload, revision, more) {
        if (!eligible) return@LaunchedEffect
        val nextOffset = if (append) offset else 0
        val minimum = if (nextOffset == 0) offset.coerceAtLeast(30) else nextOffset + 30
        append = false
        loading = true
        error = null
        try {
            if (nextOffset == 0) delay(250)
            val yearParam = if (year > 0) "&year=$year" else ""
            val url = "/api/history?filter=${filter.value}&q=${Uri.encode(query.trim())}$yearParam"
            val pages = loadHistoryPages(nextOffset, minimum) { start, limit ->
                Api.get("$url&offset=$start&limit=$limit")
            }
            val items = pages.items.mapNotNull(HistoryEntry::parse)
            entries = (if (nextOffset == 0) items else entries + items).distinctBy { it.id }
            offset = pages.offset
            hasMore = pages.hasMore
            years = pages.years
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = Api.describe(e)
        } finally {
            loading = false
        }
    }

    fun reset() {
        entries = emptyList()
        offset = 0
        hasMore = false
        append = false
        loading = true
        scope.launch { list.scrollToItem(0) }
    }

    val grouped = remember(entries) { entries.groupBy { historyPeriod(it.lastWatched) } }
    LazyColumn(
        state = list,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        item { HeaderSlot() }
        item {
            Panel {
                Text(tr("history.title"), style = MaterialTheme.typography.titleLarge)
                Spacer(Modifier.height(6.dp))
                Text(tr(if (eligible) "history.subtitle" else "history.discord"), color = Sm.muted)
                if (onRecap != null) {
                    Spacer(Modifier.height(12.dp))
                    LampButton(tr("recap.entry"), onClick = onRecap)
                }
                if (eligible) {
                    Spacer(Modifier.height(14.dp))
                    SearchField(query, { query = it; reset() }, tr("history.search"))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        HistoryFilter.entries.forEach { option ->
                            Chip(label = tr(option.label), on = filter == option) {
                                if (filter != option) { filter = option; reset() }
                            }
                        }
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (years.isNotEmpty() || year > 0) YearPicker(years, year, allowAll = true) { selected ->
                            if (year != selected) { year = selected; reset() }
                        }
                        OutlineButton(tr("history.refresh")) { reload++ }
                        if (entries.isNotEmpty()) OutlineButton(tr("history.clear")) { removal = "" }
                    }
                }
            }
        }
        if (eligible) {
            grouped.forEach { (period, rows) ->
                item(key = "period:$period") {
                    Text(period, color = Sm.muted, style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 8.dp))
                }
                items(rows, key = { it.id }) { row ->
                    val target = remember(row, store.items, store.posterVersion) { row.target(store) }
                    HistoryRow(row, target?.let { { onOpen(it) } }) { removal = row.id }
                }
            }
            item {
                when {
                    loading || deleting -> CircularProgressIndicator(Modifier.padding(8.dp).size(28.dp))
                    error != null -> Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(error.orEmpty(), color = Sm.bad)
                        OutlineButton(tr("recap.retry")) { reload++ }
                    }
                    entries.isEmpty() -> Text(tr("history.empty"), color = Sm.muted)
                    hasMore -> OutlineButton(tr("history.more")) { append = true; more++ }
                }
            }
        }
    }
    removal?.let { id ->
        AlertDialog(
            onDismissRequest = { removal = null },
            title = { Text(tr(if (id.isEmpty()) "history.clear" else "history.remove")) },
            text = { Text(tr(if (id.isEmpty()) "history.confirmClear" else "history.confirmRemove")) },
            dismissButton = {
                TextButton(onClick = { removal = null }, modifier = Modifier.focusRing(RoundedCornerShape(20.dp))) {
                    Text(tr("recap.cancel"))
                }
            },
            confirmButton = {
                TextButton(enabled = !deleting, modifier = Modifier.focusRing(RoundedCornerShape(20.dp)), onClick = {
                    removal = null
                    deleting = true
                    scope.launch {
                        try {
                            Api.delete(if (id.isEmpty()) "/api/history" else "/api/history/${Uri.encode(id)}")
                            if (id.isEmpty()) reset() else entries = entries.filterNot { it.id == id }
                            reload++
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = Api.describe(e)
                        } finally {
                            deleting = false
                        }
                    }
                }) { Text(tr("recap.confirm")) }
            }
        )
    }
}

@Composable
internal fun YearPicker(years: List<Int>, value: Int, allowAll: Boolean = false, onSelect: (Int) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        OutlineButton(if (value == 0) tr("history.allYears") else value.toString()) { open = true }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            (if (allowAll) listOf(0) + years else years).forEach { year ->
                DropdownMenuItem(
                    text = { Text(if (year == 0) tr("history.allYears") else year.toString()) },
                    modifier = Modifier.focusRing(RoundedCornerShape(8.dp)),
                    onClick = {
                        open = false
                        onSelect(year)
                    }
                )
            }
        }
    }
}

@Composable
private fun HistoryRow(entry: HistoryEntry, onOpen: (() -> Unit)?, onRemove: () -> Unit) {
    val context = LocalContext.current
    Panel(Modifier.fillMaxWidth()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Row(
                Modifier.weight(1f).then(
                    if (onOpen == null) Modifier else Modifier.focusRing(RoundedCornerShape(10.dp)).clickable(onClick = onOpen)
                ),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Box(Modifier.size(48.dp, 68.dp).clip(RoundedCornerShape(8.dp)).background(Sm.film)) {
                    entry.poster?.let {
                        AsyncImage(Api.BASE + it, null, Posters.loader(context), Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                    }
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(entry.title, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    val details = listOfNotNull(
                        entry.releaseYear.takeIf { it > 0 }?.toString(),
                        entry.episode?.let { tr("history.episode", "s" to (entry.season ?: 1), "e" to it) },
                        entry.rating.takeIf { it > 0 }?.let { "★ $it" },
                        tr(if (entry.completed) "history.completed" else "history.inProgress"),
                        tr("history.rewatching").takeIf { entry.movieRewatch }
                    )
                    Text(details.joinToString(" · "), color = Sm.muted, style = MaterialTheme.typography.bodySmall)
                    if ((!entry.completed || entry.movieRewatch) && entry.progress > 0f) {
                        LinearProgressIndicator(progress = { entry.progress }, modifier = Modifier.fillMaxWidth(),
                            color = Sm.accent, trackColor = Sm.line2)
                    }
                    if (onOpen == null) Text(tr("history.unavailable"), color = Sm.muted, style = MaterialTheme.typography.bodySmall)
                }
            }
            IconButton(onClick = onRemove, modifier = Modifier.focusRing(RoundedCornerShape(12.dp))) {
                androidx.compose.material3.Icon(
                    painter = androidx.compose.ui.res.painterResource(ru.suslikovanora.media.R.drawable.ic_history_remove),
                    contentDescription = tr("history.remove"), tint = Sm.muted
                )
            }
        }
    }
}

private fun historyPeriod(timestamp: Long): String {
    if (timestamp <= 0L) return tr("history.earlier")
    val today = Calendar.getInstance().apply {
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
    }
    val yesterday = (today.clone() as Calendar).apply { add(Calendar.DATE, -1) }
    val monday = (today.clone() as Calendar).apply { add(Calendar.DATE, -(get(Calendar.DAY_OF_WEEK) + 5) % 7) }
    return when {
        timestamp >= today.timeInMillis -> tr("history.today")
        timestamp >= yesterday.timeInMillis -> tr("history.yesterday")
        timestamp >= monday.timeInMillis -> tr("history.thisWeek")
        else -> {
            val date = Calendar.getInstance().apply { timeInMillis = timestamp }
            val format = if (date.get(Calendar.YEAR) == today.get(Calendar.YEAR)) "LLLL" else "LLLL yyyy"
            val russian = Locale.forLanguageTag("ru")
            SimpleDateFormat(format, russian).format(Date(timestamp)).replaceFirstChar { it.titlecase(russian) }
        }
    }
}
