package ru.suslikovanora.media.core

import org.json.JSONObject
import ru.suslikovanora.media.core.party.EpisodeFollow
import ru.suslikovanora.media.core.party.EpisodeSwitchRetry
import ru.suslikovanora.media.core.party.PartyEvent
import ru.suslikovanora.media.core.party.PartyProtocol
import ru.suslikovanora.media.core.party.PartyRoom
import ru.suslikovanora.media.core.party.QueueSession
import ru.suslikovanora.media.core.party.QueueState
import ru.suslikovanora.media.core.party.episodeFollow
import ru.suslikovanora.media.core.sync.WatchEntry
import ru.suslikovanora.media.core.sync.canShareFileProgress
import ru.suslikovanora.media.core.sync.watchFallback
import ru.suslikovanora.media.core.sync.watchForFile
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AndroidPlaybackRegressionTest {
    @Test fun waitsForQueueThenSwitchesOrReturnsControlAndIgnoresOldCallbacks() {
        val session = QueueSession()
        val firstLoad = session.start()
        assertEquals(EpisodeFollow.Wait, episodeFollow(session.state, 2))
        assertEquals(EpisodeFollow.Notify, episodeFollow(session.state, -1))
        assertTrue(session.complete(firstLoad, true))
        assertEquals(EpisodeFollow.Switch, episodeFollow(session.state, 2))
        val secondLoad = session.start()
        session.reset()
        assertFalse(session.complete(secondLoad, true))
        assertEquals(QueueState.Idle, session.state)
        val thirdLoad = session.start()
        assertFalse(session.complete(secondLoad, false))
        assertTrue(session.complete(thirdLoad, false))
        assertEquals(EpisodeFollow.Notify, episodeFollow(session.state, 2))
    }

    @Test fun cancelledRoomEpisodeCanRetryAndRepeatedFailuresGiveControlBack() {
        val retry = EpisodeSwitchRetry()
        retry.select("room" to "episode")
        val cancelled = assertNotNull(retry.start(0))
        assertNull(retry.start(0))
        assertFalse(retry.aborted(cancelled, 0, cancelled = true))
        assertNull(retry.start(2999))

        for (now in listOf(3000L, 6000L, 9000L, 12000L)) {
            val attempt = assertNotNull(retry.start(now))
            assertEquals(now == 12000L, retry.aborted(attempt, now, cancelled = false))
        }
        assertTrue(retry.exhausted)
        assertNull(retry.start(60_000))

        retry.select("room" to "next episode")
        assertFalse(retry.exhausted)
        val current = assertNotNull(retry.start(60_000))
        assertFalse(retry.aborted(cancelled, 60_000, cancelled = true))
        assertNull(retry.start(60_000))
        assertFalse(retry.aborted(current, 60_000, cancelled = false))
    }

    @Test fun fallbackNeverBorrowsProgressForAnUnnumberedEpisodeOrTheSameTorrent() {
        val series = "s:cyberpunk"
        val ep4 = "1|Cyberpunk - Edgerunners - 04 (1080p).mkv"
        val ep5 = "1|Cyberpunk - Edgerunners - 05 (1080p).mkv"
        val old = WatchEntry(ep4, 7_000, 20_000, 10, series)
        assertNull(watchForFile(ep5, series, false, direct = { null }) { sequenceOf(old) })
        val own = old.copy(key = ep5, pos = 3_000)
        assertEquals(own, watchForFile(ep5, series, true, direct = { own }) { error("Direct progress should win") })
        assertNull(watchFallback(ep5, "old-cid", true) { sequenceOf(old.copy(cid = "old-cid")) })
        assertFalse(canShareFileProgress(ep5, "2|Cyberpunk - Edgerunners - 04 (1080p).mkv", true))

        val numbered = "1|WEB/Show.S01E04.mkv"
        val sameTorrent = old.copy(key = "1|BD/Show.S01E04.mkv", at = 30)
        val anotherEdition = old.copy(key = "2|Show.S01E04.mkv", at = 20)
        val nextEpisode = old.copy(key = "3|Show.S01E05.mkv", at = 40)
        assertEquals(anotherEdition, watchFallback(numbered, series, true) { sequenceOf(sameTorrent, anotherEdition, nextEpisode) })
        assertTrue(canShareFileProgress(numbered, anotherEdition.key, true))
        assertFalse(canShareFileProgress(numbered, sameTorrent.key, true))
        val film = old.copy(key = "2|Кино UHD.mkv", cid = "m:film")
        assertEquals(film, watchFallback("1|Кино.mkv", "m:film", false) { sequenceOf(film) })
    }

    @Test fun parsesRoomSnapshotAndPreservesCurrentFilmThroughActivityEvents() {
        val init = assertIs<PartyEvent.Init>(PartyProtocol.parseEventLine("""data: {
          "event":"init", "member":{"id":"guest"}, "room":{
            "id":"a1", "host_id":"host", "hostName":"Ведущая",
            "file":{"key":"1|Film.mkv","name":"Фильм"}, "state":{"seq":20},
            "poll":{"ends_at":5000,"tally":{"2|Next.mkv":1},"all_voted":false},
            "candidates":[{"key":"2|Next.mkv","name":"Следующий фильм","by_name":"Ира"}],
            "watch_activity":{"current":null,"candidates":[
              {"key":"2|Next.mkv","name":"Следующий фильм","viewers":[
                {"name":"Оля","watched":true,"score":8},{"name":"Миша","watched":true,"score":null}
              ]}
            ]}
          }
        }"""))
        var room = PartyRoom().reduce(init)
        assertEquals("Ведущая", room.hostName)
        assertEquals("Ира", room.activity.suggestions.single().author)
        assertEquals(8, room.activity.suggestions.single().viewers.first().score)
        assertNull(room.activity.suggestions.single().viewers.last().score)
        assertEquals(1, room.activity.poll?.tally?.get("2|Next.mkv"))

        val activity = assertNotNull(PartyProtocol.parseEvent("""{"event":"activity_changed","data":{
          "host_name":"Новый ведущий","candidates":[{"key":"2|Next.mkv","name":"Следующий фильм"}],
          "poll":null,"spin":{"key":"2|Next.mkv","name":"Следующий фильм","started_at":50,"ends_at":4000}
        }}"""))
        room = room.reduce(activity)
        assertNull(room.activity.poll)
        assertEquals(4000L, room.activity.spin?.endsAt)
        assertEquals("Новый ведущий", room.hostName)
        assertEquals(2, room.activity.suggestions.single().viewers.size)
        assertEquals("1|Film.mkv", room.file?.key)

        val watch = assertNotNull(PartyProtocol.parseEvent("""{"event":"watch_activity","data":{
          "current":{"key":"1|Film.mkv","viewers":[{"name":"Ира","watched":false,"score":9}]},"candidates":[]
        }}"""))
        room = room.reduce(watch)
        assertEquals(9, room.activity.current?.viewers?.single()?.score)
        assertTrue(room.activity.suggestions.isEmpty())
        assertNotNull(room.activity.spin)

        val stale = assertNotNull(PartyProtocol.parseEvent("""{"event":"state_changed","data":{
          "file":null,"state":{"seq":19}
        }}"""))
        assertEquals(room, room.reduce(stale))
    }

    @Test fun readsFilmDetailsAndToleratesAnOldOrPartialPoster() {
        val details = PosterDetails.parse(JSONObject("""{
          "cast":"Актёры","country":"Россия","directors":"Режиссёр","creators":"Автор",
          "runtime":45,"genres":["драма",null,"фантастика"],"details_version":2
        }"""))
        assertEquals("Автор", details.creators)
        assertEquals("Режиссёр", details.directors)
        assertEquals("Актёры", details.cast)
        assertEquals("Россия", details.country)
        assertEquals(45, details.runtime)
        assertEquals(listOf("драма", "фантастика"), details.genres)
        assertEquals(2, details.version)
        val old = PosterDetails.parse(JSONObject("""{"title":"Старая карточка","directors":null,"runtime":"unknown"}"""))
        assertNull(old.directors)
        assertNull(old.runtime)
        assertTrue(old.genres.isEmpty())
    }
}
