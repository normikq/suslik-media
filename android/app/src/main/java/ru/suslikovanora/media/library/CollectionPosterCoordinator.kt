package ru.suslikovanora.media.library

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import ru.suslikovanora.media.core.MFile

/**
 * Priority for collection cover in PlaySheet:
 * own collection cover -> selected film poster -> general collection fallback.
 */
internal fun resolvePlaySheetPoster(
    ownCollectionPoster: String?,
    selectedFilmPoster: String?,
    collectionFallbackPoster: String?
): String? = ownCollectionPoster?.takeIf { it.isNotBlank() }
    ?: selectedFilmPoster?.takeIf { it.isNotBlank() }
    ?: collectionFallbackPoster?.takeIf { it.isNotBlank() }

/**
 * Room suggestions must never attach a fallback poster from another film in the collection.
 */
internal fun resolveRoomSuggestPoster(
    isCollection: Boolean,
    ownCollectionPoster: String?,
    selectedFilmPoster: String?,
    displayPoster: String?
): String? = if (isCollection) {
    selectedFilmPoster?.takeIf { it.isNotBlank() } ?: ownCollectionPoster?.takeIf { it.isNotBlank() }
} else {
    displayPoster?.takeIf { it.isNotBlank() }
}

/**
 * Deduplicates in-flight collection fallback lookups across tiles and PlaySheet,
 * checks cache before network, and queries missing candidates strictly sequentially.
 */
internal class CollectionPosterCoordinator(private val maxCandidates: Int = 3) {
    private class OwnerCancelledException(cause: CancellationException) : RuntimeException(cause)

    private val lock = Any()
    private val inflight = HashMap<String, CompletableDeferred<String?>>()

    suspend fun resolve(
        key: String,
        candidates: List<MFile>,
        cachedPosterOf: (MFile) -> String?,
        fetchPosterOf: suspend (MFile) -> String?
    ): String? {
        val limited = if (maxCandidates > 0) candidates.take(maxCandidates) else emptyList()
        if (limited.isEmpty()) return null
        while (true) {
            currentCoroutineContext().ensureActive()
            limited.firstNotNullOfOrNull { cachedPosterOf(it)?.takeIf(String::isNotBlank) }?.let { return it }

            val (own, existing) = synchronized(lock) {
                val current = inflight[key]
                if (current != null) null to current
                else CompletableDeferred<String?>().also { inflight[key] = it } to null
            }
            if (existing != null) {
                try {
                    return existing.await()
                } catch (_: OwnerCancelledException) {
                    currentCoroutineContext().ensureActive()
                    continue
                }
            }
            val deferred = own!!
            var found: String? = null
            var cancelled: CancellationException? = null
            try {
                for (file in limited) {
                    val cached = cachedPosterOf(file)?.takeIf(String::isNotBlank)
                    if (cached != null) {
                        found = cached
                        break
                    }
                    val fetched = fetchPosterOf(file)?.takeIf(String::isNotBlank)
                    if (fetched != null) {
                        found = fetched
                        break
                    }
                }
            } catch (e: CancellationException) {
                cancelled = e
                throw e
            } catch (_: Exception) {
                // Keep null without caching a permanent miss.
            } finally {
                synchronized(lock) {
                    if (inflight[key] === deferred) inflight.remove(key)
                }
                val c = cancelled
                if (c != null) deferred.completeExceptionally(OwnerCancelledException(c))
                else deferred.complete(found)
            }
            return found
        }
    }

    internal fun activeCount(): Int = synchronized(lock) { inflight.size }
}
