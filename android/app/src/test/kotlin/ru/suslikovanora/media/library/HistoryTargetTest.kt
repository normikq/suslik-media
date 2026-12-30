package ru.suslikovanora.media.library

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import ru.suslikovanora.media.core.Episode
import ru.suslikovanora.media.core.LibraryItem
import ru.suslikovanora.media.core.MFile
import ru.suslikovanora.media.core.Magnet
import ru.suslikovanora.media.core.Playable
import ru.suslikovanora.media.core.Season
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class HistoryTargetTest {
    private val firstSeason = release(1, 1, "Show.S01E03.mkv")
    private val secondSeason = release(2, 2, "Show.S02E03.mkv")
    private val alternate = release(3, 2, "Show.S02E03.1080p.mkv")

    @Test
    fun refreshPreservesHistoryBeyondTheFirstHundredEntries() = runBlocking {
        val requests = mutableListOf<Pair<Int, Int>>()
        val result = loadHistoryPages(0, 150) { offset, limit ->
            requests += offset to limit
            JSONObject().put("hasMore", true).put("items", JSONArray().apply {
                for (id in offset until offset + limit) put(JSONObject().put("tid", "tmdb:movie:$id"))
            })
        }
        assertEquals(listOf(0 to 100, 100 to 50), requests)
        assertEquals(150, result.offset)
        assertEquals(150, result.items.size)
    }

    @Test
    fun unspecifiedSeasonKeepsTheSameEpisodeNumberInSeasonOne() {
        val target = historyReleaseTarget(secondSeason, listOf(firstSeason), null, 3, secondSeason.m.files.single().path)
        assertEquals(1L, target?.magnetId)
    }

    @Test
    fun usesTheRequestedSeasonAcrossReleasesWhenTheServerReturnsAFallbackPath() {
        val target = historyReleaseTarget(firstSeason, listOf(secondSeason), 2, 3, firstSeason.m.files.single().path)
        assertEquals(2L, target?.magnetId)
        assertEquals(secondSeason.m.files.single(), target?.file)
    }

    @Test
    fun prefersAnExactPathWithinTheRequestedEpisode() {
        val target = historyReleaseTarget(secondSeason, listOf(alternate), 2, 3, alternate.m.files.single().path)
        assertEquals(3L, target?.magnetId)
    }

    @Test
    fun usesTheServerFallbackWhenTheRequestedEpisodeIsGone() {
        val file = firstSeason.m.files.single()
        val target = historyReleaseTarget(firstSeason, emptyList(), 2, 3, file.path)
        assertEquals(1L, target?.magnetId)
        assertEquals(file, target?.file)
    }

    @Test
    fun leavesMissingFilesToTheDefaultLibraryTarget() {
        assertNull(historyReleaseTarget(firstSeason, emptyList(), 2, 3, "missing.mkv"))
    }

    private fun release(id: Long, season: Int, path: String): LibraryItem {
        val file = MFile(0, path, path, false, 1, "https://example.invalid/$id")
        val magnet = Magnet(id, "Show", "Ready", 4, 1, 1, listOf(file), true)
        val series = Playable.Series(listOf(Season(season, listOf(Episode(season, 3, file)))))
        return LibraryItem(magnet, series, "Show", emptyList(), "show")
    }
}
