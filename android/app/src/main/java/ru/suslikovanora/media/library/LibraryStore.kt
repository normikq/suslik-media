package ru.suslikovanora.media.library

import ru.suslikovanora.media.core.*
import ru.suslikovanora.media.core.auth.*
import ru.suslikovanora.media.core.sync.WatchSync

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Request
import org.json.JSONObject
import ru.suslikovanora.media.AppLog
import ru.suslikovanora.media.net.Api
import java.io.EOFException
import java.io.File
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import ru.suslikovanora.media.tr

enum class StatusKind { Info, Ok, Error }

val MEDIA_UNKNOWN: String get() = tr("library.razreshenie_n_d")

private val FRAME_RATE_RE = Regex("""^(\d+)/(\d+)$""")

/** Same text as the site's formatMediaInfo(). */
fun formatMediaInfo(m: JSONObject): String {
    val parts = ArrayList<String>()
    val w = m.optInt("width", 0); val h = m.optInt("height", 0)
    if (w > 0 && h > 0) parts += "$w×$h"
    val br = m.optDouble("bitrateMbps", 0.0)
    parts += if (br > 0) java.math.BigDecimal(br).setScale(1, java.math.RoundingMode.HALF_UP).stripTrailingZeros().toPlainString() + tr("library.mbit_s") else tr("library.bitreyt_n_d")
    m.optString("codec").takeIf { it.isNotBlank() }?.let { parts += it.uppercase() }
    val fr = m.optString("frameRate")
    FRAME_RATE_RE.find(fr)?.let { mt ->
        val a = mt.groupValues[1].toDouble(); val b = mt.groupValues[2].toDouble()
        if (b > 0 && a / b > 0) parts += java.math.BigDecimal(a / b).setScale(2, java.math.RoundingMode.HALF_UP).stripTrailingZeros().toPlainString() + " fps"
    }
    return parts.joinToString(" · ")
}

/**
 * Library state for the native screen. The last good server answer is kept on disk, so the grid shows
 * instantly on start (and offline); the network refresh replaces it when it arrives.
 */
/** A poster picture no tile showed for this long leaves the disk cache (see LibraryStore.prunePosters). */
private const val POSTER_UNUSED_MS = 30L * 86_400_000L
private const val HERO_TTL_MS = 14L * 86_400_000L

internal fun LibraryItem.canonicalVersionPreferenceKey(): String? = effectiveCanonicalId?.let { "vmagnet:c$it" }

class LibraryStore(context: Context) {
    private val app = context.applicationContext
    private val snapshotFile = File(app.filesDir, "library.json")
    private val posterPrefs = app.getSharedPreferences("posters", Context.MODE_PRIVATE)
    private val animPrefs = app.getSharedPreferences("poster_anim", Context.MODE_PRIVATE)
    private val titlePrefs = app.getSharedPreferences("poster_title", Context.MODE_PRIVATE) // query -> "time|Русское название" or "time|"
    private val episodePrefs get() = CloudSync.prefs(app, "last_episode")
    private val profilePrefs = app.getSharedPreferences("profile_cache", Context.MODE_PRIVATE)
    private val heroPrefs = app.getSharedPreferences("hero_cache", Context.MODE_PRIVATE)

    companion object {
        @Volatile private var sharedMagnets: List<Magnet> = emptyList()
        @Volatile private var sharedItems: List<LibraryItem> = emptyList()
        @Volatile var sharedRevision: Long = 0L
            private set
        private val sharedPosterPaths = java.util.concurrent.ConcurrentHashMap<String, String>()
        private val sharedServerTags = java.util.concurrent.ConcurrentHashMap<Long, List<String>>()
        private val sharedServerProfiles = java.util.concurrent.ConcurrentHashMap<Long, ru.suslikovanora.media.core.party.PartyVariant>()

        // Поток SSE /api/library/events: открыт, пока приложение на экране (MainActivity или PlayerActivity).
        private val eventsScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        private val eventsClient by lazy {
            Api.client.newBuilder().readTimeout(60, TimeUnit.SECONDS).build()
        }
        private val activeStores = LinkedHashSet<LibraryStore>()
        private val sharedListeners = LinkedHashSet<() -> Unit>()
        private var eventsJob: Job? = null
        private var refreshJob: Job? = null
        private var eventsCall: Call? = null // owned by eventsScope on Main
        @Volatile private var lastEventRev = 0L

        fun addSharedListener(listener: () -> Unit) {
            sharedListeners += listener
        }

        fun removeSharedListener(listener: () -> Unit) {
            sharedListeners -= listener
        }

        fun acquireEvents(store: LibraryStore) {
            activeStores += store
            ensureEventsRunning()
        }

        fun releaseEvents(store: LibraryStore) {
            activeStores -= store
            if (activeStores.isEmpty()) stopEvents()
        }

        fun ensureEventsRunning() {
            if (activeStores.isEmpty()) return
            if (activeStores.none { it.authenticated != false }) {
                stopEvents()
                return
            }
            if (eventsJob?.isActive == true) return
            eventsJob = eventsScope.launch { runEventsLoop() }
        }

        fun stopEvents(resetRev: Boolean = false) {
            eventsJob?.cancel()
            eventsJob = null
            refreshJob?.cancel()
            refreshJob = null
            eventsCall?.cancel()
            eventsCall = null
            if (resetRev) lastEventRev = 0L
        }

        private suspend fun runEventsLoop() {
            var failures = 0
            while (eventsScope.isActive && activeStores.isNotEmpty()) {
                val target = activeStores.lastOrNull { it.authenticated != false } ?: break
                val request = Request.Builder()
                    .url(Api.BASE + "/api/library/events")
                    .header("Accept", "text/event-stream")
                    .header("Accept-Encoding", "identity")
                    .get()
                    .build()
                val call = eventsClient.newCall(request)
                eventsCall = call
                try {
                    withContext(Dispatchers.IO) {
                        call.execute().use { res ->
                            if (!isActive) return@use
                            if (res.code == 401 || res.code == 403 || res.code == 404) {
                                throw StopEventsException()
                            }
                            if (!res.isSuccessful) throw Api.HttpError(res.code, res.body?.string().orEmpty())
                            val src = res.body?.source() ?: throw java.io.IOException("no body")
                            while (isActive) {
                                val line = src.readUtf8Line() ?: throw EOFException("library events stream closed")
                                if (!line.startsWith("data:")) continue
                                val payload = line.substring(5).trim()
                                val obj = runCatching { JSONObject(payload) }.getOrNull() ?: continue
                                failures = 0
                                val ev = obj.optString("event")
                                val rev = obj.optLong("rev", 0L)
                                if (ev == "init" && rev > 0L) {
                                    val prev = lastEventRev
                                    lastEventRev = rev
                                    if (prev > 0L && rev != prev) {
                                        scheduleRefreshAll()
                                    }
                                } else if (ev == "library_changed") {
                                    if (rev <= 0L || rev > lastEventRev) {
                                        if (rev > 0L) lastEventRev = rev
                                        scheduleRefreshAll()
                                    }
                                }
                            }
                        }
                    }
                } catch (_: StopEventsException) {
                    break
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (!eventsScope.isActive || activeStores.isEmpty()) break
                    val retryMs = 2000L shl failures.coerceAtMost(4)
                    failures = (failures + 1).coerceAtMost(4)
                    AppLog.write("[events] ${e.javaClass.simpleName} · reconnect in $retryMs ms")
                    delay(retryMs)
                } finally {
                    if (eventsCall === call) eventsCall = null
                }
                if (target.authenticated == false) break
            }
        }

        private fun scheduleRefreshAll() {
            eventsScope.launch {
                if (eventsJob?.isActive != true) return@launch
                if (refreshJob?.isActive == true) {
                    activeStores.firstOrNull { it.authenticated != false }?.refreshQueued = true
                    return@launch
                }
                refreshJob = eventsScope.launch {
                    try {
                        triggerRefreshAll()
                    } finally {
                        refreshJob = null
                    }
                }
            }
        }

        private suspend fun triggerRefreshAll() {
            val primary = activeStores.firstOrNull { it.authenticated != false } ?: return
            primary.refresh()
            if (primary.authenticated == false) return
            for (s in activeStores.toList()) {
                if (s !== primary) s.syncFromShared()
            }
        }

        private class StopEventsException : Exception()
    }

    private var localSharedRevision = 0L
    private var sessionGen = 0L

    fun syncFromShared() {
        if (sharedRevision == localSharedRevision || sharedRevision == 0L) return
        magnets = sharedMagnets
        items = sharedItems
        cachedFilmSources = null
        localSharedRevision = sharedRevision
        metadataVersion++
    }

    fun ensureLoadedSync() {
        if (items.isNotEmpty()) return
        if (sharedItems.isNotEmpty()) {
            magnets = sharedMagnets
            items = sharedItems
            return
        }
        val list = runCatching { parseLibrary(JSONObject(snapshotFile.readText())) }.getOrNull() ?: return
        val filtered = list.filterNot { isVoiceOverOnly(it) }
        val prepared = prepareItems(filtered)
        magnets = filtered
        items = prepared
        sharedMagnets = filtered
        sharedItems = prepared
    }

    private fun loadCachedAnimationFlags() {
        for ((k, v) in animPrefs.all) {
            val s = v as? String ?: continue
            Animation.record(k, s.substringAfter('|', ""), bump = false)
        }
        Animation.version++
    }

    private fun recordAnimation(key: String, j: JSONObject, bump: Boolean = true): Boolean {
        val animation = j.opt("animation") as? Boolean ?: return false
        val code = posterGenreCode(animation, j.opt("lang") as? String)
        animPrefs.edit().putString(key, "${System.currentTimeMillis()}|$code").apply()
        return Animation.record(key, code, bump)
    }

    var magnets by mutableStateOf<List<Magnet>>(emptyList())
        private set
    /** Tiles with playlists/titles already worked out (prepared on a background thread). */
    var items by mutableStateOf<List<LibraryItem>>(emptyList())
        private set
    var metadataVersion by mutableStateOf(0)
        private set
    /** Grows when structural catalog state changes (items, favorites, committed snapshot). */
    var structuralVersion by mutableStateOf(0)
        private set
    /** Grows on visual updates (images, tags) without re-sorting, regrouping, or repaginating. */
    var visualVersion by mutableStateOf(0)
        private set
    var lastSnapshotAutomatic by mutableStateOf(false)
        private set

    private var autoRefinedPublished = false
    private var userInteracted = false
    private var pendingRefinements = false
    private var autoRefineJob: Job? = null

    @Volatile private var catalogPosters: Map<String, String> = emptyMap()
    @Volatile private var catalogRuTitles: Map<String, String> = emptyMap()

    fun markCatalogInteracted() {
        userInteracted = true
        lastSnapshotAutomatic = false
    }

    fun consumeAutomaticSnapshot(): Boolean {
        val automatic = lastSnapshotAutomatic
        lastSnapshotAutomatic = false
        return automatic
    }

    fun applyPendingRefinements() {
        if (!pendingRefinements) {
            lastSnapshotAutomatic = false
            return
        }
        commitStructuralSnapshot(automatic = false)
    }

    private fun commitStructuralSnapshot(automatic: Boolean = false) {
        autoRefineJob?.cancel()
        autoRefineJob = null
        catalogPosters = HashMap(posterPaths)
        catalogRuTitles = HashMap(ruTitles)
        pendingRefinements = false
        lastSnapshotAutomatic = automatic
        structuralVersion++
    }

    private fun markRefinementDirty() {
        pendingRefinements = true
        visualVersion++
        if (userInteracted || autoRefinedPublished || autoRefineJob?.isActive == true) return
        val gen = sessionGen
        autoRefineJob = eventsScope.launch {
            delay(600L)
            if (gen != sessionGen || authenticated == false) return@launch
            if (userInteracted || autoRefinedPublished || !pendingRefinements) return@launch
            autoRefinedPublished = true
            commitStructuralSnapshot(automatic = true)
        }
    }

    private suspend fun publish(all: List<Magnet>) {
        guessedTags.clear()
        val list = all.filterNot { isVoiceOverOnly(it) }
        val prepared = withContext(Dispatchers.Default) { prepareItems(list) }
        magnets = list
        items = prepared
        cachedFilmSources = null
        sharedMagnets = list
        sharedItems = prepared
        sharedRevision++
        localSharedRevision = sharedRevision
        seedFromMeta(prepared)
        commitStructuralSnapshot(automatic = false)
        metadataVersion++
        for (l in sharedListeners.toList()) l()
    }

    private fun seedFromMeta(list: List<LibraryItem>) {
        val now = System.currentTimeMillis()
        var postersChanged = false
        var titlesChanged = false
        var animChanged = false
        val posterEdit = posterPrefs.edit()
        val animEdit = animPrefs.edit()
        val titleEdit = titlePrefs.edit()
        var writePosters = false
        var writeAnim = false
        var writeTitles = false
        for (item in list) {
            if (!item.m.ready) continue
            val meta = item.m.meta ?: continue
            val q = item.posterQueries.firstOrNull() ?: continue
            val title = meta.titleRu?.takeIf { it.isNotBlank() }
                ?: meta.takeIf { it.authoritative }?.title?.takeIf { it.isNotBlank() }
            if (meta.poster == null && meta.animation == null && title == null) continue
            val key = posterCacheKey(q, item.m)
            meta.poster?.takeIf { it.startsWith("/api/poster/img/") }?.let { url ->
                val refreshCollection = meta.kind == "collection" && posterPaths[key] != url
                if (!posterPaths.containsKey(key) || refreshCollection) {
                    posterEdit.putString(key, "$now|$url"); writePosters = true
                    synchronized(posterMemory) { posterMemory[key] = url }
                    if (notePoster(key, url, bump = false)) postersChanged = true
                }
            }
            meta.animation?.let { anim ->
                if (!animPrefs.contains(key)) {
                    val code = posterGenreCode(anim, meta.lang)
                    animEdit.putString(key, "$now|$code"); writeAnim = true
                    Animation.record(key, code, bump = false)
                    animChanged = true
                }
            }
            title?.let { ru ->
                if (!titlePrefs.contains(key)) {
                    titleEdit.putString(key, "$now|$ru"); writeTitles = true
                    if (ruTitles.put(key, ru) != ru) titlesChanged = true
                }
            }
        }
        if (writePosters) posterEdit.apply()
        if (writeAnim) animEdit.apply()
        if (writeTitles) titleEdit.apply()
        if (postersChanged) posterVersion++
        if (titlesChanged) titleVersion++
        if (animChanged) Animation.version++
    }

    // A torrent of only .mka is an uploaded voice-over (/api/custom-audio): it plays inside its film, not as a tile (as on the PC).
    private fun isVoiceOverOnly(m: Magnet): Boolean {
        val files = m.files.filter { !it.isFolder }
        return files.isNotEmpty() && files.all { ru.suslikovanora.media.core.audio.CustomAudio.isSupported(it.path) }
    }
    var loading by mutableStateOf(false)
        private set
    var status by mutableStateOf(tr("library.nazhmite_obnovit_chtoby_zagruz"))
        private set
    var statusKind by mutableStateOf(StatusKind.Info)
        private set
    /** null = not checked yet, false = show the login screen. */
    var authenticated by mutableStateOf<Boolean?>(null)
    var loadedOnce = false
        private set
    var lastRefreshAt = 0L
        private set
    /** Tiles that already played their entrance animation (not again when coming back to the tab). */
    private val seen = HashSet<Long>()
    fun seen(id: Long) = id in seen
    fun markSeen(id: Long) { seen += id }

    /** One writer of library.json at a time: a refresh and a tap on a tile used to read and rewrite it over each other. */
    private val snapshotLock = Mutex()

    /** Changes the saved copy's list of torrents in place. */
    private suspend fun patchSnapshot(change: (org.json.JSONArray) -> Unit) = withContext(Dispatchers.IO) {
        snapshotLock.withLock {
            runCatching {
                val root = JSONObject(snapshotFile.readText())
                root.optJSONArray("magnets")?.let(change)
                snapshotFile.writeText(root.toString())
            }
        }
    }

    // Shown at once, taken back if the server refused. Only this torrent's flag is changed (and taken back): putting
    // the whole earlier list back used to undo a refresh or another tap that came in while the request was on its way.
    private fun showFavorite(id: Long, on: Boolean) {
        magnets = magnets.map { if (it.id == id) it.copy(favorite = on) else it }
        items = items.map { if (it.m.id == id) it.copy(m = it.m.copy(favorite = on)) else it }
        lastSnapshotAutomatic = false
        structuralVersion++
    }
    private fun showMine(ids: Set<Long>, on: Boolean) {
        magnets = magnets.map { if (it.id in ids) it.copy(mine = on) else it }
        items = items.map { if (it.m.id in ids) it.copy(m = it.m.copy(mine = on)) else it }
        lastSnapshotAutomatic = false
        structuralVersion++
    }

    /** Favourite on/off for this device; the list updates at once, the server keeps it per device cookie. */
    suspend fun setFavorite(m: Magnet, on: Boolean): String? {
        showFavorite(m.id, on)
        return try {
            Api.post("/api/favorites", JSONObject().put("id", m.id).put("favorite", on))
            patchSnapshot { arr -> for (i in 0 until arr.length()) arr.optJSONObject(i)?.takeIf { it.optLong("id") == m.id }?.put("favorite", on) }
            null
        } catch (e: CancellationException) { throw e } catch (e: Exception) { showFavorite(m.id, m.favorite); Api.describe(e) }
    }

    /** «Мои фильмы» on/off: only this user's list; the torrent stays in the shared library. */
    suspend fun setMine(m: Magnet, on: Boolean): String? {
        val body = Shelf.body(m.id, on)
        val versions = versionsOf(m.id, VersionGrouping.AllMovieEditions).map { it.m.id.toString() }.filter { it != m.id.toString() }
        if (versions.isNotEmpty()) body.put("ids", org.json.JSONArray(versions))
        showMine(setOf(m.id), on)
        return try {
            val result = withContext(kotlinx.coroutines.NonCancellable) { Api.post(Shelf.PATH, body) }
            val ids = mutableSetOf(m.id)
            result.optJSONArray("ids")?.let { values ->
                for (i in 0 until values.length()) values.optString(i).toLongOrNull()?.let { ids.add(it) }
            }
            showMine(ids, on)
            patchSnapshot { arr -> for (i in 0 until arr.length()) arr.optJSONObject(i)?.takeIf { it.optLong("id") in ids }?.put("mine", on) }
            null
        } catch (e: CancellationException) { throw e } catch (e: Exception) { showMine(setOf(m.id), m.mine); Api.describe(e) }
    }

    private fun saveCachedProfile(u: UserProfile?) {
        if (u == null) {
            profilePrefs.edit().remove("user").apply()
            return
        }
        val j = JSONObject().put("id", u.id).put("name", u.name).put("role", u.role)
        u.avatarUrl?.let { j.put("avatar", it) }
        profilePrefs.edit().putString("user", j.toString()).apply()
    }

    suspend fun restoreSnapshot() {
        if (profile == null) {
            val savedProfile = withContext(Dispatchers.IO) {
                profilePrefs.getString("user", null)?.let { raw ->
                    runCatching { UserProfile.parse(JSONObject(raw)) }.getOrNull()
                }
            }
            if (savedProfile != null && !savedProfile.isShared) {
                profile = savedProfile
                CloudSync.userId = savedProfile.id
            }
        }
        if (magnets.isNotEmpty()) return
        val list = withContext(Dispatchers.IO) {
            runCatching { parseLibrary(JSONObject(snapshotFile.readText())) }.getOrNull()
        } ?: return
        publish(list)
        status = tr("library.pokazana_sohranennaya_kopiya_o")
        statusKind = StatusKind.Info
    }

    /** Who is signed in (core/auth/Auth.kt); null — the shared password or not known yet. */
    var profile by mutableStateOf<UserProfile?>(null)
        private set
    internal var recap by mutableStateOf(RecapAccess())
        private set

    internal fun setRecapOptOut(optOut: Boolean) {
        recap = recap.copy(optOut = optOut)
    }
    /** Discord sign-in by code: the code on the screen while the browser confirms it. */
    var pairing by mutableStateOf<DevicePairing?>(null)
        private set

    // The profile is set BEFORE [authenticated]: flipping it closes the login screen (and the coroutine that called us).
    suspend fun checkSession(): Boolean? = try {
        val response = Api.get(SessionInfo.PATH)
        val s = SessionInfo.parse(response)
        val u = s.user?.takeIf { !it.isShared }
        profile = u
        recap = if (s.authenticated && WatchSync.eligible(u?.id)) RecapAccess.parse(response) else RecapAccess()
        if (s.authenticated) saveCachedProfile(u) else saveCachedProfile(null)
        CloudSync.userId = if (s.authenticated) profile?.id else null
        authenticated = s.authenticated
        if (s.authenticated) ensureEventsRunning() else stopEvents(resetRev = true)
        s.authenticated
    } catch (e: CancellationException) { throw e } catch (e: Exception) {
        null // offline: keep whatever we know
    }

    suspend fun login(password: String): String? = try {
        Api.post("/api/login", JSONObject().put("password", password))
        if (checkSession() == null) {
            authenticated = true
            ensureEventsRunning()
        }
        null
    } catch (e: Exception) {
        Api.describe(e)
    }

    /** Asks the server for a code; the browser opens the page where it is confirmed (null = fine, else the error). */
    suspend fun startDeviceAuth(name: String): String? = try {
        val res = Api.post(DeviceAuth.START, DeviceAuth.startBody(name, Api.SITE), repeatable = false)
        pairing = DeviceAuth.parsePairing(res, Api.SITE)
        null
    } catch (e: Exception) {
        Api.describe(e)
    }

    /** One poll: true — signed in, false — the code has expired, null — still waiting. */
    suspend fun pollDeviceAuth(): Boolean? {
        val p = pairing ?: return null
        val r = try {
            DeviceAuth.parsePoll(Api.post(DeviceAuth.POLL, DeviceAuth.pollBody(p)))
        } catch (e: Api.HttpError) {
            DeviceAuth.pollFailed(e.code) // 410: the code has expired (10 min)
        } catch (e: Exception) { DevicePoll.Pending }
        return when (r) {
            is DevicePoll.Authorized -> {
                r.token?.let { Api.deviceToken = it }
                profile = r.user?.takeIf { !it.isShared }
                saveCachedProfile(profile)
                CloudSync.userId = profile?.id
                pairing = null
                authenticated = true
                ensureEventsRunning()
                true
            }
            DevicePoll.Expired -> { pairing = null; false }
            DevicePoll.Pending -> null
        }
    }

    fun cancelDeviceAuth() { pairing = null }

    suspend fun logout() {
        ru.suslikovanora.media.party.Party.leave()
        runCatching { Api.post("/api/logout") }
        Api.deviceToken = null
        profile = null
        recap = RecapAccess()
        saveCachedProfile(null)
        CloudSync.userId = null
        sessionGen++
        autoRefineJob?.cancel()
        autoRefineJob = null
        autoRefinedPublished = false
        userInteracted = false
        pendingRefinements = false
        catalogPosters = emptyMap()
        catalogRuTitles = emptyMap()
        posterPaths.clear()
        synchronized(posterMemory) { posterMemory.clear() }
        provisionalPosters.clear()
        ruTitles.clear()
        synchronized(posterInflight) { posterInflight.clear() }
        val jobsToCancel = synchronized(posterRetryLock) {
            posterAttempts.clear()
            posterRetryAfter.clear()
            posterRetryJobs.values.toList().also { posterRetryJobs.clear() }
        }
        for (job in jobsToCancel) job.cancel()
        pairing = null
        authenticated = false
        stopEvents(resetRev = true)
        magnets = emptyList()
        items = emptyList()
        cachedFilmSources = null
        sharedMagnets = emptyList()
        sharedItems = emptyList()
        sharedRevision++
        localSharedRevision = sharedRevision
        lastSnapshotAutomatic = false
        structuralVersion++
        loadedOnce = false
        refreshQueued = false
        withContext(Dispatchers.IO) { snapshotLock.withLock { runCatching { snapshotFile.delete() } } }
    }

    private val libraryEtagPrefs by lazy { app.getSharedPreferences("library_etag", Context.MODE_PRIVATE) }

    private var refreshQueued = false

    suspend fun refresh() {
        if (loading) {
            refreshQueued = true
            return
        }
        applyPendingRefinements()
        loading = true
        val gen = sessionGen
        status = tr("library.zagruzka_torrentov_i_faylov"); statusKind = StatusKind.Info
        try {
            val knownEtag = if (items.isNotEmpty()) libraryEtagPrefs.getString("etag", null) else null
            val res = Api.getConditional("/api/library", knownEtag)
            if (gen != sessionGen || authenticated == false) return
            if (res.notModified) {
                loadedOnce = true
                lastRefreshAt = System.currentTimeMillis()
                status = ""
                statusKind = StatusKind.Ok
                return
            }
            val json = res.json
            val list = withContext(Dispatchers.Default) { parseLibrary(json) }
            if (gen != sessionGen || authenticated == false) return
            publish(list)
            cleanUp(items) // what films that left the library left behind (posters, progress, reserve…)
            prunePosters() // once per start: pictures not shown for 7 days
            loadedOnce = true
            lastRefreshAt = System.currentTimeMillis()
            val stale = json.optBoolean("stale")
            libraryEtagPrefs.edit().apply {
                if (stale || res.etag.isNullOrBlank()) remove("etag") else putString("etag", res.etag)
            }.apply()
            withContext(Dispatchers.IO) { snapshotLock.withLock { runCatching { snapshotFile.writeText(json.toString()) } } }
            status = if (stale) tr("library.pokazana_sohranennaya_kopiya_o") else ""
            statusKind = if (stale) StatusKind.Info else StatusKind.Ok
        } catch (e: Exception) {
            if (e is Api.HttpError && e.code == 401) {
                authenticated = false
                stopEvents(resetRev = true)
            }
            status = Api.describe(e); statusKind = StatusKind.Error
        } finally {
            loading = false
        }
        if (refreshQueued) {
            refreshQueued = false
            if (authenticated != false) refresh()
        }
    }

    private val removedListeners = mutableListOf<(Long) -> Unit>()
    fun onRemoved(listener: (Long) -> Unit) { removedListeners += listener }

    /** "cancel" while downloading, "delete" when ready. Returns an error message or null. */
    suspend fun remove(m: Magnet): String? = try {
        Api.post("/api/magnets/${m.id}/${if (m.downloading) "cancel" else "delete"}")
        magnets = magnets.filter { it.id != m.id }
        items = items.filter { it.m.id != m.id }
        lastSnapshotAutomatic = false
        structuralVersion++
        patchSnapshot { arr -> for (i in arr.length() - 1 downTo 0) if (arr.optJSONObject(i)?.optLong("id") == m.id) arr.remove(i) }
        removedListeners.forEach { it(m.id) }
        null
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        Api.describe(e)
    }

    // ---- posters: looked up for visible tiles first, then background warmup queue (30d hit / 3d miss) ----
    private val posterGate = Semaphore(4)
    // Keep permits available for tiles and banners even while the catalog warmup is running.
    private val backgroundPosterWorkers = 2
    private val posterInflight = HashMap<String, CompletableDeferred<String?>>()
    private val posterMemory = HashMap<String, String?>()
    private val provisionalPosters = java.util.concurrent.ConcurrentHashMap<String, String>()
    private val posterRetryLock = Any()
    private val posterRetryJobs = HashMap<String, Job>()
    private val posterAttempts = HashMap<String, Int>()
    private val posterRetryAfter = HashMap<String, Long>()
    private val maxPosterRetries = MAX_POSTER_RETRIES
    private val classifyBudgetPerInterval = 24
    private val classifyIntervalMs = 2_000L

    /** Poster path per query: films with the same poster are one film (versions are merged by it, see groupVersions). */
    private val posterPaths = java.util.concurrent.ConcurrentHashMap<String, String>()
    var posterVersion by mutableStateOf(0)
        private set

    fun posterPathOf(item: LibraryItem): String? =
        if (isCollection(item.playable, item.m)) null
        else item.posterQueries.firstNotNullOfOrNull { catalogPosters[posterCacheKey(it, item.m)] }

    private data class CachedVersions(
        val items: List<LibraryItem>, val structuralVersion: Int, val byId: Map<Long, List<LibraryItem>>
    )
    private val cachedVersions = java.util.concurrent.ConcurrentHashMap<VersionGrouping, CachedVersions>()

    private data class CachedFilmSources(
        val items: List<LibraryItem>,
        val structuralVersion: Int,
        val index: FilmSourceIndex,
        val byId: Map<Long, LibraryItem>
    )
    @Volatile private var cachedFilmSources: CachedFilmSources? = null

    private fun ensureFilmSources(all: List<LibraryItem>): CachedFilmSources {
        val sVer = structuralVersion
        cachedFilmSources?.takeIf { it.items === all && it.structuralVersion == sVer }?.let { return it }
        val byId = HashMap<Long, LibraryItem>(all.size)
        for (it in all) byId.putIfAbsent(it.m.id, it)
        val built = CachedFilmSources(all, sVer, FilmSourceIndex(all, ::posterPathOf), byId)
        cachedFilmSources = built
        return built
    }

    private fun ensureFilmSourceIndex(all: List<LibraryItem>): FilmSourceIndex = ensureFilmSources(all).index

    fun filmSource(watchKey: String): FilmSource? {
        if (items.isEmpty()) ensureLoadedSync()
        val bar = watchKey.indexOf('|')
        if (bar <= 0 || bar + 1 >= watchKey.length) return null
        val magId = watchKey.substring(0, bar).toLongOrNull() ?: return null
        val path = watchKey.substring(bar + 1)
        val all = items
        val it = ensureFilmSources(all).byId[magId] ?: return null
        val file = it.m.files.firstOrNull { !it.isFolder && it.path == path } ?: return null
        return FilmSource(it, file)
    }

    internal fun roomVariantLibrary(
        localVariants: (String) -> List<ru.suslikovanora.media.core.party.PartyVariant> = { watchKey ->
            val src = filmSource(watchKey)
            if (src == null) emptyList()
            else filmSourcesOf(src.item, src.file, VersionGrouping.SameEdition)
                .map { variantFor(it.item, it.file) }
                .sortedByDescending { it.score }
        }
    ): ru.suslikovanora.media.player.RoomVariantLibrary = object : ru.suslikovanora.media.player.RoomVariantLibrary {
        override fun filmSource(watchKey: String): FilmSource? = this@LibraryStore.filmSource(watchKey)
        override fun hasMagnet(magnetId: Long): Boolean {
            if (items.isEmpty()) ensureLoadedSync()
            return ensureFilmSources(items).byId.containsKey(magnetId)
        }
        override fun isSeriesMagnet(magnetId: Long): Boolean {
            if (items.isEmpty()) ensureLoadedSync()
            val it = ensureFilmSources(items).byId[magnetId] ?: return false
            return it.playable is Playable.Series && !isCollection(it.playable, it.m)
        }
        override fun isMovieOrCollectionMagnet(magnetId: Long): Boolean {
            if (items.isEmpty()) ensureLoadedSync()
            val it = ensureFilmSources(items).byId[magnetId] ?: return false
            return isCollection(it.playable, it.m) || it.playable is Playable.Movie
        }
        override fun canMatchFilmProgress(keyA: String, keyB: String): Boolean? =
            this@LibraryStore.canMatchFilmProgress(keyA, keyB)
        override fun localVariantsFor(watchKey: String): List<ru.suslikovanora.media.core.party.PartyVariant> =
            localVariants(watchKey)
    }

    fun filmSourcesOf(
        targetItem: LibraryItem,
        targetFile: MFile,
        grouping: VersionGrouping = VersionGrouping.SameEdition
    ): List<FilmSource> {
        if (items.isEmpty()) ensureLoadedSync()
        val all = items
        if (all.isEmpty()) return emptyList()
        return ensureFilmSourceIndex(all).find(targetItem, targetFile, grouping)
    }

    fun filmSourcesOf(
        watchKey: String,
        grouping: VersionGrouping = VersionGrouping.SameEdition
    ): List<FilmSource> {
        val src = filmSource(watchKey) ?: return emptyList()
        return filmSourcesOf(src.item, src.file, grouping)
    }

    fun canMatchFilmProgress(keyA: String, keyB: String): Boolean? {
        if (items.isEmpty()) ensureLoadedSync()
        val all = items
        if (all.isEmpty()) return null
        val a = filmSource(keyA) ?: return null
        val b = filmSource(keyB) ?: return null
        val aCol = isCollection(a.item.playable, a.item.m)
        val bCol = isCollection(b.item.playable, b.item.m)
        val aMovie = a.item.playable is Playable.Movie
        val bMovie = b.item.playable is Playable.Movie
        if (!aCol && !bCol && !(aMovie && bMovie)) return null
        return ensureFilmSourceIndex(all).matches(a.item, a.file, b.item, b.file, VersionGrouping.SameEdition)
    }

    /**
     * Unified resume lookup for movies and collection parts, shared between PlaySheet and PlayerActivity.
     * Returns null for non-film entries (real TV series), allowing series episode matching to run as before.
     */
    internal fun resolveFilmWatch(
        watchKey: String,
        context: Context = app
    ): ru.suslikovanora.media.player.PlayerWatchProgress.Companion.ResolvedResume? {
        syncFromShared()
        if (items.isEmpty()) ensureLoadedSync()
        val src = filmSource(watchKey) ?: return null
        val isCol = isCollection(src.item.playable, src.item.m)
        if (!isCol && src.item.playable !is Playable.Movie) return null
        val posPrefs = CloudSync.prefs(context, "positions")
        val altKeys = filmSourcesOf(src.item, src.file, VersionGrouping.SameEdition)
            .map { watchKey(it.item.m.id, it.file) }
            .filter { it != watchKey }
        val direct = CloudSync.watchEntry(context, watchKey)
        return ru.suslikovanora.media.player.PlayerWatchProgress.resolveResumeProgress(
            targetKey = watchKey,
            alternativeKeys = altKeys,
            directWatch = direct,
            watchByKey = { k -> CloudSync.watchEntry(context, k) },
            storedPosByKey = { k -> posPrefs.getLong("w:$k", 0L).takeIf { it > 0L } },
            fallbackCandidates = { CloudSync.allWatchEntries(context) },
            allowFallbackCandidate = { cand -> canMatchFilmProgress(watchKey, cand.key) == true }
        )
    }

    fun variantFor(item: LibraryItem, file: MFile): ru.suslikovanora.media.core.party.PartyVariant {
        val suffix = if (isCollection(item.playable, item.m)) {
            val colTitle = titleOf(item).ifBlank { item.baseTitle }
            tr("player.iz_sbornika", "title" to colTitle)
        } else null
        return buildPartyVariant(item, file, serverProfiles[item.m.id], suffix)
    }

    fun versionsOf(magnetId: Long, grouping: VersionGrouping = VersionGrouping.SameEdition): List<LibraryItem> {
        if (items.isEmpty()) ensureLoadedSync()
        val all = items
        if (all.isEmpty()) return emptyList()
        val sVer = structuralVersion
        val cached = cachedVersions[grouping]?.takeIf { it.items === all && it.structuralVersion == sVer }
        if (cached != null) return cached.byId[magnetId].orEmpty()
        val (_, versionsMap) = groupVersions(all, grouping, ::posterPathOf)
        val byId = all.associateTo(HashMap(all.size)) { it.m.id to listOf(it) }
        for (group in versionsMap.values) for (version in group) byId[version.m.id] = group
        cachedVersions[grouping] = CachedVersions(all, sVer, byId)
        return byId[magnetId].orEmpty()
    }

    private val playerPrefs get() = CloudSync.prefs(app, "player_ui")

    internal fun seasonVersion(season: SeasonOptions, fallback: Long? = null): Long {
        for (id in season.sources.keys) {
            val saved = playerPrefs.getString("vmagnet:m$id:s${season.number}", null)?.toLongOrNull()
            if (saved != null && saved in season.sources) return saved
        }
        return fallback?.takeIf { it in season.sources } ?: season.sources.keys.first()
    }

    internal fun saveSeasonVersion(season: SeasonOptions, id: Long) {
        if (id !in season.sources) return
        playerPrefs.edit().apply {
            for (source in season.sources.keys) putString("vmagnet:m$source:s${season.number}", id.toString())
        }.apply()
    }

    internal fun preferredVersion(versions: List<LibraryItem>): LibraryItem? {
        val saved = versions.firstNotNullOfOrNull { version ->
            playerPrefs.getString("vmagnet:m${version.m.id}", null)
                ?: version.canonicalVersionPreferenceKey()?.let { playerPrefs.getString(it, null) }
        } ?: versions.firstOrNull()?.let { titleKey(it.baseTitle) }?.takeIf { it.isNotBlank() }
            ?.let { playerPrefs.getString("vmagnet:$it", null) }
        versions.firstOrNull { it.m.id == saved?.toLongOrNull() && it.m.ready }?.let { return it }
        return versions.asSequence().filter { it.m.ready }.mapNotNull { item ->
            val watched = when (val playable = item.playable) {
                is Playable.Movie -> watchInfo(watchKey(item.m.id, playable.file))
                is Playable.Series -> lastWatched(item.m)?.second
                Playable.None -> null
            }
            watched?.let { item to it.at }
        }.maxByOrNull { it.second }?.first
    }

    internal fun savePreferredVersion(versions: List<LibraryItem>, item: LibraryItem) {
        val id = item.m.id.toString()
        playerPrefs.edit().apply {
            versions.firstOrNull()?.let { titleKey(it.baseTitle) }?.takeIf { it.isNotBlank() }?.let { putString("vmagnet:$it", id) }
            item.canonicalVersionPreferenceKey()?.let { putString(it, id) }
            for (release in versions) putString("vmagnet:m${release.m.id}", id)
        }.apply()
    }

    private fun notePoster(key: String, path: String, bump: Boolean = true): Boolean {
        sharedPosterPaths[key] = path
        if (posterPaths.put(key, path) != path) {
            if (bump) posterVersion++
            return true
        }
        return false
    }

    // The Russian title TMDB has for a poster query (the server's title_ru): a tile shows it unless the AI's one was accepted
    private val ruTitles = java.util.concurrent.ConcurrentHashMap<String, String>()
    /** What the tile says under the poster (reads frozen structural snapshot for stable sorting & search). */
    fun titleOf(item: LibraryItem): String = tileTitle(item) { catalogRuTitles[posterCacheKey(it, item.m)] }
    /** Visual caption shown on a tile (updates immediately even while structural reordering is deferred). */
    fun displayTitleOf(item: LibraryItem): String = tileTitle(item) { ruTitles[posterCacheKey(it, item.m)] }
    /** Grows when a title changes: the sorted / searched list depends on them. */
    var titleVersion by mutableStateOf(0)
        private set

    private fun noteTitle(key: String, t: String, bump: Boolean = true): Boolean {
        val changed = if (t.isEmpty()) ruTitles.remove(key) != null else ruTitles.put(key, t) != t
        if (changed && bump) titleVersion++
        return changed
    }

    private fun recordTitle(key: String, j: JSONObject, bump: Boolean = true): Boolean {
        val t = j.optString("title_ru").takeIf { j.has("title_ru") && !j.isNull("title_ru") }?.trim().orEmpty()
        titlePrefs.edit().putString(key, "${System.currentTimeMillis()}|$t").apply()
        return noteTitle(key, t, bump)
    }

    /** Loads the saved title; false when it is missing or old (a found title is kept 30 days, «none» 3). */
    private fun titleKnown(key: String, bump: Boolean = true): Pair<Boolean, Boolean> {
        val v = titlePrefs.getString(key, null) ?: return false to false
        val t = v.substringAfter('|', "")
        val changed = if (t.isNotEmpty()) noteTitle(key, t, bump) else false
        return isTitleCacheFresh(v, System.currentTimeMillis()) to changed
    }

    fun cachedPoster(queries: List<String>, magnet: Magnet? = null, collectionScope: Boolean = false): String? {
        for (q in queries) {
            val key = posterCacheKey(q, magnet)
            val mem = synchronized(posterMemory) { posterMemory[key] }
            if (mem != null) return Api.BASE + mem
            val confirmed = posterPaths[key]
            if (confirmed != null) return Api.BASE + confirmed
            val prov = provisionalPosters[key]
            if (prov != null) return Api.BASE + prov
            if (collectionScope) {
                val stored = posterPrefs.getString(key, null) ?: continue
                val parsed = parseStoredPosterEntry(stored)
                if (parsed.url != null && isPosterCacheFresh(parsed, true, minPosterMatcherVersion, System.currentTimeMillis())) {
                    return Api.BASE + parsed.url
                }
            }
        }
        return null
    }

    suspend fun poster(queries: List<String>, magnet: Magnet? = null, collectionScope: Boolean = false): String? {
        for (q in queries) {
            val url = posterFor(q, magnet, collectionScope)
            if (url != null) return (Api.BASE + url).also { markShown(it) }
        }
        return null
    }

    // ---- poster pictures not shown for 7 days are deleted (Coil's own cache only has a size limit) ----
    private val posterShown = app.getSharedPreferences("posters_shown", Context.MODE_PRIVATE)
    private var postersPruned = false

    private fun markShown(url: String) {
        val now = System.currentTimeMillis()
        if (now - posterShown.getLong(url, 0L) > 6 * 3_600_000L) posterShown.edit().putLong(url, now).apply()
    }

    /** Once per start: pictures no tile showed for 7 days leave the disk cache (downloaded again when needed). */
    @OptIn(coil.annotation.ExperimentalCoilApi::class)
    private suspend fun prunePosters() = withContext(Dispatchers.IO) {
        if (postersPruned) return@withContext
        postersPruned = true
        val cache = runCatching { Posters.loader(app).diskCache }.getOrNull() ?: return@withContext
        val now = System.currentTimeMillis()
        val shown = posterShown.all
        val edit = posterShown.edit()
        // Pictures cached before this version have no mark yet: they count from now.
        posterPrefs.all.values.mapNotNull { (it as? String)?.substringAfter('|', "")?.ifBlank { null } }
            .map { Api.BASE + it }.filter { it !in shown }.forEach { edit.putLong(it, now) }
        var n = 0
        for ((url, at) in shown) {
            if (now - ((at as? Long) ?: now) <= POSTER_UNUSED_MS) continue
            runCatching { cache.remove(url) }; edit.remove(url); n++
        }
        edit.apply()
        if (n > 0) ru.suslikovanora.media.AppLog.write("posters: $n picture(s) not shown for 7 days removed from the cache")
    }

    private fun posterLookupPath(query: String, magnet: Magnet?, collectionScope: Boolean = false): String {
        val context = magnet?.let { "&magnetId=${it.id}" }.orEmpty()
        val scope = if (collectionScope) "&scope=collection" else ""
        return "/api/poster?q=" + URLEncoder.encode(query, "UTF-8") + context + scope
    }

    private fun posterReqKey(query: String, magnet: Magnet?, collectionScope: Boolean): String =
        (if (collectionScope) "c|" else "m|") + posterCacheKey(query, magnet)

    private fun isRetryablePosterError(e: Exception): Boolean = when (e) {
        is Api.HttpError -> e.code == 429 || e.code == 502 || e.code == 503 || e.code == 504
        is java.net.SocketTimeoutException, is java.io.IOException -> true
        else -> false
    }

    private fun recordPosterRetry(
        reqKey: String,
        query: String,
        magnet: Magnet?,
        collectionScope: Boolean,
        genreNeeded: Boolean
    ) {
        val gen = sessionGen
        val delayMs = synchronized(posterRetryLock) {
            val attempt = (posterAttempts[reqKey] ?: 0) + 1
            posterAttempts[reqKey] = attempt
            if (attempt > maxPosterRetries) return
            val delay = posterRetryDelayMs(attempt)
            posterRetryAfter[reqKey] = System.currentTimeMillis() + delay
            if (posterRetryJobs[reqKey]?.isActive == true) return
            delay
        }
        val job = eventsScope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            delay(delayMs)
            synchronized(posterRetryLock) { posterRetryJobs.remove(reqKey) }
            if (gen != sessionGen || authenticated == false) return@launch
            posterFor(query, magnet, collectionScope = collectionScope, refreshMetadata = !collectionScope, genreNeeded = genreNeeded)
        }
        val started = synchronized(posterRetryLock) {
            if (gen != sessionGen || authenticated == false || posterRetryJobs[reqKey]?.isActive == true) {
                false
            } else {
                posterRetryJobs[reqKey] = job
                true
            }
        }
        if (started) job.start() else job.cancel()
    }

    private suspend fun posterFor(
        query: String,
        magnet: Magnet?,
        collectionScope: Boolean = false,
        refreshMetadata: Boolean = false,
        genreNeeded: Boolean = true
    ): String? {
        val key = posterCacheKey(query, magnet)
        val reqKey = posterReqKey(query, magnet, collectionScope)
        val gen = sessionGen
        val now = System.currentTimeMillis()

        // Separate artwork availability from metadata freshness (missing Russian title / expired genre).
        val storedPoster = posterPrefs.getString(key, null)?.let(::parseStoredPosterEntry)
        val freshStoredPoster = storedPoster?.takeIf { isPosterCacheFresh(it, collectionScope, minPosterMatcherVersion, now) }
        val (imageFresh, cachedUrl) = synchronized(posterMemory) {
            val memContains = posterMemory.containsKey(key)
            val url = posterMemory[key] ?: freshStoredPoster?.url?.also { posterMemory[key] = it } ?: posterPaths[key]
            (freshStoredPoster != null || memContains) to url
        }

        val titleFresh = collectionScope || isTitleCacheFresh(titlePrefs.getString(key, null), now)
        val genreFresh = collectionScope || !genreNeeded || isGenreCacheFresh(animPrefs.getString(key, null), now)
        val metaFresh = titleFresh && genreFresh

        val retryAt = synchronized(posterRetryLock) { posterRetryAfter[reqKey] ?: 0L }
        if (!shouldFetchPoster(imageFresh, metaFresh, refreshMetadata, retryAt, now)) {
            return cachedUrl ?: provisionalPosters[key]
        }

        // Deduplicate concurrent visible-tile and background warmup requests on the same key.
        val (own, existing) = synchronized(posterInflight) {
            val active = posterInflight[reqKey]
            if (active != null) null to active
            else CompletableDeferred<String?>().also { posterInflight[reqKey] = it } to null
        }
        if (existing != null) return existing.await()

        val deferred = own!!
        var url: String? = posterPaths[key] ?: provisionalPosters[key]
        try {
            val j = posterGate.withPermit {
                Api.get(posterLookupPath(query, magnet, collectionScope))
            }
            if (gen != sessionGen || authenticated == false) return url
            val provisional = j.optBoolean("lookupUnavailable") || j.optBoolean("provisional")
            val found = j.optString("poster").takeIf { it.startsWith("/api/poster/img/") }
            if (provisional) {
                // Keep confirmed metadata untouched; display provisional artwork without blocking delayed retries.
                if (found != null && !posterPaths.containsKey(key)) {
                    provisionalPosters[key] = found
                    url = found
                    visualVersion++
                }
                recordPosterRetry(reqKey, query, magnet, collectionScope, genreNeeded)
            } else {
                val oldRetryJob = synchronized(posterRetryLock) {
                    posterAttempts.remove(reqKey)
                    posterRetryAfter.remove(reqKey)
                    posterRetryJobs.remove(reqKey)
                }
                oldRetryJob?.cancel()
                provisionalPosters.remove(key)
                var changed = false
                if (!collectionScope) {
                    if (j.has("animation")) {
                        changed = recordAnimation(key, j, bump = false) || changed
                    }
                    changed = recordTitle(key, j, bump = false) || changed
                }
                val ver = j.optInt("matcher_version", 0).takeIf { it > 0 } ?: minPosterMatcherVersion
                val persistUrl = found ?: posterPaths[key]
                posterPrefs.edit().putString(key, "${System.currentTimeMillis()}|${persistUrl.orEmpty()}||v$ver").apply()
                synchronized(posterMemory) { posterMemory[key] = persistUrl }
                url = persistUrl
                if (!collectionScope && persistUrl != null) {
                    changed = notePoster(key, persistUrl, bump = false) || changed
                }
                if (changed) markRefinementDirty()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (gen == sessionGen && authenticated != false && isRetryablePosterError(e)) {
                recordPosterRetry(reqKey, query, magnet, collectionScope, genreNeeded)
            }
        } finally {
            synchronized(posterInflight) {
                if (posterInflight[reqKey] === deferred) posterInflight.remove(reqKey)
            }
            deferred.complete(url)
        }
        return url
    }

    // ---- the TV banner «Продолжить просмотр»: wide picture, title logo, description, year, rating (from /api/poster) ----
    /** Urls are absolute (Coil loads them with the API's HTTP client). */
    class HeroInfo(
        val backdrop: String?, val logo: String?, val overview: String?, val year: String?,
        val rating: Double?, val title: String?,
        val details: ru.suslikovanora.media.core.PosterDetails, val hasCurrentSchema: Boolean,
        val poster: String?, val collectionTitle: String?
    )

    private data class CachedHero(val at: Long, val info: HeroInfo)
    private val heroes = java.util.concurrent.ConcurrentHashMap<String, CachedHero>()
    private val heroRefreshAfter = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private val heroInflight = HashMap<String, CompletableDeferred<HeroInfo?>>()
    private val collectionPosterCoordinator = CollectionPosterCoordinator(maxCandidates = 3)
    private val heroCacheSchema = 1
    private val minHeroDetailsVersion = 4
    private val minPosterMatcherVersion = 4

    private fun parseHero(json: JSONObject): HeroInfo? {
        fun image(key: String) = (json.opt(key) as? String)?.takeIf { it.startsWith("/api/poster/img/") }?.let { Api.BASE + it }
        fun text(key: String) = (json.opt(key) as? String)?.ifBlank { null }
        val details = ru.suslikovanora.media.core.PosterDetails.parse(json)
        val hasCurrentServerVersion = json.optInt("details_version") >= minHeroDetailsVersion &&
            (!json.has("matcher_version") || json.optInt("matcher_version") >= minPosterMatcherVersion)
        val info = HeroInfo(image("backdrop"), image("logo"), text("overview"), text("year") ?: (json.opt("year") as? Number)?.toString(),
            json.optDouble("rating", 0.0).takeIf { it.isFinite() && it > 0.0 }, text("title"), details,
            json.optInt("_android_hero_schema") == heroCacheSchema && hasCurrentServerVersion,
            image("poster"), text("title_ru") ?: text("original"))
        return info.takeIf {
            it.backdrop != null || it.logo != null || it.overview != null || it.title != null || it.rating != null ||
                details.cast != null || details.directors != null || details.creators != null || details.country != null ||
                details.runtime != null || details.genres.isNotEmpty() || it.collectionTitle != null
        }
    }

    private fun readHero(key: String): CachedHero? {
        val now = System.currentTimeMillis()
        heroes[key]?.takeIf { now - it.at < HERO_TTL_MS }?.let { return it }
        val stored = heroPrefs.getString(key, null) ?: return null
        val at = stored.substringBefore('|').toLongOrNull() ?: return null
        if (now - at >= HERO_TTL_MS) return null
        val info = runCatching { parseHero(JSONObject(stored.substringAfter('|', ""))) }.getOrNull() ?: return null
        return CachedHero(at, info).also { heroes[key] = it }
    }

    /** [season] > 0: that season's year, description and rating (the server asks TMDB for the season). */
    fun cachedHero(queries: List<String>, season: Int = 0, magnet: Magnet? = null): HeroInfo? =
        queries.firstNotNullOfOrNull { readHero(heroKey(it, season, magnet = magnet))?.info }

    private fun heroKey(q: String, season: Int, collectionPart: Boolean = false, magnet: Magnet? = null) = when {
        collectionPart && magnet != null -> "magnet:${magnet.id}|part|" + q.lowercase()
        collectionPart -> "part|" + q.lowercase()
        season > 0 -> posterCacheKey(q, magnet) + "|s" + season
        else -> posterCacheKey(q, magnet)
    }

    private fun partQueries(file: MFile): List<String> {
        file.meta?.takeIf { it.source == "ai" }?.posterQueries?.takeIf { it.isNotEmpty() }?.let { return it }
        val base = file.name.ifBlank { file.path.substringAfterLast('/').substringAfterLast('\\') }
        val hasLetters = base.any { it.isLetter() }
        return listOf(if (hasLetters || file.path.isBlank()) base else file.path)
    }

    fun cachedCollectionHero(file: MFile, magnet: Magnet? = null): HeroInfo? {
        val aiFilm = file.meta?.source == "ai"
        val scopedMagnet = if (aiFilm) null else magnet
        return partQueries(file).firstNotNullOfOrNull { q ->
            readHero(heroKey(q, 0, true, scopedMagnet))?.info
                ?: if (scopedMagnet != null) readHero(heroKey(q, 0, true, null))?.info else null
        }
    }

    suspend fun collectionHero(file: MFile, magnet: Magnet? = null): HeroInfo? {
        val aiFilm = file.meta?.source == "ai"
        val scopedMagnet = if (aiFilm) null else magnet
        return hero(partQueries(file), collectionPart = true, magnet = scopedMagnet)
    }

    /** Cache-only poster lookup for one film of a collection (never starts network requests). */
    fun cachedFilmPoster(item: LibraryItem, file: MFile): String? {
        file.meta?.poster?.takeIf { it.startsWith("/api/poster/img/") }?.let { return Api.BASE + it }
        cachedCollectionHero(file, item.m)?.poster?.takeIf { it.isNotBlank() }?.let { return it }
        for (q in continueItemPosterQueries(item, file)) {
            val scopedKey = posterCacheKey(q, item.m)
            val plainKey = q.lowercase()
            val (scopedMem, plainMem) = synchronized(posterMemory) {
                posterMemory[scopedKey] to posterMemory[plainKey]
            }
            val scoped = scopedMem ?: posterPaths[scopedKey]
            if (!scoped.isNullOrBlank()) return Api.BASE + scoped
            val plain = plainMem ?: posterPaths[plainKey]
            if (!plain.isNullOrBlank()) return Api.BASE + plain
        }
        return null
    }

    /** Cache-only collection fallback poster: first cached poster among first 3 main non-duplicate films. */
    fun cachedCollectionFallbackPoster(item: LibraryItem): String? {
        if (!isCollection(item.playable, item.m)) return null
        return collectionFallbackCandidates(item, 3).firstNotNullOfOrNull { cachedFilmPoster(item, it) }
    }

    /**
     * Resolves a display-only fallback poster for a collection using the first 3 main non-duplicate films.
     * Never writes the result into [posterPaths], [posterMemory], [posterPrefs], [ruTitles], or [Animation].
     */
    suspend fun collectionFallbackPoster(item: LibraryItem): String? {
        if (!isCollection(item.playable, item.m)) return null
        val candidates = collectionFallbackCandidates(item, 3)
        if (candidates.isEmpty()) return null
        val key = "${item.m.id}|${item.m.tid}|${candidates.joinToString("\n") { it.path }}"
        return collectionPosterCoordinator.resolve(
            key = key,
            candidates = candidates,
            cachedPosterOf = { cachedFilmPoster(item, it) },
            fetchPosterOf = { file -> collectionHero(file, item.m)?.poster }
        )
    }

    /** Upgrade old entries while callers keep showing any artwork already in the cache. */
    suspend fun hero(queries: List<String>, season: Int = 0, collectionPart: Boolean = false, magnet: Magnet? = null): HeroInfo? {
        var fallback: HeroInfo? = null
        for (q in queries) {
            val key = heroKey(q, season, collectionPart, magnet)
            val cached = readHero(key)?.info
            if (cached?.hasCurrentSchema == true) return cached
            if (fallback == null) {
                fallback = cached ?: if (collectionPart && magnet != null) readHero(heroKey(q, season, true, null))?.info else null
            }
            val inflight = heroInflight[key]
            if (inflight != null) {
                val joined = inflight.await()
                if (joined != null) return joined
                continue
            }
            val now = System.currentTimeMillis()
            if (now < (heroRefreshAfter[key] ?: 0L)) continue
            heroRefreshAfter[key] = now + 60_000L
            val own = CompletableDeferred<HeroInfo?>()
            heroInflight[key] = own
            var result: HeroInfo? = null
            val gen = sessionGen
            try {
                val json = posterGate.withPermit {
                    Api.get("/api/poster?hero=1&q=" + URLEncoder.encode(q, "UTF-8") +
                        (if (collectionPart) "&part=1" else if (season > 0) "&season=$season" else "") +
                        magnet?.let { "&magnetId=${it.id}" }.orEmpty())
                }
                if (gen != sessionGen || authenticated == false) return null
                val provisional = json.optBoolean("lookupUnavailable") || json.optBoolean("provisional")
                if (provisional && collectionPart) {
                    heroRefreshAfter[key] = System.currentTimeMillis() + 1_000L
                }
                var metaChanged = false
                if (!collectionPart && !provisional && json.has("animation")) {
                    metaChanged = recordAnimation(posterCacheKey(q, magnet), json, bump = false) || metaChanged
                }
                if (!collectionPart && !provisional && json.has("title_ru") && !json.isNull("title_ru")) {
                    metaChanged = recordTitle(posterCacheKey(q, magnet), json, bump = false) || metaChanged
                }
                if (!collectionPart && !provisional && magnet != null) {
                    json.optString("poster").takeIf { it.startsWith("/api/poster/img/") }?.let { posterUrl ->
                        val pKey = posterCacheKey(q, magnet)
                        val ver = json.optInt("matcher_version", 0).takeIf { it > 0 } ?: minPosterMatcherVersion
                        posterPrefs.edit().putString(pKey, "${System.currentTimeMillis()}|$posterUrl||v$ver").apply()
                        synchronized(posterMemory) { posterMemory[pKey] = posterUrl }
                        provisionalPosters.remove(pKey)
                        metaChanged = notePoster(pKey, posterUrl, bump = false) || metaChanged
                    }
                }
                if (metaChanged) markRefinementDirty()
                val info = parseHero(json) ?: continue
                if (!provisional) {
                    json.put("_android_hero_schema", heroCacheSchema)
                    val at = System.currentTimeMillis()
                    heroes[key] = CachedHero(at, info)
                    heroPrefs.edit().putString(key, "$at|$json").apply()
                }
                result = info
                return info
            } catch (e: CancellationException) {
                heroRefreshAfter.remove(key)
                throw e
            } catch (_: Exception) {
            } finally {
                if (heroInflight[key] === own) heroInflight.remove(key)
                own.complete(result)
            }
        }
        return fallback
    }

    // ---- Dolby Vision / HDR / DTS marks: the server looks into the file (ffprobe, kept until the film is deleted) ----
    private val serverTags = java.util.concurrent.ConcurrentHashMap<Long, List<String>>()
    val serverProfiles = java.util.concurrent.ConcurrentHashMap<Long, ru.suslikovanora.media.core.party.PartyVariant>()
    var tagsVersion by mutableStateOf(0)
        private set
    // The guess by the names runs regexes over every file of the torrent: once per film, not at every look at a tile
    private val guessedTags = java.util.concurrent.ConcurrentHashMap<Long, List<String>>()
    fun tagsOf(item: LibraryItem): List<String> = serverTags[item.m.id] ?: guessedTags.getOrPut(item.m.id) { itemTags(item) }

    /** The server analyses new films one by one in the background: ask again while it has some left. */
    suspend fun refreshTags() {
        val gen = sessionGen
        repeat(40) {
            if (gen != sessionGen || authenticated == false) return
            val j = try { Api.get("/api/tags") } catch (e: CancellationException) { throw e } catch (_: Exception) { return }
            if (gen != sessionGen || authenticated == false) return
            var changed = false
            val tags = j.optJSONObject("tags")
            if (tags != null) for (k in tags.keys()) {
                val a = tags.optJSONArray(k) ?: continue
                val id = k.toLongOrNull() ?: continue
                val list = (0 until a.length()).map { a.getString(it) }
                if (serverTags.put(id, list) != list) changed = true
                sharedServerTags[id] = list
            }
            val profiles = j.optJSONObject("profiles")
            if (profiles != null) for (k in profiles.keys()) {
                val p = profiles.optJSONObject(k) ?: continue
                val id = k.toLongOrNull() ?: continue
                val flagsArr = p.optJSONArray("hardware_flags")
                val flags = ArrayList<String>()
                if (flagsArr != null) for (fi in 0 until flagsArr.length()) flags += flagsArr.optString(fi)
                val prof = ru.suslikovanora.media.core.party.PartyVariant(
                    key = p.optString("key"),
                    label = p.optString("label"),
                    quality = p.optString("resolution").ifBlank { p.optString("quality", "") },
                    audio = p.optString("audio_tech").ifBlank { p.optString("audio", "Stereo") },
                    bitrate = p.optDouble("bitrate_mbps", p.optDouble("bitrate", 0.0)),
                    offsetMs = p.optLong("offset_ms", 0L),
                    score = p.optInt("score", 0),
                    hardwareFlags = flags
                )
                if (serverProfiles.put(id, prof) != prof) changed = true
                sharedServerProfiles[id] = prof
            }
            if (changed) {
                tagsVersion++
                visualVersion++
            }
            if (j.optInt("pending", 0) <= 0) return
            kotlinx.coroutines.delay(30_000)
        }
    }

    /**
     * Fills what needs the server's idea of every film: [Animation] (TMDB genre) to classify cartoons.
     * First from the saved answers, then asks about the films it has not seen (slowly, a limited number per run).
     * Films whose release name already says "мульт" / Pixar / anime need no genre lookup.
     */
    suspend fun classifyAnimation() {
        val gen = sessionGen
        val todo = ArrayList<Triple<String, Magnet, Boolean>>()
        val refreshGenres = ArrayList<Triple<String, Magnet, Boolean>>()
        val now = System.currentTimeMillis()
        var loadedFromCache = false
        for (item in items) {
            if (!item.m.ready) continue
            var genreKnown = isCartoon(item) || isAnime(item)
            var genreNeedsRefresh = false
            var posterKnown = false
            val meta = item.m.meta
            var titleFresh = meta?.authoritative == true && (!meta.title.isNullOrBlank() || !meta.titleRu.isNullOrBlank())
            for (q in item.posterQueries) {
                val key = posterCacheKey(q, item.m)
                val (fresh, tChg) = titleKnown(key, bump = false)
                if (fresh) titleFresh = true
                if (tChg) loadedFromCache = true
                posterPrefs.getString(key, null)?.substringAfter('|', "")?.substringBefore('|')?.takeIf { it.startsWith("/api/poster/img/") }?.let {
                    if (notePoster(key, it, bump = false)) loadedFromCache = true
                    posterKnown = true
                }
                animPrefs.getString(key, null)?.let { v ->
                    val code = v.substringAfter('|', "")
                    Animation.record(key, code, bump = false)
                    if (!isGenreCacheFresh(v, now)) {
                        genreNeedsRefresh = true
                        refreshGenres += Triple(q, item.m, true)
                    }
                    genreKnown = true
                }
            }
            if (!genreKnown || !posterKnown || !titleFresh) {
                item.posterQueries.firstOrNull()?.let { todo += Triple(it, item.m, !genreKnown || genreNeedsRefresh) }
            }
        }
        if (loadedFromCache) markRefinementDirty()
        val queue = (refreshGenres + todo).distinctBy { (q, m, _) -> posterCacheKey(q, m) }
        if (queue.isEmpty()) return
        // Give visible tiles and hero banners 2.5 s of uncontested posterGate / HTTP/1.1 sockets on startup
        kotlinx.coroutines.delay(2_500)
        if (gen != sessionGen || authenticated == false) return
        // Resumable warmup over the entire queue (no 80-item cap) with a request budget per interval.
        var offset = 0
        while (offset < queue.size && gen == sessionGen && authenticated != false) {
            val end = minOf(offset + classifyBudgetPerInterval, queue.size)
            val batch = queue.subList(offset, end)
            val nextIndex = java.util.concurrent.atomic.AtomicInteger(0)
            kotlinx.coroutines.coroutineScope {
                repeat(minOf(backgroundPosterWorkers, batch.size)) {
                    launch {
                        while (gen == sessionGen && authenticated != false) {
                            val idx = nextIndex.getAndIncrement()
                            if (idx >= batch.size) break
                            val (q, magnet, genreNeeded) = batch[idx]
                            posterFor(q, magnet, collectionScope = false, refreshMetadata = true, genreNeeded = genreNeeded)
                        }
                    }
                }
            }
            offset = end
            if (offset < queue.size) kotlinx.coroutines.delay(classifyIntervalMs)
        }
    }

    // ---- video info line ("1920×1080 · 12 Мбит/с · HEVC · 23.98 fps"), like on the website ----
    // The server runs ffprobe on the remote file, so analyses go strictly one at a time and only for tiles on
    // screen. A result is kept forever (the file does not change); a server-side failure is not retried for 6 h.
    private val mediaPrefs = app.getSharedPreferences("media_info", Context.MODE_PRIVATE)
    private val probeLock = Mutex()
    private val mediaInflight = HashMap<String, CompletableDeferred<String>>()

    /** Ready line for the tile, or null when it still has to be analysed. */
    private val mediaMemory = java.util.concurrent.ConcurrentHashMap<String, String>()

    /** The line if this start already had it (no disk, no parsing): what a tile may ask for while it is being composed. */
    fun memoryMediaLine(magnetId: Long, file: MFile): String? = mediaMemory["$magnetId|${file.path}"]

    fun cachedMediaLine(magnetId: Long, file: MFile): String? {
        mediaMemory["$magnetId|${file.path}"]?.let { return it }
        val raw = mediaPrefs.getString("$magnetId|${file.path}", null) ?: return null
        val j = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        val failedAt = j.optLong("failedAt", 0L)
        if (failedAt > 0L) return if (System.currentTimeMillis() - failedAt < 6 * 3_600_000L) MEDIA_UNKNOWN else null
        return formatMediaInfo(j).also { mediaMemory["$magnetId|${file.path}"] = it }
    }

    suspend fun mediaLine(magnetId: Long, file: MFile): String {
        cachedMediaLine(magnetId, file)?.let { return it }
        val link = file.link ?: return MEDIA_UNKNOWN
        val key = "$magnetId|${file.path}"
        mediaInflight[key]?.let { return it.await() } // main thread only, like the posters
        val own = CompletableDeferred<String>()
        mediaInflight[key] = own
        var line = MEDIA_UNKNOWN
        try {
            val meta = probeLock.withLock {
                Api.post("/api/media-metadata", JSONObject().put("link", link).put("magnetId", magnetId).put("path", file.path))
                    .optJSONObject("metadata")
            }
            if (meta != null) {
                mediaPrefs.edit().putString(key, meta.toString()).apply()
                line = formatMediaInfo(meta)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Api.HttpError) {
            // The server could not analyse the file: do not retry on every screen open.
            if (e.code >= 500) mediaPrefs.edit().putString(key, JSONObject().put("failedAt", System.currentTimeMillis()).toString()).apply()
        } catch (e: Exception) {
            // no network: not remembered
        } finally {
            mediaInflight.remove(key)
            own.complete(line)
        }
        return line
    }

    // ---- watch progress written by the player (prefs "watch": "magnetId|path" -> "pos|len|at") ----
    private val watchPrefs get() = CloudSync.prefs(app, "watch")
    /** All of the prefs read in one pass, never changed after: a reset swaps in a new one, so no reader sees half of it. */
    private class WatchSnap(val byKey: Map<String, WatchInfo>, val magnets: Set<Long>)
    @Volatile private var watchSnap: WatchSnap? = null
    private val watchLock = Any()
    private var watchGen = 0 // under watchLock: a load started before a reset does not publish its (old) result
    /** Bumped when the app comes back from the player, so tiles re-read their progress. */
    var watchVersion by mutableStateOf(0)
        private set
    fun bumpWatch() {
        invalidateWatch()
        watchVersion++
    }

    private fun invalidateWatch() = synchronized(watchLock) { watchGen++; watchSnap = null }

    private fun watchSnapshot(): WatchSnap {
        watchSnap?.let { return it }
        val gen = synchronized(watchLock) { watchGen }
        val byKey = HashMap<String, WatchInfo>()
        val magnets = HashSet<Long>()
        for ((k, v) in watchPrefs.all) {
            val s = v as? String ?: continue
            val parts = s.split('|')
            if (parts.size < 3) continue
            val pos = parts[0].toLongOrNull() ?: continue
            val len = parts[1].toLongOrNull() ?: 0L
            val at = parts[2].toLongOrNull() ?: 0L
            byKey[k] = WatchInfo(pos, len, at)
            k.substringBefore('|').toLongOrNull()?.let { magnets += it }
        }
        val snap = WatchSnap(byKey, magnets)
        synchronized(watchLock) { if (gen == watchGen) watchSnap = snap }
        return snap
    }

    fun watchInfo(key: String): WatchInfo? = watchSnapshot().byKey[key]

    /** Most recently watched file of a torrent (to pre-select the episode and show "Продолжить"). */
    fun lastWatched(m: Magnet): Pair<MFile, WatchInfo>? {
        val snap = watchSnapshot()
        if (m.id !in snap.magnets) return null
        var best: Pair<MFile, WatchInfo>? = null
        for (f in m.files) {
            if (f.isFolder) continue
            val w = snap.byKey[watchKey(m.id, f)] ?: continue
            if (best == null || w.at > best.second.at) best = f to w
        }
        return best
    }

    // ---- continue watching hidden entries ----
    private val continueHiddenPrefs = app.getSharedPreferences("continue_hidden", Context.MODE_PRIVATE)
    fun hideContinue(ids: List<Long>) {
        val now = System.currentTimeMillis()
        continueHiddenPrefs.edit().apply { ids.forEach { putLong(it.toString(), now) } }.apply()
        bumpWatch()
    }
    fun continueHiddenAt(id: Long): Long = continueHiddenPrefs.getLong(id.toString(), 0L)

    // ---- cleaning up after films that left the library (after every successful refresh) ----
    /**
     * Posters (and their picture files, unless another tile shows the same one), the video info line, watch
     * progress, the resume place, the last episode, and a reserve still kept on disk — of films no longer in the list.
     */
    @OptIn(coil.annotation.ExperimentalCoilApi::class)
    private suspend fun cleanUp(list: List<LibraryItem>) = withContext(Dispatchers.IO) {
        invalidateWatch()
        episodeMemory.clear()
        val keep = LibraryKeep(list)
        if (!keep.usable) return@withContext
        var n = 0
        fun prune(prefs: android.content.SharedPreferences, keepIt: (String) -> Boolean) {
            val gone = prefs.all.keys.filterNot(keepIt)
            if (gone.isEmpty()) return
            prefs.edit().apply { gone.forEach { remove(it) } }.apply()
            n += gone.size
        }
        fun url(v: Any?) = (v as? String)?.substringAfter('|', "")?.ifBlank { null }
        val posters = posterPrefs.all
        val keptUrls = posters.filterKeys { keep.keepsPoster(it) }.values.mapNotNullTo(HashSet()) { url(it) }
        val goneUrls = posters.filterKeys { !keep.keepsPoster(it) }.values.mapNotNull { url(it) }.filter { it !in keptUrls }
        prune(posterPrefs, keep::keepsPoster)
        prune(animPrefs, keep::keepsPoster)
        prune(titlePrefs, keep::keepsPoster)
        runCatching { Posters.loader(app).diskCache?.let { cache -> goneUrls.forEach { u -> cache.remove(Api.BASE + u) } } }
        if (goneUrls.isNotEmpty()) posterShown.edit().apply { goneUrls.forEach { remove(Api.BASE + it) } }.apply()
        prune(mediaPrefs, keep::keepsKey)
        prune(watchPrefs, keep::keepsKey)
        prune(episodePrefs, keep::keepsKey)
        prune(CloudSync.prefs(app, "positions")) { !it.startsWith("w:") || keep.keepsKey(it) }
        val reserves = BurstProxy.forgetRetired { it in keep.links }
        if (n + reserves > 0) ru.suslikovanora.media.AppLog.write(
            "library cleanup: $n entries and ${goneUrls.size} poster(s) of films no longer in the library, $reserves reserve(s) on disk")
    }

    // ---- last chosen episode per torrent ----
    private val episodeMemory = java.util.concurrent.ConcurrentHashMap<Long, String>()
    fun lastEpisode(id: Long): String? = episodeMemory[id] ?: episodePrefs.getString(id.toString(), null)?.also { episodeMemory[id] = it }
    fun saveEpisode(id: Long, path: String) {
        episodeMemory[id] = path
        episodePrefs.edit().putString(id.toString(), path).apply()
    }

    init {
        if (sharedItems.isNotEmpty()) {
            magnets = sharedMagnets
            items = sharedItems
        }
        if (sharedPosterPaths.isNotEmpty()) {
            posterPaths.putAll(sharedPosterPaths)
        } else {
            loadCachedAnimationFlags()
            for ((k, v) in posterPrefs.all) {
                val url = (v as? String)?.substringAfter('|', "")?.substringBefore('|')?.takeIf { it.startsWith("/api/poster/img/") } ?: continue
                posterPaths[k] = url
                sharedPosterPaths[k] = url
            }
        }
        catalogPosters = HashMap(posterPaths)
        catalogRuTitles = HashMap(ruTitles)
        if (sharedServerTags.isNotEmpty()) serverTags.putAll(sharedServerTags)
        if (sharedServerProfiles.isNotEmpty()) serverProfiles.putAll(sharedServerProfiles)
    }
}
