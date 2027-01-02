package ru.suslikovanora.media.player

import ru.suslikovanora.media.core.sync.SubtitleState
import ru.suslikovanora.media.core.sync.WatchEntry
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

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

    @Test fun seekBoundaryRulesForDiscreteContinuousAndSystemOrigins() {
        val len = 60_000L
        // Discrete +10s step records boundary when clamped position changes
        assertTrue(PlayerWatchProgress.shouldRecordSeekBoundary(
            PlayerWatchProgress.Companion.SeekOrigin.USER_DISCRETE, 10_000L, PlayerWatchProgress.clampSeekTarget(20_000L, len)
        ))
        // Discrete rewind records boundary
        assertTrue(PlayerWatchProgress.shouldRecordSeekBoundary(
            PlayerWatchProgress.Companion.SeekOrigin.USER_DISCRETE, 20_000L, PlayerWatchProgress.clampSeekTarget(10_000L, len)
        ))
        // Clamped at start (already at 0) -> no boundary
        assertFalse(PlayerWatchProgress.shouldRecordSeekBoundary(
            PlayerWatchProgress.Companion.SeekOrigin.USER_DISCRETE, 0L, PlayerWatchProgress.clampSeekTarget(-10_000L, len)
        ))
        // Clamped at end (already at len - 1000) -> no boundary
        assertFalse(PlayerWatchProgress.shouldRecordSeekBoundary(
            PlayerWatchProgress.Companion.SeekOrigin.USER_DISCRETE, 59_000L, PlayerWatchProgress.clampSeekTarget(70_000L, len)
        ))
        // Watchdog/system seek never creates boundary
        assertFalse(PlayerWatchProgress.shouldRecordSeekBoundary(
            PlayerWatchProgress.Companion.SeekOrigin.SYSTEM, 10_000L, 40_000L
        ))
        // Continuous user seek uses 5s fallback threshold
        assertFalse(PlayerWatchProgress.shouldRecordSeekBoundary(
            PlayerWatchProgress.Companion.SeekOrigin.USER_CONTINUOUS, 10_000L, 14_999L
        ))
        assertTrue(PlayerWatchProgress.shouldRecordSeekBoundary(
            PlayerWatchProgress.Companion.SeekOrigin.USER_CONTINUOUS, 10_000L, 15_000L
        ))
    }

    @Test fun subtitleStateAttachedOnlyToPlayingEntryNeverMirror() {
        val sub = SubtitleState.on("ru", "Русские")
        val (playing, mirror) = PlayerWatchProgress.watchEntries(
            "10|Film.mkv", "11|Film.4K.mkv", 120_000, 1_800_000, false, 200, null, 1_800_000, subState = sub
        )
        assertEquals(sub, playing.subState)
        assertNull(mirror.subState)
    }

    @Test fun seekTrackerConfirmsOnlyMatchingEngineCallbackNeverDuplicateOrStale() {
        val tracker = PlayerWatchProgress.SeekTracker(toleranceMs = 12_000L, keyframeMaxMs = 25_000L)
        val origin = PlayerWatchProgress.Companion.SeekOrigin.USER_DISCRETE

        // 100s -> 110s: duplicate callback ignored, stale generation rejected
        tracker.begin(generation = 1, targetMs = 110_000L, origin = origin, preSeekMs = 100_000L)
        assertNull(tracker.confirm(generation = 0, actualPositionMs = 110_000L))
        val ok1 = tracker.confirm(generation = 1, actualPositionMs = 110_000L)
        assertEquals(110_000L, ok1?.targetMs)
        assertNull(tracker.confirm(generation = 1, actualPositionMs = 110_000L))

        // Rewind 110s -> 100s (also valid while paused)
        tracker.begin(generation = 1, targetMs = 100_000L, origin = origin, preSeekMs = 110_000L)
        val ok2 = tracker.confirm(generation = 1, actualPositionMs = 100_000L)
        assertEquals(100_000L, ok2?.targetMs)

        // Superseded seek: late callback near old preSeekMs rejected, real target accepted
        tracker.begin(generation = 2, targetMs = 150_000L, origin = origin, preSeekMs = 100_000L)
        assertNull(tracker.confirm(generation = 2, actualPositionMs = 100_000L))
        assertEquals(150_000L, tracker.confirm(generation = 2, actualPositionMs = 150_000L)?.targetMs)

        // Seek to 0 is valid
        tracker.begin(generation = 2, targetMs = 0L, origin = origin, preSeekMs = 15_000L)
        assertEquals(0L, tracker.confirm(generation = 2, actualPositionMs = 0L)?.targetMs)

        // Invalidated on episode switch / cancel
        tracker.begin(generation = 2, targetMs = 60_000L, origin = origin, preSeekMs = 40_000L)
        tracker.invalidate()
        assertNull(tracker.confirm(generation = 2, actualPositionMs = 60_000L))
    }

    @Test fun watchEntriesKeepSeparateFileIdentitiesForPlayingAndMirror() {
        val (playing, mirror) = PlayerWatchProgress.watchEntries(
            key = "10|Col/Dune.2021.mkv",
            playingVariant = "20|Dune.2021.4K.mkv",
            time = 1_200_000L,
            length = 3_600_000L,
            isEnded = false,
            at = 500L,
            cid = "tmdb:movie:438631",
            savedLength = 3_500_000L,
            mirrorCid = "cid:m:dune_2021"
        )
        assertEquals("20|Dune.2021.4K.mkv", playing.key)
        assertEquals("tmdb:movie:438631", playing.cid)
        assertEquals("10|Col/Dune.2021.mkv", mirror.key)
        assertEquals("cid:m:dune_2021", mirror.cid)
        assertTrue(mirror.mirrored)
    }

    @Test fun mirroredWatchKeyPrefersFilmSourceCallbackOverLegacySeriesRules() {
        assertEquals(
            "20|Dune.2021.4K.mkv",
            PlayerWatchProgress.resolveMirroredWatchKey(
                key = "10|Col/Dune.2021.mkv",
                variantKey = "20|Dune.2021.4K.mkv",
                cid = "m:dune_trilogy",
                isSeriesOrCollection = true,
                canMirrorKeys = { _, _ -> true },
                titleIdOf = { id -> if (id == 10L) "tmdb:movie:999" else "tmdb:movie:438631" }
            )
        )
        assertNull(
            PlayerWatchProgress.resolveMirroredWatchKey(
                key = "10|Col/Dune.2021.mkv",
                variantKey = "10|Col/Dune.2024.mkv",
                cid = "m:dune_trilogy",
                isSeriesOrCollection = true,
                canMirrorKeys = { _, _ -> false },
                titleIdOf = { "tmdb:movie:438631" }
            )
        )
        // Different editions blocked by film source callback even with same tid
        assertNull(
            PlayerWatchProgress.resolveMirroredWatchKey(
                key = "10|Dune.2021.Theatrical.mkv",
                variantKey = "20|Dune.2021.Extended.mkv",
                cid = "m:dune",
                isSeriesOrCollection = false,
                canMirrorKeys = { _, _ -> false },
                titleIdOf = { "tmdb:movie:438631" }
            )
        )
        // Real TV series defers to legacy canShareFileProgress + getWatchTitleId
        assertNull(
            PlayerWatchProgress.resolveMirroredWatchKey(
                key = "10|Show.S01E01.mkv",
                variantKey = "20|Show.S01E02.mkv",
                cid = "s:show",
                isSeriesOrCollection = true,
                canMirrorKeys = { _, _ -> null },
                titleIdOf = { "tmdb:tv:123" }
            )
        )
        assertEquals(
            "20|Show.S01E01.mkv",
            PlayerWatchProgress.resolveMirroredWatchKey(
                key = "10|Show.S01E01.mkv",
                variantKey = "20|Show.S01E01.mkv",
                cid = "s:show",
                isSeriesOrCollection = true,
                canMirrorKeys = { _, _ -> null },
                titleIdOf = { "tmdb:tv:123" }
            )
        )
    }

    @Test
    fun resolveResumeProgressMatchesCardAndPlayerAndFiltersBeforeNewest() {
        val soloKey = "101|The.Gift.2021.1080p.mkv"
        val colPartKey = "100|Pack/The Gift (2021).mkv"
        val wrongEditionKey = "102|The.Gift.2021.Extended.mkv"
        val neighborPartKey = "100|Pack/Other Film (2022).mkv"

        val colWatch = WatchEntry(colPartKey, pos = 420_000L, len = 5_400_000L, at = 1_000L, cid = "m:gift")
        val wrongEditionNewer = WatchEntry(wrongEditionKey, pos = 900_000L, len = 6_000_000L, at = 2_000L, cid = "m:gift")
        val neighborNewer = WatchEntry(neighborPartKey, pos = 1_200_000L, len = 5_000_000L, at = 3_000L, cid = "m:gift")

        // Solo -> collection part (linked by title+year): skips newer wrong edition & neighboring part with same cid
        val fromSolo = PlayerWatchProgress.resolveResumeProgress(
            targetKey = soloKey,
            alternativeKeys = listOf(colPartKey),
            directWatch = null,
            watchByKey = { k -> if (k == colPartKey) colWatch else null },
            storedPosByKey = { k -> if (k == colPartKey) 425_000L else null },
            fallbackCandidates = { sequenceOf(wrongEditionNewer, neighborNewer, colWatch) },
            allowFallbackCandidate = { cand -> cand.key == colPartKey }
        )
        assertEquals(colPartKey, fromSolo.sourceKey)
        assertEquals(425_000L, fromSolo.resumeAtMs)

        // Reverse direction: collection part -> solo
        val soloWatch = WatchEntry(soloKey, pos = 600_000L, len = 5_400_000L, at = 1_500L, cid = "m:gift")
        val fromCol = PlayerWatchProgress.resolveResumeProgress(
            targetKey = colPartKey,
            alternativeKeys = listOf(soloKey),
            directWatch = null,
            watchByKey = { k -> if (k == soloKey) soloWatch else null },
            storedPosByKey = { null },
            fallbackCandidates = { sequenceOf(wrongEditionNewer, soloWatch) },
            allowFallbackCandidate = { cand -> cand.key == soloKey }
        )
        assertEquals(soloKey, fromCol.sourceKey)
        assertEquals(600_000L, fromCol.resumeAtMs)

        // Direct key always wins even when alternative is newer
        val directOlder = WatchEntry(soloKey, pos = 180_000L, len = 5_400_000L, at = 500L, cid = "m:gift")
        val altNewer = WatchEntry(colPartKey, pos = 700_000L, len = 5_400_000L, at = 5_000L, cid = "m:gift")
        val directWins = PlayerWatchProgress.resolveResumeProgress(
            targetKey = soloKey,
            alternativeKeys = listOf(colPartKey),
            directWatch = directOlder,
            watchByKey = { k -> if (k == colPartKey) altNewer else directOlder },
            storedPosByKey = { null },
            fallbackCandidates = { sequenceOf(altNewer) },
            allowFallbackCandidate = { true }
        )
        assertEquals(soloKey, directWins.sourceKey)
        assertEquals(180_000L, directWins.resumeAtMs)

        // Unconfirmable cid fallback entry is excluded
        val unknownCidOnly = WatchEntry("999|Unknown.mkv", pos = 800_000L, len = 5_000_000L, at = 9_000L, cid = "m:gift")
        val blocked = PlayerWatchProgress.resolveResumeProgress(
            targetKey = soloKey,
            alternativeKeys = emptyList(),
            directWatch = null,
            watchByKey = { null },
            storedPosByKey = { null },
            fallbackCandidates = { sequenceOf(unknownCidOnly) },
            allowFallbackCandidate = { false }
        )
        assertNull(blocked.sourceKey)
        assertEquals(0L, blocked.resumeAtMs)

        // Completion threshold (> len - 15s) yields 0L
        val finished = WatchEntry(colPartKey, pos = 5_390_000L, len = 5_400_000L, at = 2_000L)
        val finishedRes = PlayerWatchProgress.resolveResumeProgress(
            targetKey = soloKey,
            alternativeKeys = listOf(colPartKey),
            directWatch = null,
            watchByKey = { finished },
            storedPosByKey = { 5_390_000L },
            fallbackCandidates = { emptySequence() },
            allowFallbackCandidate = { true }
        )
        assertEquals(0L, finishedRes.resumeAtMs)
    }
}
