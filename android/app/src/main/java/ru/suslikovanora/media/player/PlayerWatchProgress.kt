package ru.suslikovanora.media.player

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import ru.suslikovanora.media.core.sync.SubtitleState
import ru.suslikovanora.media.core.sync.WatchEntry
import ru.suslikovanora.media.core.sync.WatchSync
import ru.suslikovanora.media.core.sync.canShareFileProgress
import ru.suslikovanora.media.library.CloudSync

/**
 * Manages video playback position persistence across app restarts and library progress reporting.
 *
 * Persists positions in "positions" SharedPreferences (ms) and "watch" SharedPreferences
 * ("pos|length|timestamp") used by native library tiles.
 */
class PlayerWatchProgress(
    private val context: Context,
    private val callback: Callback
) {
    interface Callback {
        fun getCurrentUrl(): String
        fun getCurrentQueueIndex(): Int
        fun getActiveVariantKey(): String? = null
        fun getCanonicalId(): String? = null
        fun isSeriesOrCollection(): Boolean = false
        fun getWatchTitleId(magnetId: Long): String? = null
        /** Full-key film/collection-part compatibility check; null defers to legacy release/series rules. */
        fun canMirrorWatchKeys(key: String, variantKey: String): Boolean? = null
        /** File-specific identity for a watch key (`magnetId|path`), avoiding collection-level IDs. */
        fun getWatchFileIdentity(watchKey: String): String? = null
        /** Unified SameEdition resume lookup for movies and collection parts; null defers to series logic. */
        fun resolveFilmWatch(watchKey: String): ResolvedResume? = null
    }

    private val prefs get() = CloudSync.prefs(context, "positions")
    private val watchPrefs get() = CloudSync.prefs(context, "watch")

    private var watchKeys: List<String> = emptyList()
    private var lastPersistAt = 0L
    private var anchoredKey: String? = null
    private var playId: String = newPlayId()
    private var nextSeq: Long = 1L

    /** The playlist's watch keys, in its order. */
    val keys: List<String> get() = watchKeys

    fun beginFile() {
        anchoredKey = null
        lastPersistAt = 0L
        playId = newPlayId()
        nextSeq = 1L
    }

    private fun allocateSeq(): Long = nextSeq++

    private fun newPlayId(): String = java.util.UUID.randomUUID().toString().replace("-", "").take(16)

    fun readIntent(intent: Intent?) {
        beginFile()
        watchKeys = intent?.getStringArrayListExtra(PlayerExtras.WATCH_KEYS).orEmpty()
        startKey = intent?.getStringExtra(PlayerExtras.WATCH_KEY)
    }

    /** The episode the player opened with: what plays until the season's playlist is loaded. */
    var startKey: String? = null
        private set

    /** "magnetId|path" of what is playing (watchKeys go in the playlist's order: the whole season). */
    fun currentWatchKey(): String? = watchKeyForQueue(startKey, watchKeys, callback.getCurrentQueueIndex())

    /** Pure state machine binding seek confirmation strictly to engine callbacks for the active command & generation. */
    internal class SeekTracker(private val toleranceMs: Long = 12_000L, private val keyframeMaxMs: Long = 25_000L) {
        data class PendingSeek(
            val id: Long,
            val generation: Int,
            val targetMs: Long,
            val origin: SeekOrigin,
            val preSeekMs: Long?
        )

        private var nextId = 1L
        private var lastConfirmedId = -1L
        var pending: PendingSeek? = null
            private set

        fun begin(generation: Int, targetMs: Long, origin: SeekOrigin, preSeekMs: Long?): PendingSeek {
            val cmd = PendingSeek(nextId++, generation, targetMs, origin, preSeekMs)
            pending = cmd
            return cmd
        }

        /**
         * Confirm only when the engine explicitly reports seek completion for the current generation
         * and the reported position plausibly corresponds to the requested target (not a stale callback).
         */
        fun confirm(generation: Int, actualPositionMs: Long): PendingSeek? {
            val p = pending ?: return null
            if (p.generation != generation || p.id == lastConfirmedId || actualPositionMs < 0L) return null
            val distToTarget = kotlin.math.abs(actualPositionMs - p.targetMs)
            if (distToTarget > keyframeMaxMs) return null
            if (distToTarget > toleranceMs && p.preSeekMs != null) {
                val distToPre = kotlin.math.abs(actualPositionMs - p.preSeekMs)
                if (distToTarget >= distToPre) return null
            }
            lastConfirmedId = p.id
            pending = null
            return p
        }

        fun invalidate() {
            pending = null
        }
    }

    companion object {
        enum class SeekOrigin { USER_DISCRETE, USER_CONTINUOUS, SYSTEM }
        internal const val CONTINUOUS_SEEK_THRESHOLD_MS = 5_000L

        internal fun clampSeekTarget(targetMs: Long, lengthMs: Long): Long =
            targetMs.coerceAtLeast(0L).let {
                if (lengthMs > 0L) it.coerceAtMost((lengthMs - 1_000L).coerceAtLeast(0L)) else it
            }

        internal fun shouldRecordSeekBoundary(origin: SeekOrigin, beforeMs: Long, clampedTargetMs: Long): Boolean =
            when (origin) {
                SeekOrigin.SYSTEM -> false
                SeekOrigin.USER_DISCRETE -> kotlin.math.abs(clampedTargetMs - beforeMs) > 0L
                SeekOrigin.USER_CONTINUOUS -> kotlin.math.abs(clampedTargetMs - beforeMs) >= CONTINUOUS_SEEK_THRESHOLD_MS
            }

        internal fun watchKeyForQueue(start: String?, keys: List<String>, index: Int): String? =
            if (index >= 0) keys.getOrNull(index) else start ?: keys.singleOrNull()

        data class ResolvedResume(
            val info: WatchEntry?,
            val sourceKey: String?,
            val resumeAtMs: Long
        )

        /**
         * Shared resume resolver for PlaySheet cards and PlayerActivity startup.
         * Direct watch key always wins; otherwise admissible alternative keys and filtered fallback candidates
         * are evaluated BEFORE selecting the newest entry.
         */
        internal fun resolveResumeProgress(
            targetKey: String?,
            alternativeKeys: List<String>,
            directWatch: WatchEntry?,
            watchByKey: (String) -> WatchEntry?,
            storedPosByKey: (String) -> Long?,
            fallbackCandidates: () -> Sequence<WatchEntry>,
            allowFallbackCandidate: (WatchEntry) -> Boolean
        ): ResolvedResume {
            val chosen: WatchEntry? = if (targetKey != null && directWatch != null) {
                directWatch
            } else {
                var best: WatchEntry? = null
                for (altKey in alternativeKeys) {
                    val w = watchByKey(altKey) ?: continue
                    if (best == null || w.at > best.at) best = w
                }
                for (cand in fallbackCandidates()) {
                    if (cand.key == targetKey) continue
                    if (!allowFallbackCandidate(cand)) continue
                    if (best == null || cand.at > best.at) best = cand
                }
                best
            }
            val resumeAtMs = if (chosen != null) {
                if (chosen.pos < 5_000L || (chosen.len > 0L && chosen.pos > chosen.len - 15_000L)) 0L
                else storedPosByKey(chosen.key)?.takeIf { it >= 5_000L } ?: chosen.pos
            } else {
                targetKey?.let(storedPosByKey)?.takeIf { it >= 5_000L }
                    ?: alternativeKeys.firstNotNullOfOrNull { k -> storedPosByKey(k)?.takeIf { it >= 5_000L } }
                    ?: 0L
            }
            return ResolvedResume(chosen, chosen?.key, resumeAtMs)
        }

        internal fun resumePosition(entry: WatchEntry?, stored: Long?, variantStored: Long?, variant: WatchEntry? = null): Long {
            val useVariant = variant != null && variant.at >= (entry?.at ?: 0L)
            val progress = if (useVariant) variant else entry
            if (progress != null && (progress.pos < 5_000L || progress.len > 0 && progress.pos > progress.len - 15_000L)) return 0L
            if (useVariant) return variantStored?.takeIf { it > 0 } ?: progress?.pos ?: 0L
            return stored?.takeIf { it > 0 } ?: progress?.pos ?: variantStored?.takeIf { it > 0 } ?: 0L
        }

        internal fun resolveMirroredWatchKey(
            key: String,
            variantKey: String?,
            cid: String?,
            isSeriesOrCollection: Boolean,
            canMirrorKeys: (String, String) -> Boolean?,
            titleIdOf: (Long) -> String?
        ): String? {
            if (variantKey == null || variantKey == key) return null
            canMirrorKeys(key, variantKey)?.let { allowed ->
                return if (allowed) variantKey else null
            }
            if (!canShareFileProgress(key, variantKey, isSeriesOrCollection || cid?.startsWith("s:") == true)) return null
            val magnetId = key.substringBefore('|', "").toLongOrNull() ?: return null
            val variantId = variantKey.substringBefore('|', "").toLongOrNull() ?: return null
            val tid = titleIdOf(magnetId)
            val variantTid = titleIdOf(variantId)
            return variantKey.takeIf { WatchSync.canMirrorTitle(tid, variantTid, cid) }
        }

        internal fun watchEntries(
            key: String, playingVariant: String?, time: Long, length: Long, isEnded: Boolean,
            at: Long, cid: String?, savedLength: Long?, subState: SubtitleState? = null,
            playId: String? = null, seq: Long? = null, mirrorCid: String? = cid
        ): List<WatchEntry> {
            val len = length.coerceAtLeast(0L)
            val actual = if (len > 0L) time.coerceIn(0L, len) else time.coerceAtLeast(0L)
            val done = len > 0L && (isEnded || actual > len - 15_000L)
            val playing = WatchEntry(
                playingVariant ?: key, if (done) len else actual, len, at, cid,
                playbackPos = actual, subState = subState, seq = seq, playId = playId
            )
            if (playingVariant == null) return listOf(playing)

            val mirrorLen = savedLength?.takeIf { it > 0L } ?: len
            val mirrorPos = when {
                mirrorLen <= 0L -> actual
                done || isEnded -> mirrorLen
                else -> actual.coerceAtMost(mirrorLen)
            }
            return listOf(playing, WatchEntry(key, mirrorPos, mirrorLen, at, mirrorCid, mirrored = true))
        }
    }

    /** Position persistence key (keyed by host+path, query/token ignored). */
    fun positionKey(url: String = callback.getCurrentUrl()): String? {
        currentWatchKey()?.let { return "w:$it" }
        return urlPositionKey(url)
    }

    private fun urlPositionKey(url: String): String? {
        val u = Uri.parse(url.ifBlank { return null })
        val key = u.host.orEmpty() + u.path.orEmpty()
        return if (key.isBlank()) null else "pos:$key"
    }

    fun savedPosition(url: String = callback.getCurrentUrl()): Long {
        val positions = prefs
        val urlKey = urlPositionKey(url)
        val current = currentWatchKey()
        if (current != null && urlKey != null) {
            positions.edit().putString("watch:$urlKey", current).apply()
        }
        val key = current ?: urlKey?.let { positions.getString("watch:$it", null) }
        if (key != null) {
            callback.resolveFilmWatch(key)?.let { return it.resumeAtMs }
        }
        val cid = key?.let { callback.getWatchFileIdentity(it) } ?: callback.getCanonicalId()
        val entry = CloudSync.watchFor(context, key, cid, callback.isSeriesOrCollection())
        if (current == null && urlKey != null && positions.getLong("at:$urlKey", 0L) > (entry?.at ?: 0L))
            return positions.getLong(urlKey, 0L)
        val stored = (key?.let { "w:$it" } ?: urlKey)?.let { positions.getLong(it, 0L) }
        val variantKey = key?.let { mirroredWatchKey(it, callback.getActiveVariantKey(), cid) }
        val variant = variantKey?.let { CloudSync.watchFor(context, it) }
        val variantStored = variantKey?.let { positions.getLong("w:$it", 0L) }
        return resumePosition(entry, stored, variantStored, variant)
    }

    /** Where a film opened from library starts: remembered place, or 0 when «С начала» was chosen. */
    fun startPosition(intent: Intent, url: String = callback.getCurrentUrl()): Long =
        intent.getLongExtra(PlayerExtras.START_MS, -1L).takeIf { it >= 0L }
            ?: if (intent.getBooleanExtra(PlayerExtras.FROM_START, false)) 0L else savedPosition(url)

    internal fun mirroredWatchKey(key: String, variantKey: String?, cid: String?): String? =
        resolveMirroredWatchKey(
            key = key,
            variantKey = variantKey,
            cid = cid,
            isSeriesOrCollection = callback.isSeriesOrCollection(),
            canMirrorKeys = callback::canMirrorWatchKeys,
            titleIdOf = callback::getWatchTitleId
        )

    fun noteAnchor(time: Long, length: Long, seek: Boolean = false, subState: SubtitleState? = null) {
        val key = currentWatchKey() ?: return
        val cid = callback.getCanonicalId()
        val playingKey = mirroredWatchKey(key, callback.getActiveVariantKey(), cid) ?: key
        val playingCid = callback.getWatchFileIdentity(playingKey) ?: cid
        if (!seek && playingKey == anchoredKey) return
        anchoredKey = playingKey
        CloudSync.noteWatchAnchor(
            playingKey, time.coerceAtLeast(0L), length.coerceAtLeast(0L), playingCid, seek,
            subState = subState, playId = playId, seq = allocateSeq()
        )
    }

    fun notePreSeek(time: Long, length: Long, subState: SubtitleState? = null) {
        val key = currentWatchKey() ?: return
        val cid = callback.getCanonicalId()
        val playingKey = mirroredWatchKey(key, callback.getActiveVariantKey(), cid) ?: key
        val playingCid = callback.getWatchFileIdentity(playingKey) ?: cid
        CloudSync.noteWatchAnchor(
            playingKey, time.coerceAtLeast(0L), length.coerceAtLeast(0L), playingCid, seek = false,
            subState = subState, progress = true, playId = playId, seq = allocateSeq()
        )
    }

    fun noteSubtitleBoundary(time: Long, length: Long, subState: SubtitleState) {
        val key = currentWatchKey() ?: return
        val cid = callback.getCanonicalId()
        val playingKey = mirroredWatchKey(key, callback.getActiveVariantKey(), cid) ?: key
        val playingCid = callback.getWatchFileIdentity(playingKey) ?: cid
        CloudSync.noteWatchAnchor(
            playingKey, time.coerceAtLeast(0L), length.coerceAtLeast(0L), playingCid, seek = false,
            subState = subState, progress = true, subBoundary = true, playId = playId, seq = allocateSeq()
        )
    }

    fun persistPosition(
        time: Long,
        length: Long,
        isEnded: Boolean,
        url: String = callback.getCurrentUrl(),
        subState: SubtitleState? = null
    ) {
        val key = positionKey(url) ?: return
        val positions = prefs
        val current = currentWatchKey()
        if (current != null) urlPositionKey(url)?.let { positions.edit().putString("watch:$it", current).apply() }
        val activeVarKey = callback.getActiveVariantKey()?.takeIf { it.isNotBlank() && '|' in it }
        val mirroredKey = currentWatchKey()?.let { mirroredWatchKey(it, activeVarKey, callback.getCanonicalId()) }
        val nearEnd = length > 0L && time > length - 15_000L
        if (isEnded || nearEnd || time < 5_000L) {
            positions.edit().apply {
                remove(key)
                if (current == null) remove("at:$key")
                if (mirroredKey != null) remove("w:$mirroredKey")
            }.apply()
        } else {
            positions.edit().apply {
                putLong(key, time)
                if (current == null) putLong("at:$key", System.currentTimeMillis())
                if (mirroredKey != null) putLong("w:$mirroredKey", time)
            }.apply()
        }
        // Progress for library tiles ("продолжить с …", watched bar). Watched to the end = pos == len.
        currentWatchKey()?.let { wk ->
            if (time < 5_000L && !nearEnd) return@let
            val at = System.currentTimeMillis()
            val cid = callback.getCanonicalId()?.takeIf { it.isNotBlank() }
            val playingKey = mirroredKey ?: wk
            val playingCid = callback.getWatchFileIdentity(playingKey) ?: cid
            val mirrorCid = callback.getWatchFileIdentity(wk) ?: cid
            val savedLength = mirroredKey?.let { watchPrefs.getString(wk, null)?.split('|')?.getOrNull(1)?.toLongOrNull() }
            val entries = watchEntries(
                wk, mirroredKey, time, length, isEnded, at, playingCid, savedLength,
                subState = subState, playId = playId, seq = allocateSeq(), mirrorCid = mirrorCid
            )
            watchPrefs.edit().apply {
                for (entry in entries) putString(entry.key, CloudSync.encodeWatch(entry))
            }.apply()
            if (mirroredKey != null) {
                val activeMag = mirroredKey.substringBefore('|')
                val activePath = mirroredKey.substringAfter('|')
                if (activeMag.isNotBlank() && activePath.isNotBlank()) {
                    CloudSync.prefs(context, "last_episode").edit().putString(activeMag, activePath).apply()
                }
            }
            CloudSync.noteWatch(entries)
        }
    }

    fun maybePersist(
        time: Long,
        length: Long,
        isEnded: Boolean,
        url: String = callback.getCurrentUrl(),
        subState: SubtitleState? = null
    ) {
        val now = SystemClock.uptimeMillis()
        if (now - lastPersistAt < 10_000L) return
        lastPersistAt = now
        persistPosition(time, length, isEnded, url, subState = subState)
    }

    fun clearPosition(url: String = callback.getCurrentUrl()) {
        positionKey(url)?.let { prefs.edit().remove(it).remove("at:$it").apply() }
    }
}
