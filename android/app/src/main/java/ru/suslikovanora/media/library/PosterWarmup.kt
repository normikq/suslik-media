package ru.suslikovanora.media.library

internal const val POSTER_HIT_TTL_MS = 30L * 86_400_000L
internal const val POSTER_MISS_TTL_MS = 3L * 86_400_000L
internal const val COLLECTION_POSTER_HIT_TTL_MS = 7L * 86_400_000L
internal const val COLLECTION_POSTER_MISS_TTL_MS = 86_400_000L
internal const val TITLE_HIT_TTL_MS = 30L * 86_400_000L
internal const val TITLE_MISS_TTL_MS = 3L * 86_400_000L
internal const val GENRE_UNKNOWN_LANG_TTL_MS = 3L * 86_400_000L
internal const val GENRE_TTL_MS = 60L * 86_400_000L
internal const val MAX_POSTER_RETRIES = 3

internal data class StoredPoster(
    val at: Long,
    val url: String?,
    val matcherVersion: Int
)

internal fun parseStoredPosterEntry(stored: String): StoredPoster {
    val at = stored.substringBefore('|').toLongOrNull() ?: 0L
    val rest = stored.substringAfter('|', "")
    val parts = rest.split('|')
    val url = parts.getOrNull(0)?.ifBlank { null }
    val ver = parts.lastOrNull()?.takeIf { it.startsWith('v') }?.substring(1)?.toIntOrNull() ?: 0
    return StoredPoster(at, url, ver)
}

internal fun isPosterCacheFresh(
    stored: StoredPoster?,
    collectionScope: Boolean,
    minMatcherVersion: Int,
    nowMs: Long
): Boolean {
    if (stored == null) return false
    val ttl = if (collectionScope) {
        if (stored.url != null) COLLECTION_POSTER_HIT_TTL_MS else COLLECTION_POSTER_MISS_TTL_MS
    } else {
        if (stored.url != null) POSTER_HIT_TTL_MS else POSTER_MISS_TTL_MS
    }
    val versionOk = !collectionScope || stored.matcherVersion >= minMatcherVersion
    return versionOk && nowMs - stored.at < ttl
}

internal fun isTitleCacheFresh(stored: String?, nowMs: Long): Boolean {
    if (stored == null) return false
    val at = stored.substringBefore('|').toLongOrNull() ?: 0L
    val title = stored.substringAfter('|', "")
    val ttl = if (title.isEmpty()) TITLE_MISS_TTL_MS else TITLE_HIT_TTL_MS
    return nowMs - at < ttl
}

internal fun isGenreCacheFresh(stored: String?, nowMs: Long): Boolean {
    if (stored == null) return false
    val at = stored.substringBefore('|').toLongOrNull() ?: 0L
    val code = stored.substringAfter('|', "")
    if (code == "1") return false
    val ttl = if (code == "1|") GENRE_UNKNOWN_LANG_TTL_MS else GENRE_TTL_MS
    return nowMs - at < ttl
}

internal fun posterRetryDelayMs(attempt: Int): Long = when {
    attempt <= 1 -> 5_000L
    attempt == 2 -> 15_000L
    else -> 45_000L
}

/**
 * Decides whether a `/api/poster` network lookup should run, keeping artwork availability
 * separate from metadata freshness (missing Russian title or expired genre) and retry backoff.
 */
internal fun shouldFetchPoster(
    imageFresh: Boolean,
    metaFresh: Boolean,
    refreshMetadata: Boolean,
    retryAtMs: Long,
    nowMs: Long
): Boolean {
    if (retryAtMs > nowMs) return false
    if (!imageFresh) return true
    return refreshMetadata && !metaFresh
}
