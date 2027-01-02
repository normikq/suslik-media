package ru.suslikovanora.media.player

import android.os.Handler
import android.os.SystemClock
import ru.suslikovanora.media.AppLog
import ru.suslikovanora.media.core.FilmSource
import ru.suslikovanora.media.core.LibraryItem
import ru.suslikovanora.media.core.MFile
import ru.suslikovanora.media.core.Playable
import ru.suslikovanora.media.core.clockText
import ru.suslikovanora.media.core.effectiveFilmEdition
import ru.suslikovanora.media.core.isCollection
import ru.suslikovanora.media.core.matchesRoomMovieId
import ru.suslikovanora.media.core.normalizeFilmEdition
import ru.suslikovanora.media.core.parseEdition
import ru.suslikovanora.media.core.roomMovieId
import ru.suslikovanora.media.core.party.PartyFileRef
import ru.suslikovanora.media.core.watchKey
import ru.suslikovanora.media.core.party.QueueState
import ru.suslikovanora.media.core.party.EpisodeFollow
import ru.suslikovanora.media.core.party.EpisodeSwitchRetry
import ru.suslikovanora.media.core.party.episodeFollow
import ru.suslikovanora.media.core.party.PartyLink
import ru.suslikovanora.media.core.party.PartyNotice
import ru.suslikovanora.media.core.party.PartyState
import ru.suslikovanora.media.core.party.PartySyncEngine
import ru.suslikovanora.media.core.party.PartyVariant
import ru.suslikovanora.media.core.party.SyncPlayer
import ru.suslikovanora.media.party.Party
import ru.suslikovanora.media.tr

/**
 * Merges locally admissible variants with room variants.
 * - Local metadata always wins on duplicate keys.
 * - Room variants whose magnetId exists in the local library are kept ONLY if [isAllowedLocalKey] confirms them
 *   against the current snapshot.
 * - Room variants absent from the local library are kept ONLY while [matchesCurrentRoom] is true.
 */
internal fun mergeRoomVariants(
    localVariants: List<PartyVariant>,
    roomVariants: List<PartyVariant>,
    matchesCurrentRoom: Boolean,
    isKnownLocalMagnet: (Long) -> Boolean,
    isAllowedLocalKey: (String) -> Boolean
): List<PartyVariant> {
    if (!matchesCurrentRoom || roomVariants.isEmpty()) {
        return localVariants.sortedByDescending { it.score }
    }
    val out = ArrayList<PartyVariant>(localVariants.size + roomVariants.size)
    val seen = HashSet<String>(localVariants.size + roomVariants.size)
    for (v in localVariants) {
        if (v.key.isNotBlank() && seen.add(v.key)) out += v
    }
    for (rv in roomVariants) {
        if (rv.key.isBlank() || rv.key in seen) continue
        val rvMagId = rv.key.substringBefore('|', "").toLongOrNull()
        val knownLocally = rvMagId != null && rvMagId > 0L && isKnownLocalMagnet(rvMagId)
        if (knownLocally) {
            if (isAllowedLocalKey(rv.key) && seen.add(rv.key)) out += rv
        } else if (seen.add(rv.key)) {
            out += rv
        }
    }
    return out.sortedByDescending { it.score }
}

/**
 * Guards `variant_change` so it is only emitted when the player's ORIGINAL queue entry matched the current room film
 * both before and after the async URL resolution, neither room ID nor room film changed, and the target key is
 * an admissible variant for that entry.
 */
internal fun shouldSendRoomVariantChange(
    wasMatchingRoom: Boolean,
    expectedRoomId: String?,
    expectedRoomFileKey: String?,
    currentRoomId: String?,
    currentRoomFileKey: String?,
    stillMatchesRoom: Boolean,
    targetKey: String,
    admissibleKeys: Set<String>
): Boolean {
    if (!wasMatchingRoom || !stillMatchesRoom) return false
    if (expectedRoomId.isNullOrBlank() || expectedRoomFileKey.isNullOrBlank()) return false
    if (currentRoomId != expectedRoomId || currentRoomFileKey != expectedRoomFileKey) return false
    return targetKey in admissibleKeys
}

/** The room for the shared sync engine. */
private object AndroidPartyLink : PartyLink {
    override val state: PartyState get() = Party.state
    override val canControl get() = Party.canControl
    override val canSeek get() = Party.canSeek
    override fun targetMs() = Party.targetMs()
    override fun othersBuffering() = Party.othersBuffering()
    override fun takeStartedByMe(key: String): Boolean {
        if (!Party.canControl) return false
        val started = Party.startedByMe ?: return false
        // The engine ticks with the active quality key, putFilm remembers the watch key: both mean the same film
        if (started != key && Party.file?.let { it.key == started && it.variants.any { v -> v.key == key } } != true) return false
        Party.startedByMe = null
        return true
    }
    override fun play(posMs: Long) = Party.play(posMs)
    override fun pause(posMs: Long) = Party.pause(posMs)
    override fun seek(posMs: Long) = Party.seek(posMs)
    override fun reportBuffering(loading: Boolean) = Party.reportBuffering(loading)
}

internal data class VariantReport(
    val variantKey: String,
    val durationMs: Long,
    val variant: PartyVariant?,
    val expectedRoomId: String?,
    val expectedRoomFileKey: String?
)

internal data class RoomVariantTickResult(
    val variants: List<PartyVariant>,
    val variantsChanged: Boolean,
    val hostVariantKey: String?,
    val newActiveVariantKey: String?,
    val newBitrateMbps: Double?,
    val report: VariantReport?
)

private fun isSeriesId(id: String): Boolean =
    id.startsWith("s:") || id.startsWith("cid:s:") || id.startsWith("tmdb:tv:")

private fun isMovieId(id: String): Boolean {
    val s = id.trim()
    return s.startsWith("tmdb:movie:") || s.startsWith("m:") ||
        s.startsWith("cid:m:") || s.startsWith("cid:tmdb:movie:")
}

/**
 * Shared production builder for `PartyFileRef` published in `change_file`.
 * - Collection part: reliable `file.tid` ONLY (null if unknown, never collection's ID) and `effectiveFilmEdition(item, file)`.
 * - Standalone movie: confirmed TMDB ID first, then the accepted canonical ID or another reliable release ID.
 * - For movies and collection parts, unknown/default edition is emitted explicitly as `"default"` so receivers can
 *   distinguish an explicit default edition from an old/incomplete message that omitted `edition`.
 * - Series keep their existing canonical ID and release edition rules.
 */
internal fun buildRoomFileRef(
    item: LibraryItem?,
    file: MFile,
    magnetId: Long,
    title: String,
    variants: List<PartyVariant> = emptyList()
): PartyFileRef {
    val key = watchKey(magnetId, file)
    if (item == null) return PartyFileRef(key, title, canonicalId = null, edition = null, variants = variants)
    val isCol = isCollection(item.playable, item.m)
    if (isCol) {
        val cid = roomMovieId(file.tid)
        val ed = effectiveFilmEdition(item, file).ifBlank { "default" }
        return PartyFileRef(key, title, canonicalId = cid, edition = ed, variants = variants)
    }
    if (item.playable is Playable.Movie) {
        val cid = roomMovieId(item.m.tid, item.m.aiTitle?.takeIf { it.accepted }?.canonicalId)
        val ed = effectiveFilmEdition(item, file).ifBlank { "default" }
        return PartyFileRef(key, title, canonicalId = cid, edition = ed, variants = variants)
    }
    val seriesCid = item.m.aiTitle?.takeIf { it.accepted }?.canonicalId?.takeIf { it.isNotBlank() }
    val seriesEd = item.m.aiTitle?.takeIf { it.accepted }?.edition?.takeUnless { it.isBlank() || it == "default" }
        ?: parseEdition(item.m.name).takeUnless { it.isBlank() || it == "default" }
    return PartyFileRef(key, title, canonicalId = seriesCid, edition = seriesEd, variants = variants)
}

/**
 * Library view consumed by [RoomVariantCoordinator].
 * In production [PlayerActivity][ru.suslikovanora.media.PlayerActivity] backs this directly with `LibraryStore`.
 */
internal interface RoomVariantLibrary {
    fun filmSource(watchKey: String): FilmSource?
    fun hasMagnet(magnetId: Long): Boolean
    fun isSeriesMagnet(magnetId: Long): Boolean = false
    fun isMovieOrCollectionMagnet(magnetId: Long): Boolean = false
    fun canMatchFilmProgress(keyA: String, keyB: String): Boolean?
    fun localVariantsFor(watchKey: String): List<PartyVariant>
}

/**
 * Production coordinator shared by [PlayerActivity][ru.suslikovanora.media.PlayerActivity] and unit tests.
 * Verifies room-film membership independently of `room.file.variants` and collection-level IDs, merges room variants,
 * clears stale room variants immediately when the room film no longer matches, and gates BOTH manual switches and
 * periodic duration reports through one shared authorization check.
 */
internal class RoomVariantCoordinator(private val library: RoomVariantLibrary) {
    fun buildFileRefFor(watchKey: String, title: String, variants: List<PartyVariant> = emptyList()): PartyFileRef? {
        val src = library.filmSource(watchKey) ?: return null
        return buildRoomFileRef(src.item, src.file, src.item.m.id, title, variants)
    }

    fun matchesRoomFile(
        rf: PartyFileRef,
        baseKey: String?,
        canonicalId: String?,
        localVariants: List<PartyVariant>,
        knownSource: FilmSource? = null
    ): Boolean {
        if (baseKey.isNullOrBlank()) return false
        // Direct full-key match is always authoritative even when local metadata vanished.
        if (rf.key == baseKey) return true
        val rfMagId = rf.key.substringBefore('|', "").toLongOrNull()
        val rfCid = rf.canonicalId?.trim().orEmpty()
        val hasConflictingMovieRoom = {
            (rfCid.isNotEmpty() && isMovieId(rfCid)) ||
                (rfMagId != null && rfMagId > 0L && library.isMovieOrCollectionMagnet(rfMagId))
        }
        val src = knownSource ?: library.filmSource(baseKey)
        if (src != null) {
            val isCol = isCollection(src.item.playable, src.item.m)
            val isFilmOrCol = isCol || src.item.playable is Playable.Movie
            if (isFilmOrCol) {
                if (rfMagId != null && rfMagId > 0L && library.hasMagnet(rfMagId)) {
                    return library.canMatchFilmProgress(baseKey, rf.key) == true
                }
                // Main file absent locally: NEVER trust rf.variants, activeVariantKey, or collection-level canonicalId.
                val baseMagId = baseKey.substringBefore('|', "").toLongOrNull()
                if (rfMagId != null && baseMagId != null && rfMagId > 0L && rfMagId == baseMagId) return false
                // Missing edition in an old/incomplete message cannot confirm compatibility with a different key.
                val rfEditionRaw = rf.edition?.trim().orEmpty()
                if (rfEditionRaw.isEmpty()) return false
                val tid = if (isCol) src.file.tid else src.item.m.tid
                val accepted = if (isCol) null else src.item.m.aiTitle?.takeIf { it.accepted }?.canonicalId
                if (!matchesRoomMovieId(tid, accepted, rf.canonicalId)) return false
                val baseEd = effectiveFilmEdition(src.item, src.file)
                val roomEd = normalizeFilmEdition(rfEditionRaw)
                return roomEd == baseEd
            }
            // Real TV series: reject explicit conflict with a movie/collection room file before trusting variants.
            if (hasConflictingMovieRoom()) return false
            return rf.matches(baseKey, canonicalId) || localVariants.any { rf.matches(it.key, canonicalId) }
        }
        // Source path is missing from current snapshot: NEVER fall back to rf.variants for movies/collections!
        val baseMagId = baseKey.substringBefore('|', "").toLongOrNull()
        val isConfirmedSeries = (baseMagId != null && library.isSeriesMagnet(baseMagId)) ||
            (!canonicalId.isNullOrBlank() && isSeriesId(canonicalId))
        if (isConfirmedSeries) {
            if (hasConflictingMovieRoom()) return false
            return rf.matches(baseKey, canonicalId) || localVariants.any { rf.matches(it.key, canonicalId) }
        }
        return false
    }

    fun resolveEntryIndex(
        keys: List<String>,
        f: PartyFileRef,
        canonicalId: String?,
        isCollectionQueue: Boolean = false,
        isSeriesQueue: Boolean = false
    ): Int {
        val direct = keys.indexOf(f.key)
        if (direct >= 0) return direct
        val firstMagId = keys.firstOrNull()?.substringBefore('|', "")?.toLongOrNull()
        val isFilmOrCol = isCollectionQueue ||
            keys.any { k ->
                val magId = k.substringBefore('|', "").toLongOrNull()
                magId != null && magId > 0L && library.isMovieOrCollectionMagnet(magId)
            }
        if (isFilmOrCol) {
            for (v in f.variants) {
                val i = keys.indexOf(v.key)
                if (i >= 0 && matchesRoomFile(f, keys[i], canonicalId, emptyList())) return i
            }
            for (i in keys.indices) {
                if (matchesRoomFile(f, keys[i], canonicalId, emptyList())) return i
            }
            return -1
        }
        val rfMagId = f.key.substringBefore('|', "").toLongOrNull()
        val rfCid = f.canonicalId?.trim().orEmpty()
        if ((rfCid.isNotEmpty() && isMovieId(rfCid)) ||
            (rfMagId != null && rfMagId > 0L && library.isMovieOrCollectionMagnet(rfMagId))
        ) {
            return -1
        }
        val isConfirmedSeries = (isSeriesQueue && !isCollectionQueue) ||
            (firstMagId != null && firstMagId > 0L && library.isSeriesMagnet(firstMagId)) ||
            (!canonicalId.isNullOrBlank() && isSeriesId(canonicalId))
        if (!isConfirmedSeries) return -1
        return f.resolveIndex(keys, canonicalId)
    }

    fun baseMatchesRoomFile(
        baseKey: String?,
        canonicalId: String?,
        localVariants: List<PartyVariant>
    ): Boolean {
        if (!Party.inRoom) return false
        val rf = Party.file ?: return false
        return matchesRoomFile(rf, baseKey, canonicalId, localVariants)
    }

    fun mergedVariantsFor(
        baseKey: String?,
        canonicalId: String?,
        localVariants: List<PartyVariant>
    ): List<PartyVariant> {
        val rf = Party.file
        val matchesRoom = rf != null && baseMatchesRoomFile(baseKey, canonicalId, localVariants)
        return mergeRoomVariants(
            localVariants = localVariants,
            roomVariants = rf?.variants.orEmpty(),
            matchesCurrentRoom = matchesRoom,
            isKnownLocalMagnet = library::hasMagnet,
            isAllowedLocalKey = { key -> baseKey != null && library.canMatchFilmProgress(baseKey, key) == true }
        )
    }

    /** Single shared authorization check for manual switch, auto switch, and periodic duration report. */
    fun authorizedVariantForSend(
        baseKey: String?,
        canonicalId: String?,
        targetKey: String,
        expectedRoomId: String?,
        expectedRoomFileKey: String?
    ): PartyVariant? {
        if (!Party.inRoom || baseKey.isNullOrBlank() || targetKey.isBlank()) return null
        val rf = Party.file ?: return null
        if (expectedRoomId.isNullOrBlank() || Party.roomId != expectedRoomId) return null
        if (expectedRoomFileKey.isNullOrBlank() || rf.key != expectedRoomFileKey) return null
        val local = library.localVariantsFor(baseKey)
        if (!baseMatchesRoomFile(baseKey, canonicalId, local)) return null
        val allowed = mergedVariantsFor(baseKey, canonicalId, local)
        return allowed.find { it.key == targetKey }
    }

    fun onTick(
        roomFilmReady: Boolean,
        watchKey: String?,
        canonicalId: String?,
        activeVariantKey: String?,
        durationMs: Long,
        currentUiVariants: List<PartyVariant>,
        currentBitrateMbps: Double
    ): RoomVariantTickResult {
        val localVariants = if (watchKey != null) library.localVariantsFor(watchKey) else emptyList()
        val rf = Party.file
        val matchesBase = Party.inRoom && rf != null && baseMatchesRoomFile(watchKey, canonicalId, localVariants)
        val merged = mergedVariantsFor(watchKey, canonicalId, localVariants)
        val result = applyRoomVariantTick(
            inRoom = Party.inRoom,
            roomFilmReady = roomFilmReady,
            matchesBase = matchesBase,
            roomFileKey = rf?.key,
            roomId = Party.roomId,
            hostVariantKey = if (rf != null) Party.members.find { Party.isHost(it) }?.variantKey ?: rf.key else null,
            watchKey = watchKey,
            activeVariantKey = activeVariantKey,
            durationMs = durationMs,
            mergedVariants = merged,
            currentUiVariants = currentUiVariants,
            currentBitrateMbps = currentBitrateMbps
        )
        result.report?.let { r ->
            val chosen = authorizedVariantForSend(
                baseKey = watchKey,
                canonicalId = canonicalId,
                targetKey = r.variantKey,
                expectedRoomId = r.expectedRoomId,
                expectedRoomFileKey = r.expectedRoomFileKey
            )
            if (chosen != null) {
                Party.reportVariant(r.variantKey, r.durationMs, chosen, r.expectedRoomId, r.expectedRoomFileKey)
            }
        }
        return result
    }

    fun publishSwitchVariant(
        wasMatchingRoom: Boolean,
        expectedRoomId: String?,
        expectedRoomFileKey: String?,
        baseKey: String?,
        canonicalId: String?,
        targetKey: String
    ): Boolean {
        if (!wasMatchingRoom) return false
        val chosen = authorizedVariantForSend(
            baseKey = baseKey,
            canonicalId = canonicalId,
            targetKey = targetKey,
            expectedRoomId = expectedRoomId,
            expectedRoomFileKey = expectedRoomFileKey
        ) ?: return false
        Party.sendVariantChange(targetKey, chosen, expectedRoomId, expectedRoomFileKey)
        return true
    }
}

/**
 * Shared tick handler used directly by [PlayerActivity][ru.suslikovanora.media.PlayerActivity].
 * - Always publishes [mergedVariants] (clearing stale room variants immediately when leaving the room
 *   or when the player no longer matches the room's film, even if `roomFilmReady == false` or `roomFileKey == null`).
 * - Never changes activeVariantKey or queue when clearing room variants.
 * - Reports duration via `variant_change` ONLY when `roomFilmReady && matchesBase` AND `vk` is in [mergedVariants].
 */
internal fun applyRoomVariantTick(
    inRoom: Boolean,
    roomFilmReady: Boolean,
    matchesBase: Boolean,
    roomFileKey: String?,
    roomId: String?,
    hostVariantKey: String?,
    watchKey: String?,
    activeVariantKey: String?,
    durationMs: Long,
    mergedVariants: List<PartyVariant>,
    currentUiVariants: List<PartyVariant>,
    currentBitrateMbps: Double
): RoomVariantTickResult {
    val active = activeVariantKey?.ifBlank { null } ?: watchKey
    val variantsChanged = mergedVariants != currentUiVariants
    if (!inRoom || !roomFilmReady || !matchesBase || roomFileKey == null) {
        return RoomVariantTickResult(
            variants = mergedVariants,
            variantsChanged = variantsChanged,
            hostVariantKey = null,
            newActiveVariantKey = null,
            newBitrateMbps = null,
            report = null
        )
    }
    val nextActive = if (activeVariantKey == null && mergedVariants.isNotEmpty()) {
        mergedVariants.find { it.key == watchKey }?.key ?: mergedVariants.first().key
    } else null
    val curV = mergedVariants.find { it.key == (activeVariantKey ?: nextActive) }
    val nextBitrate = if (curV != null && curV.bitrate > 0.0 && currentBitrateMbps <= 0.0) curV.bitrate else null
    val reportVariant = active?.let { key -> mergedVariants.find { it.key == key } }
    val report = if (active != null && durationMs > 0L && reportVariant != null) {
        VariantReport(
            variantKey = active,
            durationMs = durationMs,
            variant = reportVariant,
            expectedRoomId = roomId,
            expectedRoomFileKey = roomFileKey
        )
    } else null
    return RoomVariantTickResult(
        variants = mergedVariants,
        variantsChanged = variantsChanged,
        hostVariantKey = hostVariantKey,
        newActiveVariantKey = nextActive,
        newBitrateMbps = nextBitrate,
        report = report
    )
}

/**
 * Keeps [PlayerActivity][ru.suslikovanora.media.PlayerActivity] in the room's film: the loop is the shared
 * [PartySyncEngine] (the PC port is `desktop-qt/core/src/Party.cpp`), ticked every 400 ms on the main thread.
 * Works only while the player shows the room's film; otherwise it does nothing (and tells the room «not loading»).
 */
class PlayerPartySync(private val handler: Handler?, private val cb: Callback) {
    interface Callback {
        /** Watch key (`magnetId|path`) of what is playing, null — not from the library. */
        fun watchKey(): String?
        /** Active variant key (`magnetId|path`) if the viewer switched quality, else null. */
        fun activeVariantKey(): String? = null
        /** Canonical ID of the current film/series, if known. */
        fun canonicalId(): String? = null
        /** Authoritative check against the ORIGINAL queue entry (never trusting stale room variants). */
        fun baseMatchesRoomFile(): Boolean? = null
        /** Resolves the room file's index inside [keys] using authoritative type, ID, and edition checks. */
        fun resolveRoomEntryIndex(keys: List<String>, roomFile: PartyFileRef): Int? = null
        /** Builds the exact file-specific PartyFileRef when host advances to another queue entry. */
        fun fileRefFor(watchKey: String, title: String, variants: List<PartyVariant>): PartyFileRef? = null
        /** The playlist's watch keys: index = the playlist's entry. */
        fun keys(): List<String>
        fun title(): String
        /** The film is open and on screen (not opening the next episode's tracks, not parked behind the lock screen). */
        fun ready(): Boolean
        fun queueState(): QueueState
        fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean
        fun episodeUnavailable()
        fun notice(text: String)
        /** Called every tick: the player's own look for a guest («● Вместе», locked seeking). */
        fun onTick(roomFilmReady: Boolean)
        /** The host closed the room's film: a guest's player closes too. */
        fun close()
        fun variantsFor(key: String): List<ru.suslikovanora.media.core.party.PartyVariant> = emptyList()
    }

    private val partyLink = object : PartyLink by AndroidPartyLink {
        override fun takeStartedByMe(key: String): Boolean {
            if (!Party.canControl) return false
            val started = Party.startedByMe ?: return false
            val wk = cb.watchKey()
            val cid = cb.canonicalId()
            val same = started == key || started == wk ||
                Party.file?.matches(started, cid) == true ||
                (wk != null && cb.variantsFor(wk).any { it.key == started })
            if (!same) return false
            Party.startedByMe = null
            return true
        }
    }

    private val engine = PartySyncEngine(partyLink, log = { AppLog.write(it) }, notice = { n -> noticeText(n)?.let(cb::notice) })
    private var player: SyncPlayer? = null
    private var lastKey: String? = null
    private val episodeRetry = EpisodeSwitchRetry()
    private var running = false
    private var visible = false
    /** This player showed the room's film (a guest's player closes when the host closes it). */
    private var showedRoomFilm = false

    private val tick = object : Runnable {
        override fun run() {
            if (!running) return
            step()
            handler?.postDelayed(this, PartySyncEngine.TICK_MS)
        }
    }

    internal fun attachForTest(p: SyncPlayer) {
        player = p
        running = true
        visible = true
    }

    internal fun stepForTest() = step()

    fun start(p: SyncPlayer) {
        if (running) return
        player = p
        running = true
        Party.playerOpened()
        handler?.post(tick)
    }

    fun sessionOpened(roomId: String?) {
        lastKey = null
        episodeRetry.select(null)
        showedRoomFilm = Party.isGuest && roomId != null && roomId == Party.roomId
    }

    /** The player closes: when the host closes the room's film, the room pauses (nobody would be watching it). */
    fun stop() {
        if (!running) return
        hostAway(player?.timeMs ?: Party.targetMs())
        running = false
        handler?.removeCallbacks(tick)
        Party.watching--
        Party.playerHandlingFile = null
        player?.let { engine.idle(it) }
    }

    fun hostReturned() { visible = true }

    private fun matchesRoomFilm(): Boolean {
        val film = Party.file ?: return false
        cb.baseMatchesRoomFile()?.let { return it }
        val cid = cb.canonicalId()
        val key = cb.watchKey()
        if (film.matches(cb.activeVariantKey(), cid) || film.matches(key, cid)) return true
        return key != null && cb.variantsFor(key).any { film.matches(it.key, cid) }
    }

    /** The host's player went behind the lock screen / another app: the room waits for them on pause. */
    fun hostAway(posMs: Long) {
        if (!visible) return
        visible = false
        if (Party.isHost && matchesRoomFilm() && Party.state.playing) {
            AppLog.write("[party] host left the player: pause")
            Party.pause(posMs)
        }
        Party.reportWatching(false)
        player?.let { engine.idle(it) }
    }

    private fun monoMs(): Long = Party.testMonoMs?.invoke() ?: SystemClock.elapsedRealtime()

    private fun findEpisodeIndex(keys: List<String>, f: PartyFileRef): Int {
        cb.resolveRoomEntryIndex(keys, f)?.let { return it }
        val direct = keys.indexOf(f.key)
        if (direct >= 0) return direct
        val rfCid = f.canonicalId?.trim().orEmpty()
        val cid = cb.canonicalId()
        if (rfCid.isNotEmpty() && isMovieId(rfCid)) return -1
        if (cid.isNullOrBlank() || !isSeriesId(cid)) return -1
        return f.resolveIndex(keys, cid)
    }

    private fun step() {
        val p = player ?: return
        if (!visible) return
        val key = cb.watchKey()
        val activeKey = cb.activeVariantKey()?.ifBlank { null } ?: key
        val cid = cb.canonicalId()
        val keys = cb.keys()
        // The host went on to another episode: the room follows
        if (key != lastKey) {
            lastKey = key
            val f = Party.file
            if (f != null && key != null && !f.matches(key, cid) && Party.isHost && (f.key in keys || findEpisodeIndex(keys, f) >= 0)) {
                val nextVariants = cb.variantsFor(key)
                val nextRef = cb.fileRefFor(key, cb.title(), nextVariants)
                    ?: PartyFileRef(key, cb.title(), canonicalId = null, edition = null, variants = nextVariants)
                Party.putFilm(nextRef)
                val curVar = cb.activeVariantKey()?.ifBlank { null }
                val matched = curVar?.let { cv -> nextVariants.find { it.key == cv } }
                if (curVar != null && curVar != key && matched != null) {
                    Party.sendVariantChange(curVar, matched, expectedRoomId = Party.roomId, expectedRoomFileKey = key)
                }
            }
        }
        // The room's episode changed (the host picked another one): this player follows, once per change
        val rf = Party.file
        val rk = rf?.key
        val roomEpIdx = if (rf != null) findEpisodeIndex(keys, rf) else -1
        val baseMatch = cb.baseMatchesRoomFile()
        val matchesFilm = if (baseMatch != null) {
            baseMatch
        } else {
            (rf != null && (
                rf.matches(activeKey, cid) || rf.matches(key, cid) ||
                    (key != null && cb.variantsFor(key).any { rf.matches(it.key, cid) })
                )) || (key != null && roomEpIdx >= 0 && keys.getOrNull(roomEpIdx) == key)
        }
        Party.reportWatching(Party.inRoom && matchesFilm)
        val roomId = Party.roomId
        episodeRetry.select(if (Party.isGuest && !matchesFilm && roomId != null && rk != null) roomId to rk else null)
        val follow = if (episodeRetry.exhausted) EpisodeFollow.Notify else episodeFollow(cb.queueState(), roomEpIdx)
        if (Party.isGuest) {
            val handled = if (matchesFilm || (showedRoomFilm && follow != EpisodeFollow.Notify)) rk else null
            if (Party.playerHandlingFile != handled) Party.playerHandlingFile = handled
            if (matchesFilm && rk != null) Party.acknowledgeFilm(rk)
        }
        if (Party.inRoom && matchesFilm) showedRoomFilm = true
        else if (showedRoomFilm && cb.ready() && (rk == null || (Party.isGuest && follow == EpisodeFollow.Notify))) {
            showedRoomFilm = false
            cb.onTick(false)
            cb.close()
            return
        } else if (!Party.inRoom) showedRoomFilm = false

        if (rk != null && !matchesFilm && Party.isGuest && Party.state.playing && cb.ready() && follow == EpisodeFollow.Switch) {
            episodeRetry.start(monoMs())?.let { ticket ->
                val onAborted: (Boolean) -> Unit = { cancelled ->
                    if (episodeRetry.aborted(ticket, monoMs(), cancelled)) cb.episodeUnavailable()
                }
                AppLog.write("[party] room episode -> $roomEpIdx")
                val started = cb.playIndex(roomEpIdx, rk, onAborted)
                if (!started) onAborted(false)
            }
        }
        val roomFilmReady = Party.inRoom && matchesFilm && cb.ready()
        cb.onTick(roomFilmReady)
        if (roomFilmReady && activeKey != null) {
            engine.tick(p, activeKey, System.currentTimeMillis())
        } else engine.idle(p)
    }

    private fun hostWho() = Party.hostName.ifBlank { tr("party.sozdatel_komnaty") }

    /** Present tense: a name says nothing of a person's gender, «ставит» fits everyone. */
    private fun noticeText(n: PartyNotice): String? = when (n) {
        PartyNotice.Paused -> tr("party.stavit_pauzu", "who" to hostWho())
        PartyNotice.Resumed -> tr("party.prodolzhaet", "who" to hostWho())
        is PartyNotice.Seeked -> tr("party.peremativaet_na", "who" to hostWho(), "time" to clockText(n.posMs))
        PartyNotice.Waiting -> Party.members.filter { it.buffering && it.key != Party.myKey }.map { it.name }
            .takeIf { it.isNotEmpty() }?.let { tr("party.zhdyom_zagruzku", "names" to it.joinToString()) }
    }
}
