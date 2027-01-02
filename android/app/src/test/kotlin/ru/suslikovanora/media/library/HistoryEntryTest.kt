package ru.suslikovanora.media.library

import org.json.JSONObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class HistoryEntryTest {
    @Test
    fun parsesRewatchingMovieFromNewAndOldApiResponses() {
        val fromNewServer = HistoryEntry.parse(JSONObject()
            .put("tid", "tmdb:movie:1")
            .put("kind", "movie")
            .put("completed", true)
            .put("rewatching", true)
            .put("currentCompleted", true)
            .put("progress", 0.25))
        assertNotNull(fromNewServer)
        assertTrue(fromNewServer.completed)
        assertTrue(fromNewServer.rewatching)
        assertTrue(fromNewServer.movieRewatch)
        assertEquals(0.25f, fromNewServer.progress)

        val fromOldServer = HistoryEntry.parse(JSONObject()
            .put("tid", "tmdb:movie:2")
            .put("kind", "movie")
            .put("completed", true)
            .put("rewatching", true)
            .put("currentCompleted", false)
            .put("progress", 0.35))
        assertNotNull(fromOldServer)
        assertTrue(fromOldServer.completed)
        assertTrue(fromOldServer.rewatching)
        assertTrue(fromOldServer.movieRewatch)
        assertEquals(0.35f, fromOldServer.progress)
    }

    @Test
    fun handlesMissingAndNullFieldsUsingServerCompatibilityRule() {
        val legacyMovie = HistoryEntry.parse(JSONObject()
            .put("tid", "magnet:3")
            .put("completed", true)
            .put("rewatching", true)
            .put("currentCompleted", false))
        assertNotNull(legacyMovie)
        assertTrue(legacyMovie.completed)
        assertTrue(legacyMovie.rewatching)
        assertTrue(legacyMovie.movieRewatch)

        val completedNullCurrent = HistoryEntry.parse(JSONObject()
            .put("tid", "tmdb:movie:4")
            .put("kind", "movie")
            .put("completed", true)
            .put("currentCompleted", JSONObject.NULL))
        assertNotNull(completedNullCurrent)
        assertTrue(completedNullCurrent.completed)
        assertFalse(completedNullCurrent.rewatching)
        assertFalse(completedNullCurrent.movieRewatch)

        val completedNoCurrentNoRewatching = HistoryEntry.parse(JSONObject()
            .put("tid", "tmdb:movie:5")
            .put("completed", true))
        assertNotNull(completedNoCurrentNoRewatching)
        assertTrue(completedNoCurrentNoRewatching.completed)
        assertFalse(completedNoCurrentNoRewatching.rewatching)
        assertFalse(completedNoCurrentNoRewatching.movieRewatch)
    }

    @Test
    fun keepsFirstWatchAndSeriesEpisodeFilteringUnchanged() {
        val firstWatch = HistoryEntry.parse(JSONObject()
            .put("tid", "tmdb:movie:6")
            .put("kind", "movie")
            .put("completed", false)
            .put("rewatching", false)
            .put("currentCompleted", false)
            .put("progress", 0.2))
        assertNotNull(firstWatch)
        assertFalse(firstWatch.completed)
        assertFalse(firstWatch.rewatching)
        assertFalse(firstWatch.movieRewatch)

        val episodeWithTopLevelCompleted = HistoryEntry.parse(JSONObject()
            .put("tid", "tmdb:tv:7")
            .put("kind", "tv")
            .put("s", 1)
            .put("e", 2)
            .put("completed", true)
            .put("rewatching", false)
            .put("currentCompleted", false)
            .put("progress", 0.4))
        assertNotNull(episodeWithTopLevelCompleted)
        assertFalse(episodeWithTopLevelCompleted.completed)
        assertFalse(episodeWithTopLevelCompleted.rewatching)
        assertFalse(episodeWithTopLevelCompleted.movieRewatch)

        val seriesRewatchWithoutEpisode = HistoryEntry.parse(JSONObject()
            .put("tid", "tmdb:tv:8")
            .put("kind", "tv")
            .put("completed", true)
            .put("rewatching", true)
            .put("currentCompleted", false)
            .put("progress", 0.3))
        assertNotNull(seriesRewatchWithoutEpisode)
        assertFalse(seriesRewatchWithoutEpisode.completed)
        assertTrue(seriesRewatchWithoutEpisode.rewatching)
        assertFalse(seriesRewatchWithoutEpisode.movieRewatch)
    }
}
