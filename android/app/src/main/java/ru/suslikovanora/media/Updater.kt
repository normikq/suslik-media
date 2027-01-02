package ru.suslikovanora.media

import ru.suslikovanora.media.ui.focusRing
import ru.suslikovanora.media.core.*

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Request
import ru.suslikovanora.media.library.LampButton
import ru.suslikovanora.media.library.OutlineButton
import ru.suslikovanora.media.net.Api
import ru.suslikovanora.media.ui.Onest
import ru.suslikovanora.media.ui.Sm
import ru.suslikovanora.media.ui.Unbounded
import ru.suslikovanora.media.ui.glass
import ru.suslikovanora.media.ui.glassSheet
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * App updates from the own server: the APK put into the site's updates/ folder. The app asks at every start,
 * shows what is new, downloads (with the session cookie) and hands the file to Android's installer.
 * The new APK must be signed with the same key as the installed one (Android refuses otherwise).
 */
object Updater {
    /** [code] = the APK's build number (from its file name, "-b34.apk"); null for files named without it. */
    data class Info(
        val version: String,
        val size: Long,
        val notes: String,
        val url: String,
        val beta: Boolean = false,
        val code: Long? = null,
        val sha256: String = ""
    )

    data class DownloadState(
        val version: String,
        val downloading: Boolean = false,
        val progress: Float = 0f,
        val doneBytes: Long = 0L,
        val totalBytes: Long = 0L,
        val attempt: Int = 0,
        val file: File? = null,
        val error: String? = null
    )

    private const val MAX_STALL_RETRIES = 5
    private const val MAX_TOTAL_ATTEMPTS = 12
    private const val PROGRESS_RESET_BYTES = 512L * 1024L
    private const val MIN_FREE_MARGIN_BYTES = 8L * 1024L * 1024L
    private val RETRY_DELAYS_MS = longArrayOf(1_000L, 2_000L, 4_000L, 6_000L)
    private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")

    private val downloadScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _downloadState = MutableStateFlow<DownloadState?>(null)
    val downloadState: StateFlow<DownloadState?> = _downloadState.asStateFlow()

    // Synchronizes ownership checks with `_downloadState` updates and `activeCall` registration/cancellation.
    private val stateLock = Any()
    private val fileMutex = Mutex()
    private var activeToken = 0L
    private var downloadJob: Job? = null
    private var activeCall: Call? = null

    private fun isTokenActive(token: Long?): Boolean = synchronized(stateLock) { token == null || activeToken == token }

    private inline fun updateStateIfOwner(token: Long?, transform: (DownloadState?) -> DownloadState?) {
        synchronized(stateLock) {
            if (token != null && activeToken != token) return
            _downloadState.value = transform(_downloadState.value)
        }
    }

    private fun registerCallIfOwner(token: Long?, call: Call): Boolean = synchronized(stateLock) {
        if (token != null && activeToken != token) return false
        if (token != null) activeCall = call
        return true
    }

    private fun clearCall(token: Long?, call: Call) {
        synchronized(stateLock) {
            if (token != null && activeCall === call) activeCall = null
        }
    }

    /** Dedicated HTTP client: short connect/read timeouts detect stalled sockets quickly; no hard total call timeout. */
    private val downloadClient by lazy {
        Api.plain.newBuilder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .callTimeout(0, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }


    fun currentVersion(ctx: Context): String =
        runCatching { @Suppress("DEPRECATION") ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName }.getOrNull() ?: "0"

    fun currentCode(ctx: Context): Long = runCatching {
        val p = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        if (Build.VERSION.SDK_INT >= 28) p.longVersionCode else @Suppress("DEPRECATION") p.versionCode.toLong()
    }.getOrDefault(0L)

    /**
     * What to do with [info] here. Android installs by the build number: when the file carries it, that decides
     * (a release named lower than an installed beta but built later installs fine). Otherwise — by the name.
     */
    fun verdict(ctx: Context, info: Info?, release: Boolean): UpdateChannel.Verdict {
        val installed = currentVersion(ctx)
        val code = info?.code ?: return UpdateChannel.verdict(info?.version, installed, release)
        val mine = currentCode(ctx)
        return when {
            code > mine -> UpdateChannel.Verdict.Offer
            code == mine -> UpdateChannel.Verdict.Installed
            release -> UpdateChannel.Verdict.Replace
            else -> UpdateChannel.Verdict.Older
        }
    }

    fun isNewer(remote: String, local: String): Boolean = Versions.isNewer(remote, local) // shared (core)

    /** The installer of the previous update is no longer needed once the app starts again: free the space. */
    fun cleanup(ctx: Context) {
        if (!fileMutex.tryLock()) return
        try {
            if (synchronized(stateLock) { downloadJob?.isActive == true }) return
            runCatching { File(ctx.cacheDir, "updates").listFiles()?.forEach { it.delete() } }
        } finally {
            fileMutex.unlock()
        }
    }

    /** null = nothing new (or not time to ask yet, unless [force]). */
    suspend fun check(ctx: Context, force: Boolean = false): Info? {
        if (Diag.on) return null // the debug build is its own app (another package): installed from a computer, never updated here
        val prefs = ctx.getSharedPreferences("updates", Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        // Distinguish a temporary network/server error (keep .part/.meta) from a real server answer.
        val j = runCatching { Api.get("/api/app/update?platform=android") }.getOrNull() ?: return null
        // A malformed 200 OK body can parse to an empty object: only clean up when `available` is explicitly boolean.
        if (!j.has("available") || j.opt("available") !is Boolean) return null
        if (!j.optBoolean("available")) {
            withContext(Dispatchers.IO) { cleanup(ctx) }
            return null
        }
        val info = parseInfo(j) ?: return null
        prefs.edit().putLong("checkedAt", now).apply()
        // Only what Android can really install (a higher build number); see verdict().
        if (verdict(ctx, info, release = !PlaybackSettings.betaChannel(ctx)) != UpdateChannel.Verdict.Offer) {
            withContext(Dispatchers.IO) { cleanup(ctx) }
            return null
        }
        if (!force && prefs.getString("skipped", null) == info.version) return null
        return info
    }

    private fun parseInfo(j: org.json.JSONObject): Info? {
        if (j.opt("available") != true) return null
        val version = (j.opt("version") as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val url = (j.opt("url") as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val file = (j.opt("file") as? String).orEmpty()
        val notes = (j.opt("notes") as? String).orEmpty()
        val channel = (j.opt("channel") as? String).orEmpty()
        val sha256 = (j.opt("sha256") as? String).orEmpty().trim().lowercase()
        val size = (j.opt("size") as? Number)?.toLong()?.takeIf { it >= 0L } ?: 0L
        val code = Regex("""-b(\d+)\.apk$""", RegexOption.IGNORE_CASE).find(file)?.groupValues?.get(1)?.toLongOrNull()
        return Info(
            version = version,
            size = size,
            notes = notes,
            url = url,
            beta = channel == "beta",
            code = code,
            sha256 = sha256
        )
    }

    /** The newest version on the server for this device's channel, newer or not (null = none / no answer). */
    suspend fun latest(@Suppress("UNUSED_PARAMETER") ctx: Context): Info? {
        val j = runCatching { Api.get("/api/app/update?platform=android") }.getOrNull() ?: return null
        return parseInfo(j)
    }

    fun skip(ctx: Context, version: String) =
        ctx.getSharedPreferences("updates", Context.MODE_PRIVATE).edit().putString("skipped", version).apply()

    private fun safeVersionName(version: String): String =
        version.filter { it.isLetterOrDigit() || it == '.' || it == '-' || it == '_' }.take(40).ifEmpty { "update" }

    private fun sha256Of(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(256 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun isValidSha256(s: String): Boolean = SHA256_REGEX.matches(s)

    private fun isRetryableHttp(code: Int): Boolean = code == 408 || code == 429 || code >= 500

    private fun parseContentRangeStart(header: String?): Long? {
        val m = Regex("""^bytes\s+(\d+)-(\d+|\*)/(\d+|\*)$""", RegexOption.IGNORE_CASE).find(header?.trim().orEmpty()) ?: return null
        return m.groupValues[1].toLongOrNull()
    }

    private fun parseContentRangeTotal(header: String?): Long? {
        val m = Regex("""^bytes\s+(?:\d+-\d+|\*)/(\d+)$""", RegexOption.IGNORE_CASE).find(header?.trim().orEmpty()) ?: return null
        return m.groupValues[1].toLongOrNull()
    }

    /** Starts (or resumes) downloading [info] in an app-scoped coroutine so closing the dialog does not cancel it. */
    fun startDownload(ctx: Context, info: Info, onReady: ((File) -> Unit)? = null) {
        val prevCall: Call?
        val prevJob: Job?
        val token: Long
        synchronized(stateLock) {
            val current = _downloadState.value
            if (downloadJob?.isActive == true && current?.version == info.version && current.downloading) return
            prevJob = downloadJob
            prevCall = activeCall
            activeCall = null
            token = ++activeToken
            _downloadState.value = DownloadState(
                version = info.version,
                downloading = true,
                progress = 0f,
                doneBytes = 0L,
                totalBytes = info.size,
                attempt = 1
            )
            downloadJob = downloadScope.launch {
                try {
                    val f = downloadInternal(ctx.applicationContext, info, token) { p ->
                        updateStateIfOwner(token) { prev ->
                            if (prev != null && prev.version == info.version && prev.downloading) prev.copy(progress = p) else prev
                        }
                    }
                    updateStateIfOwner(token) {
                        DownloadState(
                            version = info.version,
                            downloading = false,
                            progress = 1f,
                            doneBytes = f.length(),
                            totalBytes = if (info.size > 0) info.size else f.length(),
                            file = f,
                            error = null
                        )
                    }
                    onReady?.let { cb ->
                        withContext(Dispatchers.Main) {
                            if (isTokenActive(token)) cb(f)
                        }
                    }
                } catch (_: CancellationException) {
                    updateStateIfOwner(token) { prev ->
                        if (prev != null && prev.version == info.version) prev.copy(downloading = false) else prev
                    }
                } catch (e: Exception) {
                    updateStateIfOwner(token) { prev ->
                        DownloadState(
                            version = info.version,
                            downloading = false,
                            progress = prev?.progress ?: 0f,
                            doneBytes = prev?.doneBytes ?: 0L,
                            totalBytes = prev?.totalBytes ?: info.size,
                            attempt = prev?.attempt ?: 1,
                            file = null,
                            error = Api.describe(e)
                        )
                    }
                }
            }
        }
        prevCall?.cancel()
        prevJob?.cancel()
    }

    /** Stops the active download while keeping the `.part` file so a later retry resumes from where it stopped. */
    fun cancelDownload() {
        val callToCancel: Call?
        val jobToCancel: Job?
        synchronized(stateLock) {
            activeToken++
            callToCancel = activeCall
            activeCall = null
            jobToCancel = downloadJob
            val prev = _downloadState.value
            if (prev != null && prev.downloading) {
                _downloadState.value = prev.copy(downloading = false)
            }
        }
        callToCancel?.cancel()
        jobToCancel?.cancel()
    }

    /** Streams the APK into the app cache with `.part` resume, retries, and mandatory size/SHA-256 verification. */
    suspend fun download(ctx: Context, info: Info, onProgress: (Float) -> Unit): File =
        downloadInternal(ctx, info, ownerToken = null, onProgress = onProgress)

    private suspend fun downloadInternal(ctx: Context, info: Info, ownerToken: Long?, onProgress: (Float) -> Unit): File = withContext(Dispatchers.IO) {
        fileMutex.withLock {
            if (!isTokenActive(ownerToken)) throw CancellationException("Superseded")

            // Reject missing or malformed SHA-256 before touching disk or downloading anything.
            if (!isValidSha256(info.sha256)) {
                throw Api.HttpError(0, tr("updater.server_ne_otdal_fayl", "code" to 0))
            }

            val dir = File(ctx.cacheDir, "updates").apply { mkdirs() }
            // The version and the address come from the server's answer: the name stays a plain file name inside updates/,
            // and the file is taken only from our own server (a full address or «@host» in `url` would lead elsewhere).
            val name = safeVersionName(info.version)
            val out = File(dir, "suslik-media-$name.apk")
            val part = File(dir, "suslik-media-$name.apk.part")
            val meta = File(dir, "suslik-media-$name.apk.meta")
            // Remove stale files of other versions only.
            dir.listFiles()?.forEach { f ->
                if (f != out && f != part && f != meta) f.delete()
            }

            val from = Api.BASE + info.url
            if (!SiteAddress.isOwn(from, Api.BASE)) throw Api.HttpError(0, tr("updater.server_ne_otdal_fayl", "code" to 0))

            val metaValue = "${info.sha256.lowercase()}|${info.size}|${info.version}|${info.code ?: ""}"
            val savedMeta = runCatching { if (meta.exists()) meta.readText() else "" }.getOrDefault("")
            if (savedMeta != metaValue) {
                part.delete()
                out.delete()
                runCatching { meta.writeText(metaValue) }
            }

            // Reuse an already downloaded and valid APK.
            if (out.exists() && verifyApk(ctx, out, info, info.size)) {
                withContext(Dispatchers.Main) { onProgress(1f) }
                return@withLock out
            }
            out.delete()

            var expectedTotal = info.size
            var consecutiveNoProgress = 0
            var totalAttempts = 0

            while (true) {
                if (!isTokenActive(ownerToken)) throw CancellationException("Superseded")
                totalAttempts++
                val existing = if (part.exists()) part.length() else 0L
                if (expectedTotal > 0 && existing > expectedTotal) {
                    part.delete()
                }
                val startOffset = if (part.exists()) part.length() else 0L

                // Check free space before fetching the remaining bytes.
                if (expectedTotal > 0) {
                    val needed = (expectedTotal - startOffset).coerceAtLeast(0L) + MIN_FREE_MARGIN_BYTES
                    if (dir.usableSpace in 1 until needed) {
                        throw IOException(tr("updater.server_ne_otdal_fayl", "code" to 0))
                    }
                }

                if (expectedTotal > 0 && startOffset == expectedTotal) {
                    if (verifyApk(ctx, part, info, expectedTotal)) {
                        if (!part.renameTo(out)) {
                            part.copyTo(out, overwrite = true)
                            part.delete()
                        }
                        meta.delete()
                        withContext(Dispatchers.Main) { onProgress(1f) }
                        return@withLock out
                    }
                    part.delete()
                }

                val reqOffset = if (part.exists()) part.length() else 0L
                val reqBuilder = Request.Builder().url(from).get()
                if (reqOffset > 0) reqBuilder.header("Range", "bytes=$reqOffset-")

                updateStateIfOwner(ownerToken) { prev ->
                    if (prev != null && prev.version == info.version && prev.downloading) {
                        val p = if (expectedTotal > 0) (reqOffset.toFloat() / expectedTotal).coerceIn(0f, 1f) else prev.progress
                        prev.copy(progress = p, doneBytes = reqOffset, totalBytes = expectedTotal, attempt = totalAttempts)
                    } else prev
                }

                var bytesThisAttempt = 0L
                try {
                    val call = downloadClient.newCall(reqBuilder.build())
                    if (!registerCallIfOwner(ownerToken, call)) throw CancellationException("Superseded")
                    try {
                        call.execute().use { res ->
                            if (res.code == 416) {
                                val totalFromHeader = parseContentRangeTotal(res.header("Content-Range")) ?: expectedTotal
                                if (totalFromHeader > 0) expectedTotal = totalFromHeader
                                val curLen = if (part.exists()) part.length() else 0L
                                if (expectedTotal > 0 && curLen == expectedTotal && verifyApk(ctx, part, info, expectedTotal)) {
                                    if (!part.renameTo(out)) {
                                        part.copyTo(out, overwrite = true)
                                        part.delete()
                                    }
                                    meta.delete()
                                    withContext(Dispatchers.Main) { onProgress(1f) }
                                    return@withLock out
                                }
                                part.delete()
                                throw IOException("Range mismatch (416)")
                            }

                            if (!res.isSuccessful) {
                                val err = Api.HttpError(res.code, tr("updater.server_ne_otdal_fayl", "code" to res.code))
                                if (!isRetryableHttp(res.code)) throw err
                                throw err
                            }

                            val body = res.body ?: throw Api.HttpError(res.code, tr("updater.pustoy_otvet"))
                            val append: Boolean
                            val baseOffset: Long
                            if (res.code == 206 && reqOffset > 0) {
                                val crStart = parseContentRangeStart(res.header("Content-Range"))
                                val crTotal = parseContentRangeTotal(res.header("Content-Range"))
                                if (crStart != reqOffset) {
                                    part.delete()
                                    throw IOException("Unexpected Content-Range")
                                }
                                if (crTotal != null && crTotal > 0) expectedTotal = crTotal
                                append = true
                                baseOffset = reqOffset
                            } else {
                                // 200 OK (or unexpected partial without matching request offset): restart from 0.
                                append = false
                                baseOffset = 0L
                                val cl = body.contentLength()
                                if (cl > 0) expectedTotal = cl
                            }

                            var done = baseOffset
                            var lastStep = -1
                            var lastEmitMs = 0L
                            body.byteStream().use { input ->
                                FileOutputStream(part, append).use { output ->
                                    val buf = ByteArray(256 * 1024)
                                    while (true) {
                                        val n = input.read(buf)
                                        if (n < 0) break
                                        output.write(buf, 0, n)
                                        done += n
                                        bytesThisAttempt += n
                                        val now = System.currentTimeMillis()
                                        val step = if (expectedTotal > 0) (done * 100 / expectedTotal).toInt().coerceIn(0, 100) else 0
                                        if (step != lastStep && (now - lastEmitMs >= 120L || step == 100)) {
                                            lastStep = step
                                            lastEmitMs = now
                                            val frac = step / 100f
                                            updateStateIfOwner(ownerToken) { prev ->
                                                if (prev != null && prev.version == info.version && prev.downloading) {
                                                    prev.copy(progress = frac, doneBytes = done, totalBytes = expectedTotal)
                                                } else prev
                                            }
                                            if (isTokenActive(ownerToken)) {
                                                withContext(Dispatchers.Main) {
                                                    if (isTokenActive(ownerToken)) onProgress(frac)
                                                }
                                            }
                                        }
                                    }
                                    output.flush()
                                }
                            }
                            if (expectedTotal <= 0) expectedTotal = done
                        }
                    } finally {
                        clearCall(ownerToken, call)
                    }

                    // Completed stream — verify full size, SHA-256 (when provided), and APK package name.
                    if (expectedTotal > 0 && part.length() != expectedTotal) {
                        throw IOException("Incomplete download: ${part.length()} / $expectedTotal")
                    }
                    if (!verifyApk(ctx, part, info, expectedTotal)) {
                        part.delete()
                        meta.delete()
                        throw Api.HttpError(0, tr("updater.server_ne_otdal_fayl", "code" to 0))
                    }
                    if (!part.renameTo(out)) {
                        part.copyTo(out, overwrite = true)
                        part.delete()
                    }
                    meta.delete()
                    withContext(Dispatchers.Main) { onProgress(1f) }
                    return@withLock out
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Api.HttpError) {
                    if (e.code != 0 && !isRetryableHttp(e.code)) throw e
                    if (e.code == 0) throw e
                    consecutiveNoProgress = if (bytesThisAttempt >= PROGRESS_RESET_BYTES) 0 else consecutiveNoProgress + 1
                    if (consecutiveNoProgress >= MAX_STALL_RETRIES || totalAttempts >= MAX_TOTAL_ATTEMPTS) throw e
                    runCatching { downloadClient.connectionPool.evictAll() }
                    val waitMs = RETRY_DELAYS_MS[(consecutiveNoProgress - 1).coerceIn(0, RETRY_DELAYS_MS.lastIndex)]
                    AppLog.write("updater: HTTP ${e.code} after +${bytesThisAttempt}B, retrying in ${waitMs}ms ($totalAttempts/$MAX_TOTAL_ATTEMPTS)")
                    delay(waitMs)
                } catch (e: IOException) {
                    consecutiveNoProgress = if (bytesThisAttempt >= PROGRESS_RESET_BYTES) 0 else consecutiveNoProgress + 1
                    if (consecutiveNoProgress >= MAX_STALL_RETRIES || totalAttempts >= MAX_TOTAL_ATTEMPTS) throw e
                    runCatching { downloadClient.connectionPool.evictAll() }
                    val waitMs = RETRY_DELAYS_MS[(consecutiveNoProgress - 1).coerceIn(0, RETRY_DELAYS_MS.lastIndex)]
                    AppLog.write("updater: ${e.javaClass.simpleName} after +${bytesThisAttempt}B, retrying in ${waitMs}ms ($totalAttempts/$MAX_TOTAL_ATTEMPTS)")
                    delay(waitMs)
                }
            }
            @Suppress("UNREACHABLE_CODE")
            error("unreachable")
        }
    }

    private fun verifyApk(ctx: Context, file: File, info: Info, expectedSize: Long): Boolean {
        if (!file.exists() || file.length() <= 0L) return false
        if (expectedSize > 0L && file.length() != expectedSize) return false
        if (!isValidSha256(info.sha256)) return false
        val actual = runCatching { sha256Of(file) }.getOrDefault("")
        if (!actual.equals(info.sha256, ignoreCase = true)) return false
        // Another app inside (a wrong file on the server) is not handed to the installer. The signature Android checks
        // itself: an update over the installed app must be signed with the same key. Unreadable — the installer says so.
        val pkg = runCatching { ctx.packageManager.getPackageArchiveInfo(file.path, 0)?.packageName }.getOrNull()
        if (pkg != null && pkg != ctx.packageName) return false
        return true
    }

    /** false = Android first needs "allow installs from this app" (the settings screen was opened). */
    fun install(activity: Activity, file: File): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
            return false
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", file)
        activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        })
        return true
    }
}

private fun mb(bytes: Long) = if (bytes > 0) tr("updater.f_mb").format(bytes / 1048576.0) else ""

/** "Доступна версия …": what is new, download progress, install. */
@Composable
fun UpdateDialog(info: Updater.Info, onDismiss: () -> Unit) {
    val ctx = LocalContext.current
    val state by Updater.downloadState.collectAsState()
    val mine = state?.takeIf { it.version == info.version }
    val downloading = mine?.downloading == true
    val progress = mine?.progress
    val file = mine?.file
    val error = mine?.error
    var hint by remember { mutableStateOf<String?>(null) }
    fun installNow(f: File) {
        val act = ctx as? Activity ?: return
        if (!Updater.install(act, f)) hint = tr("updater.razreshite_ustanovku_iz_etogo")
    }
    Dialog(onDismissRequest = onDismiss) {
        Column(
            Modifier.fillMaxWidth().glassSheet(RoundedCornerShape(20.dp)).padding(20.dp)
        ) {
            Text(tr("updater.dostupna_versiya_version", "version" to info.version) + if (info.beta) tr("updater.beta") else "", color = Sm.text, fontFamily = Unbounded, fontWeight = FontWeight.Medium, fontSize = 18.sp)
            Text(tr("updater.ustanovlena_p", "p" to Updater.currentVersion(ctx)) + (mb(info.size).takeIf { it.isNotEmpty() }?.let { " · $it" } ?: ""),
                color = Sm.muted, fontFamily = Onest, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp, bottom = 12.dp))
            if (info.notes.isNotBlank()) {
                Box(Modifier.fillMaxWidth().heightIn(max = 220.dp).glass(RoundedCornerShape(12.dp)).padding(12.dp)) {
                    Text(info.notes, color = Sm.text, fontFamily = Onest, fontSize = 13.5.sp, lineHeight = 19.sp,
                        modifier = Modifier.verticalScroll(rememberScrollState()))
                }
                Box(Modifier.height(12.dp))
            }
            if (downloading && progress != null && file == null) {
                Box(Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(6.dp)).background(Sm.glassFill)) {
                    Box(Modifier.fillMaxWidth(progress.coerceIn(0f, 1f)).height(6.dp).background(Sm.accent))
                }
                val bytesInfo = if (mine.totalBytes > 0) " (${mb(mine.doneBytes)} / ${mb(mine.totalBytes)})" else ""
                val retryInfo = if (mine.attempt > 1) " · #${mine.attempt}" else ""
                Text(tr("updater.zagruzka_p", "p" to (progress * 100).toInt()) + bytesInfo + retryInfo,
                    color = Sm.muted, fontFamily = Onest, fontSize = 12.5.sp, modifier = Modifier.padding(top = 6.dp, bottom = 10.dp))
            }
            (error ?: hint)?.let { Text(it, color = if (error != null) Sm.bad else Sm.accent, fontFamily = Onest, fontSize = 13.sp, modifier = Modifier.padding(bottom = 10.dp)) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                when {
                    file != null -> LampButton(tr("updater.ustanovit"), modifier = Modifier.weight(1f)) { installNow(file) }
                    downloading -> LampButton(tr("updater.zagruzka"), enabled = false, modifier = Modifier.weight(1f)) {}
                    else -> LampButton(tr("updater.obnovit"), modifier = Modifier.weight(1f)) {
                        hint = null
                        Updater.startDownload(ctx, info) { f -> installNow(f) }
                    }
                }
                if (downloading) {
                    OutlineButton(tr("player.otmena")) { Updater.cancelDownload() }
                } else {
                    OutlineButton(tr("updater.pozzhe")) { onDismiss() }
                }
            }
            if (!downloading && file == null) Text(tr("updater.propustit_etu_versiyu"), color = Sm.muted, fontFamily = Onest, fontSize = 12.5.sp,
                modifier = Modifier.padding(top = 12.dp).clip(RoundedCornerShape(6.dp))
                    .focusRing(RoundedCornerShape(6.dp))
                    .clickableNoIndication { Updater.skip(ctx, info.version); onDismiss() }.padding(4.dp))
        }
    }
}

@Composable
private fun Modifier.clickableNoIndication(onClick: () -> Unit): Modifier =
    this.clickable(interactionSource = remember { MutableInteractionSource() }, indication = null, onClick = onClick)
