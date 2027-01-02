package ru.suslikovanora.media.library

import ru.suslikovanora.media.core.AiTitle
import ru.suslikovanora.media.core.Episode
import ru.suslikovanora.media.core.LibraryItem
import ru.suslikovanora.media.core.MFile
import ru.suslikovanora.media.core.Magnet
import ru.suslikovanora.media.core.Playable
import ru.suslikovanora.media.core.Season
import ru.suslikovanora.media.core.party.PartyFileRef
import ru.suslikovanora.media.core.sync.WatchEntry
import ru.suslikovanora.media.core.sync.watchForFile
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PlaybackCanonicalIdTest {
    @Test
    fun suggestedAndRejectedIdsCannotLinkReleases() {
        for (status in listOf("suggested", "rejected")) {
            assertCanonicalLink(release(status), MOVIE_ID, expected = false)
        }
    }

    @Test
    fun acceptedIdLinksReleases() {
        assertCanonicalLink(release("accepted"), MOVIE_ID, expected = true)
    }

    @Test
    fun roomOpeningUsesConfirmedTmdbAndNormalizesLegacyAliases() {
        val original = release("accepted")
        val item = original.copy(m = original.m.copy(tid = "tmdb:movie:42"))
        val target = assertNotNull(targetFor(item, item.m.files.first()))
        val request = makeRequest(item, target)
        assertEquals(MOVIE_ID, request.canonicalId)
        assertEquals("tmdb:movie:42", request.roomCanonicalId)

        val remote = PartyFileRef("2|Other release.mkv", "Room film", request.roomCanonicalId, edition = "default")
        assertEquals(target, roomPlayTarget(listOf(item), remote))
        assertEquals(target, roomPlayTarget(listOf(item), remote.copy(canonicalId = "cid:$MOVIE_ID")))
        assertNull(roomPlayTarget(listOf(item), remote.copy(canonicalId = "tmdb:movie:43")))
        assertNull(roomPlayTarget(listOf(item), remote.copy(edition = null)))
    }

    @Test
    fun acceptedCollectionIdCannotLinkItsFilmsToOtherReleases() {
        val item = release("accepted", kind = "collection", canonicalId = "s:42", path = "Work.S01E02.mkv")
        val target = assertCanonicalLink(item, "s:42", expected = false, otherKey = "2|Other.S01E02.mkv")
        val request = makeRequest(item, target)
        assertTrue(request.collection)
        assertFalse(request.series)
        assertEquals(target, roomPlayTarget(listOf(item), roomRef(target, item, target.label)))
    }

    @Test
    fun onlyAcceptedSeriesIdCanMarkASingleFileAsSeries() {
        for (status in listOf("suggested", "rejected", "accepted")) {
            val item = release(status, canonicalId = "s:42", path = "Work.S01E02.mkv")
            val target = assertNotNull(targetFor(item, item.m.files.first()))
            assertEquals(status == "accepted", makeRequest(item, target).series, status)
        }
    }

    private fun assertCanonicalLink(
        item: LibraryItem,
        id: String,
        expected: Boolean,
        otherKey: String = "2|Other release.mkv"
    ): PlayTarget {
        val target = assertNotNull(targetFor(item, item.m.files.first()))
        val expectedId = id.takeIf { expected }
        val ref = roomRef(target, item, target.label)
        val request = makeRequest(item, target)
        assertEquals(expectedId, ref.canonicalId)
        assertEquals(expectedId, request.canonicalId)
        assertEquals(expectedId?.let { "vmagnet:c$it" }, item.canonicalVersionPreferenceKey())

        val roomFile = PartyFileRef(otherKey, "Room film", id, edition = "default")
        assertEquals(target.takeIf { expected }, roomPlayTarget(listOf(item), roomFile))

        val remote = WatchEntry(otherKey, 20_000L, 80_000L, 2L, id)
        val direct = WatchEntry(ref.key, 10_000L, 80_000L, 1L)
        for (cid in listOf(item.effectiveCanonicalId, request.canonicalId)) {
            assertEquals(remote.takeIf { expected },
                watchForFile(request.watchKey, cid, request.series || request.collection, direct = { null }) { sequenceOf(remote) })
            assertEquals(direct,
                watchForFile(request.watchKey, cid, request.series || request.collection, direct = { direct }) { sequenceOf(remote) })
        }
        return target
    }

    private fun makeRequest(item: LibraryItem, target: PlayTarget): PlayRequest = requestFor(
        target, item, "https://example.invalid/video", emptyList(), emptyList(), false, { it.name }, emptyList()
    )

    private fun release(
        status: String,
        kind: String = "movie",
        canonicalId: String = MOVIE_ID,
        path: String = "Film.mkv"
    ): LibraryItem {
        val file = MFile(0, path, path, false, 1, null)
        val other = MFile(1, "Second film.mkv", "Second film.mkv", false, 1, null)
        val files = if (kind == "collection") listOf(file, other) else listOf(file)
        val playable = if (kind == "collection") {
            Playable.Series(listOf(Season(1, files.mapIndexed { index, film -> Episode(1, index + 1, film) })))
        } else Playable.Movie(file)
        val title = AiTitle("Film", null, "test", 0L, status, kind, canonicalId = canonicalId)
        val magnet = Magnet(1, "Film", "Ready", 4, 1, 1, files, true, aiTitle = title)
        return LibraryItem(magnet, playable, "Film", emptyList(), "film")
    }

    private companion object {
        const val MOVIE_ID = "m:42"
    }
}
