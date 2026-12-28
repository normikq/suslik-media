package ru.suslikovanora.media.player

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class PlayerWatchProgressTest {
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
