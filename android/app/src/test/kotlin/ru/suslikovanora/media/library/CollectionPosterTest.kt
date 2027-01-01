package ru.suslikovanora.media.library

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import ru.suslikovanora.media.core.MFile
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class CollectionPosterTest {
    private fun film(i: Int, name: String) = MFile(i, name, name, false, 4_000_000_000L, "https://host/$i")

    @Test
    fun playSheetPriorityPrefersOwnCoverThenSelectedFilmThenCollectionFallback() {
        assertEquals("own", resolvePlaySheetPoster("own", "selected", "fallback"))
        assertEquals("selected", resolvePlaySheetPoster(null, "selected", "fallback"))
        assertEquals("fallback", resolvePlaySheetPoster(null, null, "fallback"))
        assertNull(resolvePlaySheetPoster(null, " ", ""))
    }

    @Test
    fun roomSuggestNeverUsesAnotherFilmsFallbackPoster() {
        assertEquals("selected", resolveRoomSuggestPoster(true, "own", "selected", "selected"))
        assertEquals("own", resolveRoomSuggestPoster(true, "own", null, "own"))
        assertNull(resolveRoomSuggestPoster(true, null, null, "film1-fallback"))
        assertEquals("display", resolveRoomSuggestPoster(false, null, null, "display"))
    }

    @Test
    fun coordinatorReadsCacheBeforeNetwork() = runBlocking {
        val coordinator = CollectionPosterCoordinator(3)
        val calls = AtomicInteger(0)
        val candidates = listOf(film(1, "A.mkv"), film(2, "B.mkv"))
        val poster = coordinator.resolve(
            key = "col:1",
            candidates = candidates,
            cachedPosterOf = { if (it.path == "B.mkv") "/api/poster/img/w500/b.jpg" else null },
            fetchPosterOf = { calls.incrementAndGet(); "/api/poster/img/w500/a.jpg" }
        )
        assertEquals("/api/poster/img/w500/b.jpg", poster)
        assertEquals(0, calls.get())
    }

    @Test
    fun coordinatorDeduplicatesInflightRequestsAndRunsSequentiallyUpToLimit() = runBlocking {
        val coordinator = CollectionPosterCoordinator(3)
        val calls = mutableListOf<String>()
        val candidates = listOf(film(1, "1.mkv"), film(2, "2.mkv"), film(3, "3.mkv"), film(4, "4.mkv"))

        val first = async {
            coordinator.resolve(
                key = "col:701",
                candidates = candidates,
                cachedPosterOf = { null },
                fetchPosterOf = { f ->
                    calls += f.path
                    delay(25)
                    if (f.path == "3.mkv") "/api/poster/img/w500/3.jpg" else null
                }
            )
        }
        val second = async {
            delay(5)
            coordinator.resolve(
                key = "col:701",
                candidates = candidates,
                cachedPosterOf = { null },
                fetchPosterOf = { f ->
                    calls += "DUP:" + f.path
                    "/api/poster/img/w500/dup.jpg"
                }
            )
        }

        assertEquals("/api/poster/img/w500/3.jpg", first.await())
        assertEquals("/api/poster/img/w500/3.jpg", second.await())
        assertEquals(listOf("1.mkv", "2.mkv", "3.mkv"), calls)
        assertEquals(0, coordinator.activeCount())
    }

    @Test
    fun coordinatorStopsAtLimitAndAllowsRetryAfterTransientError() = runBlocking {
        val coordinator = CollectionPosterCoordinator(3)
        val calls = mutableListOf<String>()
        val candidates = listOf(film(1, "1.mkv"), film(2, "2.mkv"), film(3, "3.mkv"), film(4, "4.mkv"))

        val failed = coordinator.resolve(
            key = "col:702",
            candidates = candidates,
            cachedPosterOf = { null },
            fetchPosterOf = { f ->
                calls += f.path
                throw RuntimeException("timeout")
            }
        )
        assertNull(failed)
        assertEquals(listOf("1.mkv"), calls)
        assertEquals(0, coordinator.activeCount())

        val retried = coordinator.resolve(
            key = "col:702",
            candidates = candidates,
            cachedPosterOf = { null },
            fetchPosterOf = { f ->
                calls += "retry:" + f.path
                if (f.path == "2.mkv") "/api/poster/img/w500/2.jpg" else null
            }
        )
        assertEquals("/api/poster/img/w500/2.jpg", retried)
        assertEquals(listOf("1.mkv", "retry:1.mkv", "retry:2.mkv"), calls)
    }

    @Test
    fun coordinatorLetsSecondWaiterRetryAndGetPosterWhenFirstCallerCancels() = runBlocking {
        val coordinator = CollectionPosterCoordinator(3)
        val firstStarted = CompletableDeferred<Unit>()
        val candidates = listOf(film(1, "1.mkv"), film(2, "2.mkv"))
        val attempts = AtomicInteger(0)

        val first = async {
            coordinator.resolve(
                key = "col:703",
                candidates = candidates,
                cachedPosterOf = { null },
                fetchPosterOf = {
                    val n = attempts.incrementAndGet()
                    if (n == 1) {
                        firstStarted.complete(Unit)
                        delay(5_000)
                    }
                    "/api/poster/img/w500/recovered.jpg"
                }
            )
        }
        firstStarted.await()
        val second = async {
            coordinator.resolve(
                key = "col:703",
                candidates = candidates,
                cachedPosterOf = { null },
                fetchPosterOf = { f ->
                    if (f.path == "2.mkv") "/api/poster/img/w500/recovered.jpg" else null
                }
            )
        }

        // Wait until the second caller is suspended awaiting the first caller's deferred.
        delay(20)
        first.cancel()

        assertEquals("/api/poster/img/w500/recovered.jpg", second.await())
        assertEquals(0, coordinator.activeCount())
    }
}
