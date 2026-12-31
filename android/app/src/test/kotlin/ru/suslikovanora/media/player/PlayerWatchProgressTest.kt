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

    @Test fun playingVariantUsesItsMeasuredLengthAfterSwitch() {
        val key = "10|Film.mkv"
        val variant = "11|Film.4K.mkv"
        val (playing, mirror) = PlayerWatchProgress.watchEntries(
            key, variant, 2_400_000, 2_700_000, false, 200, null, 2_300_000
        )
        assertEquals(WatchEntry(variant, 2_400_000, 2_700_000, 200, playbackPos = 2_400_000), playing)
        assertEquals(WatchEntry(key, 2_300_000, 2_300_000, 200, mirrored = true), mirror)
        assertEquals(2_400_000L, PlayerWatchProgress.resumePosition(mirror, null, null, playing))
        assertEquals(0L, PlayerWatchProgress.resumePosition(mirror.copy(pos = 0, at = 201), null, 2_400_000, playing))
    }

    @Test fun newerEntryOverridesStaleVariantStoredWhenLocalStoredIsMissing() {
        val entry = WatchEntry("10|Film.mkv", pos = 500_000, len = 2_700_000, at = 200)
        val staleVariant = WatchEntry("11|Film.4K.mkv", pos = 300_000, len = 2_700_000, at = 150)
        assertEquals(500_000L, PlayerWatchProgress.resumePosition(entry, stored = null, variantStored = 300_000, variant = staleVariant))
        assertEquals(300_000L, PlayerWatchProgress.resumePosition(entry = null, stored = null, variantStored = 300_000, variant = null))
    }

    @Test fun nearEndKeepsMeasuredPositionForStatistics() {
        val (playing, mirror) = PlayerWatchProgress.watchEntries(
            "10|Film.mkv", "11|Film.4K.mkv", 1_790_000, 1_802_000, false, 200, null, 1_730_000
        )
        assertEquals(1_802_000L, playing.pos)
        assertEquals(1_790_000L, playing.playbackPos)
        assertEquals(1_730_000L, mirror.pos)
        assertEquals(0L, PlayerWatchProgress.resumePosition(playing, null, null))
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
