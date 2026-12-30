package ru.suslikovanora.media.player

import ru.suslikovanora.media.core.sync.WatchEntry
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class PlayerWatchProgressTest {
    @Test fun syncedResetOverridesCachedPositions() {
        val reset = WatchEntry("10|Episode 04.mkv", 0, 100_000, 200)
        assertEquals(0L, PlayerWatchProgress.resumePosition(reset, 55_000, 50_000))
        assertEquals(0L, PlayerWatchProgress.resumePosition(reset.copy(pos = 4_999), null, 50_000))
        assertEquals(40_000L, PlayerWatchProgress.resumePosition(reset.copy(pos = 40_000), null, null))
        assertEquals(55_000L, PlayerWatchProgress.resumePosition(null, 55_000, null))
    }

    @Test fun opensInTheMiddleWithoutBorrowingTheFirstEpisodeKey() {
        val keys = listOf("10|Episode 04.mkv", "10|Episode 05.mkv", "10|Episode 06.mkv")
        val start = keys[1]
        assertEquals(start, PlayerWatchProgress.watchKeyForQueue(start, keys, -1))
        assertEquals(start, PlayerWatchProgress.watchKeyForQueue(start, keys, 1))
        assertEquals(keys[2], PlayerWatchProgress.watchKeyForQueue(start, keys, 2))
        assertNull(PlayerWatchProgress.watchKeyForQueue(null, keys, -1))
        assertNull(PlayerWatchProgress.watchKeyForQueue(start, keys, 3))
    }
}
