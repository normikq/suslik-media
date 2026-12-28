package ru.suslikovanora.media.library

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.text.TextPaint
import android.text.TextUtils
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.res.ResourcesCompat
import coil.compose.AsyncImage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import ru.suslikovanora.media.R
import ru.suslikovanora.media.Tv
import ru.suslikovanora.media.net.Api
import ru.suslikovanora.media.tr
import ru.suslikovanora.media.ui.Sm
import ru.suslikovanora.media.ui.ambientBackdrop
import ru.suslikovanora.media.ui.focusRing
import ru.suslikovanora.media.ui.glassSheet
import ru.suslikovanora.media.ui.rememberTvStartFocus
import java.io.ByteArrayOutputStream
import java.text.NumberFormat
import java.util.Locale
import kotlin.math.roundToInt

internal data class RecapAccess(
    val enabled: Boolean = false, val open: Boolean = false, val optOut: Boolean = false,
    val shareChannel: Boolean = false, val shareVoice: Boolean = false
) {
    val available get() = enabled && open

    companion object {
        fun parse(json: JSONObject): RecapAccess {
            val targets = json.optJSONObject("recap_share_targets")
            return RecapAccess(
                json.optBoolean("recap_enabled"), json.optBoolean("recap_window_open"),
                json.optJSONObject("user")?.optBoolean("recap_opt_out") == true,
                targets?.optBoolean("channel") == true || (targets == null && json.optBoolean("recap_share_enabled")),
                targets?.optBoolean("voice") == true
            )
        }
    }
}

private val recapPages = listOf("recap.totals", "recap.taste", "recap.togetherTitle", "recap.archetype")
private val recapGold = Color(0xFFFFC56B)

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun RecapScreen(store: LibraryStore, onClose: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var years by remember { mutableStateOf<List<Int>?>(null) }
    var year by rememberSaveable { mutableIntStateOf(0) }
    var page by rememberSaveable { mutableIntStateOf(0) }
    var data by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    var exportYear by rememberSaveable { mutableIntStateOf(0) }
    var exporting by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<String?>(null) }
    var confirmShare by remember { mutableStateOf<Boolean?>(null) }
    val access = store.recap

    LaunchedEffect(reload) {
        error = null
        years = null
        try {
            val list = Api.get("/api/recap/years").years().sortedDescending()
            if (year !in list) year = list.firstOrNull() ?: 0
            years = list
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = Api.describe(e)
        }
    }
    LaunchedEffect(year, years) {
        data = null
        if (year == 0 || years?.contains(year) != true) return@LaunchedEffect
        error = null
        notice = null
        try {
            data = Api.get("/api/recap?year=$year")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = Api.describe(e)
        }
    }

    fun export(action: suspend (ByteArray) -> Unit, selected: Int, success: String) {
        if (exporting || selected == 0) return
        val name = store.profile?.name.orEmpty()
        val snapshot = data?.takeIf { it.optInt("year") == selected }
        exporting = true
        notice = null
        scope.launch {
            try {
                val story = snapshot ?: Api.get("/api/recap?year=$selected")
                val bytes = withContext(Dispatchers.Default) { recapPng(context, selected, story, name) }
                action(bytes)
                notice = tr(success)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                notice = Api.describe(e)
            } finally {
                exporting = false
            }
        }
    }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("image/png")) { uri ->
        val requestedYear = exportYear
        exportYear = 0
        if (uri != null) export({ bytes ->
            withContext(Dispatchers.IO) {
                val stream = context.contentResolver.openOutputStream(uri) ?: error(tr("recap.pngSaveError"))
                stream.use { it.write(bytes) }
            }
        }, requestedYear, "recap.pngSaved")
    }

    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        val closeFocus = rememberTvStartFocus()
        val tv = Tv.isTv(context)
        Column(
            Modifier.widthIn(max = 680.dp).fillMaxWidth().padding(12.dp).fillMaxHeight(0.94f)
                .glassSheet(RoundedCornerShape(24.dp)).ambientBackdrop().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(tr("recap.entry"), Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                if (!years.isNullOrEmpty()) YearPicker(years.orEmpty(), year) {
                    if (it != year) { data = null; year = it; page = 0 }
                }
                OutlineButton(tr("recap.close"), Modifier.focusRequester(closeFocus), onClick = onClose)
            }
            val story = data
            if (story == null) {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (error == null && years?.isEmpty() != true) CircularProgressIndicator(Modifier.size(28.dp))
                    Text(error ?: tr(if (years?.isEmpty() == true) "recap.empty" else "recap.loading"), color = Sm.muted)
                    if (error != null) OutlineButton(tr("recap.retry")) { reload++ }
                }
            } else {
                Text(tr(recapPages[page]), color = recapGold, style = MaterialTheme.typography.titleMedium)
                key(year, page) {
                    val scroll = rememberScrollState()
                    val dpad = if (tv && page < recapPages.lastIndex) recapDpadScroll(scroll) else Modifier
                    Column(
                        Modifier.weight(1f).fillMaxWidth().then(dpad).verticalScroll(scroll),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        when (page) {
                            0 -> Totals(story)
                            1 -> Taste(story)
                            2 -> Together(story)
                            3 -> {
                                TopTitles(story)
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (!exporting) {
                                        OutlineButton(tr("recap.download")) {
                                            try {
                                                exportYear = year
                                                save.launch("suslik-recap-$year.png")
                                            } catch (_: android.content.ActivityNotFoundException) {
                                                exportYear = 0
                                                notice = tr("recap.pngSaveError")
                                            }
                                        }
                                        if (access.shareChannel) OutlineButton(tr("recap.share")) { confirmShare = false }
                                        if (access.shareVoice) OutlineButton(tr("recap.shareVoice")) { confirmShare = true }
                                    }
                                }
                            }
                        }
                    }
                }
                if (exporting || notice != null) Text(notice ?: tr("recap.drawing"), color = Sm.muted)
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    TextButton(onClick = { page-- }, enabled = page > 0, modifier = Modifier.focusRing(RoundedCornerShape(20.dp))) {
                        Text(tr("recap.back"))
                    }
                    Text("${page + 1} / ${recapPages.size}", color = Sm.muted)
                    TextButton(onClick = { page++ }, enabled = page < recapPages.lastIndex, modifier = Modifier.focusRing(RoundedCornerShape(20.dp))) {
                        Text(tr("recap.forward"))
                    }
                }
            }
        }
    }
    confirmShare?.let { voice ->
        AlertDialog(
            onDismissRequest = { confirmShare = null },
            title = { Text(tr(if (voice) "recap.shareVoice" else "recap.share")) },
            text = { Text(tr("recap.confirmShare", "year" to year)) },
            dismissButton = { TextButton(onClick = { confirmShare = null }) { Text(tr("recap.cancel")) } },
            confirmButton = {
                TextButton(onClick = {
                    confirmShare = null
                    val mode = if (voice) "&mode=voice" else ""
                    val selected = year
                    export({ Api.postPng("/api/recap/share?year=$selected$mode", it) }, selected, "recap.sent")
                }) { Text(tr("recap.publish")) }
            }
        )
    }
}

@Composable
private fun recapDpadScroll(scroll: ScrollState): Modifier {
    val scope = rememberCoroutineScope()
    val step = with(LocalDensity.current) { 96.dp.toPx() }
    return Modifier.focusRing(RoundedCornerShape(12.dp)).onKeyEvent { event ->
        if (event.type != KeyEventType.KeyDown) return@onKeyEvent false
        val delta = when {
            event.key == Key.DirectionDown && scroll.canScrollForward -> step
            event.key == Key.DirectionUp && scroll.canScrollBackward -> -step
            else -> return@onKeyEvent false
        }
        scope.launch { scroll.scrollBy(delta) }
        true
    }.focusable(enabled = scroll.maxValue > 0)
}

@Composable
internal fun RecapPrivacy(store: LibraryStore) {
    val scope = rememberCoroutineScope()
    var confirm by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    val access = store.recap
    fun update(success: String, action: suspend () -> Unit) {
        busy = true
        message = null
        scope.launch {
            try {
                action()
                message = tr(success)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                message = Api.describe(e)
            } finally {
                busy = false
            }
        }
    }
    Spacer(Modifier.height(18.dp))
    Text(tr("recap.privacy"), style = MaterialTheme.typography.titleMedium)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(tr("recap.collect"), color = Sm.muted, modifier = Modifier.weight(1f))
        Switch(checked = !access.optOut, enabled = !busy, onCheckedChange = { collecting ->
            update("recap.saved") {
                val result = Api.post("/api/recap/opt-out", JSONObject().put("enabled", !collecting))
                store.setRecapOptOut(result.optBoolean("enabled", !collecting))
            }
        })
    }
    if (!busy) OutlineButton(tr("recap.delete")) { confirm = true }
    if (busy || message != null) Text(message ?: tr("recap.working"), color = Sm.muted)
    if (confirm) AlertDialog(
        onDismissRequest = { confirm = false },
        title = { Text(tr("recap.delete")) },
        text = { Text(tr("recap.confirmDelete")) },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text(tr("recap.cancel")) } },
        confirmButton = {
            TextButton(onClick = {
                confirm = false
                update("recap.deleted") { Api.delete("/api/recap/history") }
            }) { Text(tr("recap.confirm")) }
        }
    )
}

private fun recapNumber(value: Double): String = NumberFormat.getNumberInstance(Locale.forLanguageTag("ru")).apply {
    maximumFractionDigits = if (value < 10) 1 else 0
}.format(value)

private fun hours(value: Double) = tr("recap.hoursValue", "n" to recapNumber(value))

@Composable
private fun Totals(data: JSONObject) {
    RecapMetrics(listOf(
        hours(data.optDouble("totalHours", 0.0)) to tr("recap.watched"),
        data.optInt("movies").toString() to tr("recap.movies"),
        data.optInt("episodes").toString() to tr("recap.episodes"),
        data.optInt("streak").toString() to tr("recap.streak")
    ))
    RecapChart(data, "months", "recap.months", tr("recap.monthNames").split('|'))
    RecapShares(data, "devices", "recap.platforms", "device")
}

@Composable
private fun Taste(data: JSONObject) {
    RecapShares(data, "genres", "recap.genres")
    if (data.objects("genres").isEmpty()) Text(tr("recap.noGenres"), color = Sm.muted)
    RecapChart(data, "hours", "recap.rhythm", listOf("0:00", "6:00", "12:00", "18:00", "23:00"))
    RecapShares(data, "quality", "recap.quality", "quality")
    RecapShares(data, "audio", "recap.audio", "audio")
    Panel { ShareBar(tr("recap.subtitles"), data.optDouble("subtitleShare", 0.0)) }
}

@Composable
private fun Together(data: JSONObject) {
    if (data.optDouble("displayTogetherHours", 0.0) <= 0.0) {
        Panel {
            Text(tr("recap.solo"), style = MaterialTheme.typography.titleLarge)
            Text(tr("recap.soloText"), color = Sm.muted)
        }
    }
    RecapMetrics(listOf(
        hours(data.optDouble("displayTogetherHours", 0.0)) to tr("recap.together"),
        data.optInt("hostedRooms").toString() to tr("recap.rooms"),
        data.optInt("rouletteHits").toString() to tr("recap.roulette"),
        data.optInt("pollMatches").toString() to tr("recap.polls")
    ))
    val peers = data.objects("peers")
    if (peers.isNotEmpty()) Panel {
        Text(tr("recap.peers"), style = MaterialTheme.typography.titleMedium)
        peers.take(3).forEach {
            Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.SpaceBetween) {
                val name = if (it.stringOrNull("uid") == null) null else it.stringOrNull("name")
                Text(name ?: tr("recap.privatePeer"), Modifier.weight(1f))
                Text(hours(it.optDouble("watchedSec", 0.0) / 3600.0), color = Sm.muted)
            }
        }
    }
}

@Composable
private fun TopTitles(data: JSONObject) {
    val context = LocalContext.current
    val archetype = data.optJSONObject("archetype")
    Panel {
        Text(archetype?.optString("title").orEmpty(), style = MaterialTheme.typography.titleLarge, color = recapGold)
        archetype?.stringOrNull("caption")?.let { Text(it, color = Sm.muted, modifier = Modifier.padding(top = 6.dp)) }
    }
    Text(tr("recap.top"), style = MaterialTheme.typography.titleMedium)
    data.objects("topTitles").take(3).forEach { title ->
        Panel {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                val poster = title.stringOrNull("posterPath")?.removePrefix("/")
                    ?.takeIf { it.matches(Regex("[\\w.-]+\\.(jpg|jpeg|png|webp)", RegexOption.IGNORE_CASE)) }
                Box(Modifier.size(46.dp, 64.dp).clip(RoundedCornerShape(8.dp)).background(Sm.film)) {
                    if (poster != null) AsyncImage("${Api.BASE}/api/poster/img/w342/$poster", null,
                        Posters.loader(context), Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                }
                Column {
                    Text(title.optString("title"), maxLines = 2, overflow = TextOverflow.Ellipsis)
                    val meta = listOfNotNull(
                        hours(title.optDouble("watchedSec", 0.0) / 3600.0),
                        title.optInt("rewatchCount").takeIf { it > 0 }?.let { "${tr("recap.rewatch")} · $it" },
                        tr("recap.favorite").takeIf { title.optInt("isFavoriteYear") > 0 }
                    )
                    Text(meta.joinToString(" · "), color = Sm.muted, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}

@Composable
private fun RecapMetrics(metrics: List<Pair<String, String>>) {
    metrics.chunked(2).forEach { row ->
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            row.forEach { (value, label) ->
                Panel(Modifier.weight(1f)) {
                    Text(value, color = recapGold, style = MaterialTheme.typography.titleLarge)
                    Text(label, color = Sm.muted, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}

@Composable
private fun RecapChart(data: JSONObject, field: String, label: String, ticks: List<String>) {
    val values = remember(data, field) {
        data.optJSONArray(field)?.let { array -> (0 until array.length()).map { array.optDouble(it, 0.0) } }.orEmpty()
    }
    val peak = values.maxOrNull()?.takeIf { it > 0 } ?: return
    val peakIndex = values.indexOf(peak)
    val peakLabel = if (field == "months") ticks.getOrNull(peakIndex).orEmpty() else "$peakIndex:00"
    val chartDescription = "${tr(label)} · ${tr("recap.peak")} $peakLabel, ${hours(peak / 3600.0)}"
    Panel {
        Text(tr(label), style = MaterialTheme.typography.titleMedium)
        Canvas(Modifier.fillMaxWidth().height(100.dp).padding(top = 12.dp, bottom = 6.dp)
            .semantics { contentDescription = chartDescription }) {
            val step = size.width / values.size
            values.forEachIndexed { index, value ->
                val height = ((value / peak).toFloat() * size.height).coerceIn(2.dp.toPx(), size.height)
                drawRoundRect(
                    color = if (value == peak) recapGold else Sm.accent,
                    topLeft = Offset(step * (index + 0.15f), size.height - height),
                    size = Size(step * 0.7f, height), cornerRadius = CornerRadius(3.dp.toPx())
                )
            }
        }
        val compactTicks = if (ticks.size == 12) ticks.filterIndexed { index, _ -> index % 2 == 0 } else ticks
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            compactTicks.forEach { Text(it, color = Sm.muted, style = MaterialTheme.typography.bodySmall) }
        }
    }
}

@Composable
private fun RecapShares(data: JSONObject, field: String, label: String, translation: String? = null) {
    val rows = data.objects(field)
    if (rows.isEmpty()) return
    Panel {
        Text(tr(label), style = MaterialTheme.typography.titleMedium)
        rows.forEach { row ->
            val name = row.optString("key")
            val key = "recap.$translation.$name"
            ShareBar(if (translation == null) name else tr(key).takeUnless { it == key } ?: name, row.optDouble("share", 0.0))
        }
    }
}

@Composable
private fun ShareBar(label: String, amount: Double) {
    val share = amount.toFloat().coerceIn(0f, 1f)
    Row(Modifier.fillMaxWidth().padding(top = 10.dp, bottom = 5.dp), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(label, Modifier.weight(1f))
        Text("${(share * 100).roundToInt()}%", color = Sm.muted)
    }
    LinearProgressIndicator(progress = { share }, modifier = Modifier.fillMaxWidth(), color = Sm.accent, trackColor = Sm.line2)
}

private fun recapPng(context: android.content.Context, year: Int, data: JSONObject, name: String): ByteArray {
    val image = Bitmap.createBitmap(900, 1200, Bitmap.Config.ARGB_8888)
    try {
        val canvas = AndroidCanvas(image)
        canvas.drawColor(Sm.backdrop.toArgb())
        val paint = TextPaint(Paint.ANTI_ALIAS_FLAG)
        val onest = ResourcesCompat.getFont(context, R.font.onest_semibold) ?: Typeface.DEFAULT
        val title = ResourcesCompat.getFont(context, R.font.unbounded_bold) ?: Typeface.DEFAULT_BOLD
        fun line(text: String, x: Float, y: Float, size: Float, color: Color, width: Float = 756f, display: Boolean = false) {
            paint.typeface = if (display) title else onest
            paint.textSize = size
            paint.color = color.toArgb()
            canvas.drawText(TextUtils.ellipsize(text, paint, width, TextUtils.TruncateAt.END).toString(), x, y, paint)
        }
        BitmapFactory.decodeResource(context.resources, R.drawable.brand_mark)?.let { logo ->
            canvas.drawBitmap(logo, null, RectF(72f, 61f, 138f, 127f), paint)
            logo.recycle()
        }
        line("Suslik Media  ·  $year", 160f, 106f, 32f, Sm.accent, display = true)
        line(tr("recap.entry"), 72f, 220f, 68f, Sm.text, display = true)
        line(name.ifBlank { tr("recap.viewer") }, 72f, 287f, 36f, Sm.muted)
        line(data.optJSONObject("archetype")?.optString("title").orEmpty(), 72f, 365f, 42f, recapGold)
        val metrics = listOf(
            hours(data.optDouble("totalHours", 0.0)) to tr("recap.watched"),
            data.optInt("movies").toString() to tr("recap.movies"),
            data.optInt("episodes").toString() to tr("recap.episodes"),
            data.optInt("streak").toString() to tr("recap.streak")
        )
        metrics.forEachIndexed { index, (value, label) ->
            val x = 72f + (index % 2) * 389
            val y = 425f + (index / 2) * 150
            paint.color = Sm.glassFill.toArgb()
            canvas.drawRoundRect(x, y, x + 367, y + 128, 22f, 22f, paint)
            line(value, x + 24, y + 58, 42f, recapGold, 319f, display = true)
            line(label, x + 24, y + 104, 28f, Sm.text, 319f)
        }
        line(tr("recap.top"), 72f, 803f, 38f, Sm.text, display = true)
        data.objects("topTitles").take(3).forEachIndexed { index, item ->
            val y = 885f + index * 75
            line("${index + 1}", 72f, y, 42f, Sm.accent, 44f)
            line(item.optString("title"), 134f, y, 37f, Sm.text, 694f)
        }
        return ByteArrayOutputStream().use { output ->
            check(image.compress(Bitmap.CompressFormat.PNG, 100, output)) { tr("recap.pngError") }
            output.toByteArray()
        }
    } finally {
        image.recycle()
    }
}
