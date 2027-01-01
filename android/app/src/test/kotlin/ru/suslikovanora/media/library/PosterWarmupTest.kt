package ru.suslikovanora.media.library

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PosterWarmupTest {
    private val now = 1_700_000_000_000L

    @Test
    fun cachedPosterWithoutRussianTitleStillAllowsWarmup() {
        val posterRaw = "$now|/api/poster/img/w500/dune.jpg||v4"
        val parsed = parseStoredPosterEntry(posterRaw)
        assertTrue(isPosterCacheFresh(parsed, collectionScope = false, minMatcherVersion = 4, nowMs = now))
        assertFalse(isTitleCacheFresh(null, nowMs = now))

        // Background warmup fetches missing Russian title even when poster artwork is already fresh.
        assertTrue(
            shouldFetchPoster(
                imageFresh = true,
                metaFresh = false,
                refreshMetadata = true,
                retryAtMs = 0L,
                nowMs = now
            )
        )
        // Visible tile can render cached artwork immediately without blocking on metadata.
        assertFalse(
            shouldFetchPoster(
                imageFresh = true,
                metaFresh = false,
                refreshMetadata = false,
                retryAtMs = 0L,
                nowMs = now
            )
        )
    }

    @Test
    fun cachedPosterWithExpiredGenreStillAllowsWarmup() {
        val posterRaw = "$now|/api/poster/img/w500/spirited.jpg||v4"
        val parsed = parseStoredPosterEntry(posterRaw)
        assertTrue(isPosterCacheFresh(parsed, collectionScope = false, minMatcherVersion = 4, nowMs = now))
        assertTrue(isTitleCacheFresh("$now|Унесённые призраками", nowMs = now))

        // Legacy code "1" (no language) always needs refresh.
        assertFalse(isGenreCacheFresh("$now|1", nowMs = now))
        // Unknown-language animation "1|" expires after 3 days.
        assertTrue(isGenreCacheFresh("${now - 2L * 86_400_000L}|1|", nowMs = now))
        assertFalse(isGenreCacheFresh("${now - 4L * 86_400_000L}|1|", nowMs = now))
        // Known genre expires after 60 days.
        assertTrue(isGenreCacheFresh("${now - 59L * 86_400_000L}|0", nowMs = now))
        assertFalse(isGenreCacheFresh("${now - 61L * 86_400_000L}|0", nowMs = now))

        assertTrue(
            shouldFetchPoster(
                imageFresh = true,
                metaFresh = false,
                refreshMetadata = true,
                retryAtMs = 0L,
                nowMs = now
            )
        )
    }

    @Test
    fun provisionalBackoffDelaysRetryAndAllowsRetryAfterDelay() {
        assertEquals(5_000L, posterRetryDelayMs(1))
        assertEquals(15_000L, posterRetryDelayMs(2))
        assertEquals(45_000L, posterRetryDelayMs(3))
        assertEquals(3, MAX_POSTER_RETRIES)

        val retryAt = now + posterRetryDelayMs(1)
        // Before delay expires: no request even though no confirmed poster is stored.
        assertFalse(
            shouldFetchPoster(
                imageFresh = false,
                metaFresh = false,
                refreshMetadata = true,
                retryAtMs = retryAt,
                nowMs = now + 1_000L
            )
        )
        // After delay expires: retry proceeds.
        assertTrue(
            shouldFetchPoster(
                imageFresh = false,
                metaFresh = false,
                refreshMetadata = true,
                retryAtMs = retryAt,
                nowMs = retryAt
            )
        )
    }

    @Test
    fun freshPosterAndFreshMetadataSkipNetwork() {
        val parsed = parseStoredPosterEntry("$now|/api/poster/img/w500/ok.jpg||v4")
        assertTrue(isPosterCacheFresh(parsed, collectionScope = false, minMatcherVersion = 4, nowMs = now))
        assertTrue(isTitleCacheFresh("$now|Название", nowMs = now))
        assertTrue(isGenreCacheFresh("$now|0", nowMs = now))
        assertFalse(
            shouldFetchPoster(
                imageFresh = true,
                metaFresh = true,
                refreshMetadata = true,
                retryAtMs = 0L,
                nowMs = now
            )
        )
    }
}
