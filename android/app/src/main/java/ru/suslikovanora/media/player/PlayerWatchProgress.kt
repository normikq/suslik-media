package ru.suslikovanora.media.player

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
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
    }

    private val prefs by lazy { context.getSharedPreferences("positions", Context.MODE_PRIVATE) }
    private val watchPrefs by lazy { context.getSharedPreferences("watch", Context.MODE_PRIVATE) }

    private var watchKeys: List<String> = emptyList()
    private var lastPersistAt = 0L
    private var anchoredKey: String? = null

    /** The playlist's watch keys, in its order. */
    val keys: List<String> get() = watchKeys

    fun beginFile() {
        anchoredKey = null
        lastPersistAt = 0L
    }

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

    companion object {
        internal fun watchKeyForQueue(start: String?, keys: List<String>, index: Int): String? =
            if (index >= 0) keys.getOrNull(index) else start ?: keys.singleOrNull()
    }

    /** Position persistence key (keyed by host+path, query/token ignored). */
    fun positionKey(url: String = callback.getCurrentUrl()): String? {
        currentWatchKey()?.let { return "w:$it" }
        val u = Uri.parse(url.ifBlank { return null })
        val key = u.host.orEmpty() + u.path.orEmpty()
        return if (key.isBlank()) null else "pos:$key"
    }

    fun savedPosition(url: String = callback.getCurrentUrl()): Long {
        positionKey(url)?.let { prefs.getLong(it, 0L) }?.takeIf { it > 0L }?.let { return it }
        val key = currentWatchKey()
        val cid = callback.getCanonicalId()
        key?.let { mirroredWatchKey(it, callback.getActiveVariantKey(), cid) }?.let { prefs.getLong("w:$it", 0L) }?.takeIf { it > 0L }?.let { return it }
        val fallback = CloudSync.watchFor(context, key, cid, callback.isSeriesOrCollection())
        if (fallback != null && fallback.pos >= 5_000L && !(fallback.len > 0L && fallback.pos > fallback.len - 15_000L)) {
            return fallback.pos
        }
        return 0L
    }

    /** Where a film opened from library starts: remembered place, or 0 when «С начала» was chosen. */
    fun startPosition(intent: Intent, url: String = callback.getCurrentUrl()): Long =
        intent.getLongExtra(PlayerExtras.START_MS, -1L).takeIf { it >= 0L }
            ?: if (intent.getBooleanExtra(PlayerExtras.FROM_START, false)) 0L else savedPosition(url)

    private fun mirroredWatchKey(key: String, variantKey: String?, cid: String?): String? {
        if (variantKey == null || variantKey == key ||
            !canShareFileProgress(key, variantKey, callback.isSeriesOrCollection() || cid?.startsWith("s:") == true)) return null
        val magnetId = key.substringBefore('|', "").toLongOrNull() ?: return null
        val variantId = variantKey.substringBefore('|', "").toLongOrNull() ?: return null
        val tid = callback.getWatchTitleId(magnetId)
        val variantTid = callback.getWatchTitleId(variantId)
        return variantKey.takeIf { WatchSync.canMirrorTitle(tid, variantTid, cid) }
    }

    fun noteAnchor(time: Long, length: Long, seek: Boolean = false) {
        val key = currentWatchKey() ?: return
        if (!seek && key == anchoredKey) return
        anchoredKey = key
        val cid = callback.getCanonicalId()
        val pos = time.coerceAtLeast(0L)
        val len = length.coerceAtLeast(0L)
        CloudSync.noteWatchAnchor(key, pos, len, cid)
        mirroredWatchKey(key, callback.getActiveVariantKey(), cid)?.let {
            CloudSync.noteWatchAnchor(it, pos, len, cid)
        }
    }

    fun persistPosition(time: Long, length: Long, isEnded: Boolean, url: String = callback.getCurrentUrl()) {
        val key = positionKey(url) ?: return
        val activeVarKey = callback.getActiveVariantKey()?.takeIf { it.isNotBlank() && '|' in it }
        val mirroredKey = currentWatchKey()?.let { mirroredWatchKey(it, activeVarKey, callback.getCanonicalId()) }
        val nearEnd = length > 0L && time > length - 15_000L
        if (isEnded || nearEnd || time < 5_000L) {
            prefs.edit().apply {
                remove(key)
                if (mirroredKey != null) remove("w:$mirroredKey")
            }.apply()
        } else {
            prefs.edit().apply {
                putLong(key, time)
                if (mirroredKey != null) putLong("w:$mirroredKey", time)
            }.apply()
        }
        // Progress for library tiles ("продолжить с …", watched bar). Watched to the end = pos == len.
        currentWatchKey()?.let { wk ->
            if (time < 5_000L && !nearEnd) return@let
            val pos = if (nearEnd || (isEnded && length > 0L)) length else time
            val len = length.coerceAtLeast(0L)
            val at = System.currentTimeMillis()
            val cid = callback.getCanonicalId()?.takeIf { it.isNotBlank() }
            val suffix = if (cid != null) "|$cid" else ""
            watchPrefs.edit().apply {
                putString(wk, "$pos|$len|$at$suffix")
                if (mirroredKey != null) {
                    putString(mirroredKey, "$pos|$len|$at$suffix")
                }
            }.apply()
            if (mirroredKey != null) {
                val activeMag = mirroredKey.substringBefore('|')
                val activePath = mirroredKey.substringAfter('|')
                if (activeMag.isNotBlank() && activePath.isNotBlank()) {
                    context.getSharedPreferences("last_episode", Context.MODE_PRIVATE).edit().putString(activeMag, activePath).apply()
                }
            }
            CloudSync.noteWatch(wk, pos, len, at, cid)
            if (mirroredKey != null) {
                CloudSync.noteWatch(mirroredKey, pos, len, at, cid)
            }
        }
    }

    fun maybePersist(time: Long, length: Long, isEnded: Boolean, url: String = callback.getCurrentUrl()) {
        val now = SystemClock.uptimeMillis()
        if (now - lastPersistAt < 10_000L) return
        lastPersistAt = now
        persistPosition(time, length, isEnded, url)
    }

    fun clearPosition(url: String = callback.getCurrentUrl()) {
        positionKey(url)?.let { prefs.edit().remove(it).apply() }
    }
}
