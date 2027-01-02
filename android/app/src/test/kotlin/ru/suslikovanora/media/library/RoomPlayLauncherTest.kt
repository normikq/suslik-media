package ru.suslikovanora.media.library

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import ru.suslikovanora.media.core.AiTitle
import ru.suslikovanora.media.core.FilmSource
import ru.suslikovanora.media.core.FilmSourceIndex
import ru.suslikovanora.media.core.LibraryItem
import ru.suslikovanora.media.core.MFile
import ru.suslikovanora.media.core.Magnet
import ru.suslikovanora.media.core.MediaMeta
import ru.suslikovanora.media.core.Playable
import ru.suslikovanora.media.core.VersionGrouping
import ru.suslikovanora.media.core.buildPartyVariant
import ru.suslikovanora.media.core.isCollection
import ru.suslikovanora.media.core.party.PartyFileRef
import ru.suslikovanora.media.core.party.PartyRoom
import ru.suslikovanora.media.core.party.PartyState
import ru.suslikovanora.media.core.party.PartyVariant
import ru.suslikovanora.media.core.prepareItems
import ru.suslikovanora.media.party.Party
import ru.suslikovanora.media.player.RoomVariantLibrary
import java.util.Collections
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RoomPlayLauncherTest {
    private val clockMs = AtomicLong(10_000L)

    @BeforeTest
    fun setUp() {
        clockMs.set(10_000L)
        Party.testMonoMs = { clockMs.get() }
    }

    @AfterTest
    fun tearDown() {
        Party.testActionRecorder = null
        Party.testPost = null
        Party.testMonoMs = null
        Party.resetForTest(PartyRoom(), null, null, connected = false)
    }

    private fun movieMagnet(
        id: Long,
        title: String,
        path: String,
        tid: String? = null,
        cid: String? = null,
        edition: String = "extended",
        year: Int = 2022
    ) = Magnet(
        id = id,
        name = "$title $year $edition 1080p",
        status = "Ready",
        statusCode = 4,
        size = 8_000_000_000L,
        downloaded = 8_000_000_000L,
        files = listOf(MFile(0, path, path, false, 8_000_000_000L, "https://ad/$id")),
        canRemove = true,
        tid = tid,
        meta = MediaMeta(title, title, year, "movie", edition, "tmdb", emptyList()),
        aiTitle = cid?.let {
            AiTitle(title, null, "test", 1L, "accepted", kind = "movie", edition = edition, year = year, canonicalId = it)
        }
    )

    private fun realLibrary(items: List<LibraryItem>): RoomVariantLibrary {
        val index = FilmSourceIndex(items)
        return object : RoomVariantLibrary {
            override fun filmSource(watchKey: String): FilmSource? {
                val bar = watchKey.indexOf('|')
                if (bar <= 0 || bar + 1 >= watchKey.length) return null
                val magId = watchKey.substring(0, bar).toLongOrNull() ?: return null
                val path = watchKey.substring(bar + 1)
                val it = items.firstOrNull { it.m.id == magId } ?: return null
                val file = it.m.files.firstOrNull { !it.isFolder && it.path == path } ?: return null
                return FilmSource(it, file)
            }

            override fun hasMagnet(magnetId: Long): Boolean = items.any { it.m.id == magnetId }

            override fun isSeriesMagnet(magnetId: Long): Boolean {
                val it = items.firstOrNull { it.m.id == magnetId } ?: return false
                return it.playable is Playable.Series && !isCollection(it.playable, it.m)
            }

            override fun canMatchFilmProgress(keyA: String, keyB: String): Boolean? {
                val a = filmSource(keyA) ?: return null
                val b = filmSource(keyB) ?: return null
                val aCol = isCollection(a.item.playable, a.item.m)
                val bCol = isCollection(b.item.playable, b.item.m)
                if (!aCol && !bCol && !(a.item.playable is Playable.Movie && b.item.playable is Playable.Movie)) return null
                return index.matches(a.item, a.file, b.item, b.file, VersionGrouping.SameEdition)
            }

            override fun localVariantsFor(watchKey: String): List<PartyVariant> {
                val src = filmSource(watchKey) ?: return emptyList()
                return index.find(src.item, src.file, VersionGrouping.SameEdition)
                    .map { s -> buildPartyVariant(s.item, s.file, null, null) }
                    .sortedByDescending { it.score }
            }
        }
    }

    private suspend fun flushOutboxAndCollect(sent: List<JSONObject>, sentinel: CompletableDeferred<Unit>): List<JSONObject> {
        Party.sendVariantChange("FLUSH_SENTINEL", null, Party.roomId, Party.file?.key)
        withTimeout(5_000) { sentinel.await() }
        return synchronized(sent) {
            sent.filter { it.optString("type") == "change_file" }
        }
    }

    private fun hostRoom(
        roomId: String,
        file: PartyFileRef,
        posSec: Double = 42.0,
        playing: Boolean = true,
        seq: Long = 1L
    ) {
        Party.clock.reset()
        Party.clock.addSample(clockMs.get(), clockMs.get(), 100_000L)
        Party.resetForTest(
            PartyRoom(
                id = roomId,
                hostId = "host-user",
                hostKey = Party.myKey,
                hostName = "Host",
                file = file,
                state = PartyState(playing = playing, pos = posSec, rate = 1.0, anchorServerMs = 100_000L, seq = seq)
            ),
            roomId = roomId,
            myUserId = "host-user",
            connected = true
        )
    }

    @Test
    fun hostOpensCurrentRoomFilmWithEquivalentCidWithoutChangeFile() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<JSONObject>())
        val sentinel = CompletableDeferred<Unit>()
        Party.testPost = { _, body ->
            sent += body
            if (body.optString("type") == "variant_change" && body.optString("variant_key") == "FLUSH_SENTINEL") {
                sentinel.complete(Unit)
            }
            JSONObject()
        }

        val localItem = prepareItems(
            listOf(movieMagnet(501L, "Secret", "Secret.2022.Extended.mkv", tid = null, cid = "m:secret", edition = "extended"))
        )
        val library = realLibrary(localItem)
        val roomFile = PartyFileRef(
            key = "999|Remote.Secret.2022.Extended.mkv",
            title = "Secret",
            canonicalId = "cid:m:secret",
            edition = "extended"
        )
        hostRoom("ROOM1", roomFile, posSec = 42.0, playing = true)

        val linkStarted = CompletableDeferred<Unit>()
        val releaseLink = CompletableDeferred<String>()
        val launched = ArrayList<Pair<PlayRequest, String?>>()

        val job = async {
            RoomPlayLauncher.openRoomFilm(
                items = localItem,
                roomFile = roomFile,
                library = library,
                prepareLinks = {
                    linkStarted.complete(Unit)
                    releaseLink.await()
                },
                buildRequest = { target, url, startMs, ctx ->
                    val item = localItem.first { it.m.id == target.magnetId }
                    requestFor(target, item, url, emptyList(), emptyList(), false, { it.name }, library.localVariantsFor("501|Secret.2022.Extended.mkv"))
                        .copy(startMs = startMs, roomOpen = ctx)
                },
                startPlayer = { req, guestRoom -> launched += req to guestRoom }
            )
        }

        withTimeout(5_000) { linkStarted.await() }
        // Advance room time while link preparation is in flight
        clockMs.addAndGet(3_500L)
        releaseLink.complete("https://mirror.invalid/secret.mkv")

        val result = withTimeout(5_000) { job.await() }
        val ok = assertIs<RoomLaunchResult.Launched>(result)
        assertEquals(1, launched.size)
        assertEquals("501|Secret.2022.Extended.mkv", ok.request.watchKey)
        assertEquals(45_500L, ok.request.startMs)
        assertNull(ok.guestRoomId)
        assertEquals(roomFile.key, Party.file?.key)

        val changeFiles = flushOutboxAndCollect(sent, sentinel)
        assertTrue(changeFiles.isEmpty(), "Expected no change_file when host opens current room film, got: $changeFiles")
    }

    @Test
    fun hostRoomOpenAbortsWhenRoomFilmChangesDuringAsyncPrepare() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<JSONObject>())
        val sentinel = CompletableDeferred<Unit>()
        Party.testPost = { _, body ->
            sent += body
            if (body.optString("type") == "variant_change" && body.optString("variant_key") == "FLUSH_SENTINEL") {
                sentinel.complete(Unit)
            }
            JSONObject()
        }

        val items = prepareItems(
            listOf(movieMagnet(501L, "Secret", "Secret.2022.Extended.mkv", tid = null, cid = "m:secret", edition = "extended"))
        )
        val library = realLibrary(items)
        val roomFile = PartyFileRef("999|Remote.Secret.mkv", "Secret", canonicalId = "cid:m:secret", edition = "extended")
        val nextFile = PartyFileRef("998|Other.Film.mkv", "Other", canonicalId = "cid:m:other", edition = "default")
        hostRoom("ROOM1", roomFile, posSec = 42.0)

        val linkStarted = CompletableDeferred<Unit>()
        val releaseLink = CompletableDeferred<String>()
        val launched = ArrayList<PlayRequest>()

        val job = async {
            RoomPlayLauncher.openRoomFilm(
                items = items,
                roomFile = roomFile,
                library = library,
                prepareLinks = {
                    linkStarted.complete(Unit)
                    releaseLink.await()
                },
                buildRequest = { target, url, startMs, ctx ->
                    val item = items.first { it.m.id == target.magnetId }
                    requestFor(target, item, url, emptyList(), emptyList(), false, { it.name }, emptyList())
                        .copy(startMs = startMs, roomOpen = ctx)
                },
                startPlayer = { req, _ -> launched += req }
            )
        }

        withTimeout(5_000) { linkStarted.await() }
        // Room switches to another film before link preparation completes
        hostRoom("ROOM1", nextFile, posSec = 10.0, seq = 2L)
        releaseLink.complete("https://mirror.invalid/secret.mkv")

        val result = withTimeout(5_000) { job.await() }
        assertIs<RoomLaunchResult.StaleRoomContext>(result)
        assertTrue(launched.isEmpty())
        assertEquals(nextFile.key, Party.file?.key)

        val changeFiles = flushOutboxAndCollect(sent, sentinel)
        assertTrue(changeFiles.isEmpty(), "Expected no change_file after stale room film switch, got: $changeFiles")
    }

    @Test
    fun hostRoomOpenAbortsWhenRoomChangesEvenWithSameFilmKey() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<JSONObject>())
        val sentinel = CompletableDeferred<Unit>()
        Party.testPost = { _, body ->
            sent += body
            if (body.optString("type") == "variant_change" && body.optString("variant_key") == "FLUSH_SENTINEL") {
                sentinel.complete(Unit)
            }
            JSONObject()
        }

        val items = prepareItems(
            listOf(movieMagnet(501L, "Secret", "Secret.2022.Extended.mkv", tid = null, cid = "m:secret", edition = "extended"))
        )
        val library = realLibrary(items)
        val roomFile = PartyFileRef("999|Remote.Secret.mkv", "Secret", canonicalId = "cid:m:secret", edition = "extended")
        hostRoom("ROOM1", roomFile, posSec = 42.0)

        val linkStarted = CompletableDeferred<Unit>()
        val releaseLink = CompletableDeferred<String>()
        val launched = ArrayList<PlayRequest>()

        val job = async {
            RoomPlayLauncher.openRoomFilm(
                items = items,
                roomFile = roomFile,
                library = library,
                prepareLinks = {
                    linkStarted.complete(Unit)
                    releaseLink.await()
                },
                buildRequest = { target, url, startMs, ctx ->
                    val item = items.first { it.m.id == target.magnetId }
                    requestFor(target, item, url, emptyList(), emptyList(), false, { it.name }, emptyList())
                        .copy(startMs = startMs, roomOpen = ctx)
                },
                startPlayer = { req, _ -> launched += req }
            )
        }

        withTimeout(5_000) { linkStarted.await() }
        // User moved to a different room that happens to have the same file key
        hostRoom("ROOM2", roomFile, posSec = 5.0, seq = 1L)
        releaseLink.complete("https://mirror.invalid/secret.mkv")

        val result = withTimeout(5_000) { job.await() }
        assertIs<RoomLaunchResult.StaleRoomContext>(result)
        assertTrue(launched.isEmpty())

        val changeFiles = flushOutboxAndCollect(sent, sentinel)
        assertTrue(changeFiles.isEmpty(), "Expected no change_file after switching rooms, got: $changeFiles")
    }

    @Test
    fun directHandleRejectsStaleContextAndMismatchedIdentityOrEdition() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<JSONObject>())
        val sentinel = CompletableDeferred<Unit>()
        Party.testPost = { _, body ->
            sent += body
            if (body.optString("type") == "variant_change" && body.optString("variant_key") == "FLUSH_SENTINEL") {
                sentinel.complete(Unit)
            }
            JSONObject()
        }

        val items = prepareItems(
            listOf(
                movieMagnet(
                    501L, "Secret", "Secret.2022.Extended.mkv",
                    tid = "tmdb:movie:9001", cid = "m:secret", edition = "extended"
                )
            )
        )
        val library = realLibrary(items)
        val item = items.first()
        val target = targetFor(item, item.m.files.first())!!
        val launched = ArrayList<PlayRequest>()

        // 1. Stale room ID
        val roomFile = PartyFileRef("999|Remote.Secret.mkv", "Secret", canonicalId = "cid:m:secret", edition = "extended")
        hostRoom("ROOM2", roomFile, posSec = 42.0)
        val staleReq = requestFor(target, item, "https://mirror.invalid/secret.mkv", emptyList(), emptyList(), false, { it.name }, emptyList())
            .copy(startMs = 42_000L, roomOpen = RoomFilmOpenContext("ROOM1", roomFile.key))
        assertIs<RoomLaunchResult.StaleRoomContext>(
            RoomPlayLauncher.handle(staleReq, library, { req, _ -> launched += req })
        )

        // 2. Different confirmed TMDB ID (same AI alias and edition)
        val wrongTmdb = PartyFileRef("999|Remote.Secret.mkv", "Secret", canonicalId = "tmdb:movie:9002", edition = "extended")
        hostRoom("ROOM2", wrongTmdb, posSec = 42.0)
        val mismatchReq = staleReq.copy(roomOpen = RoomFilmOpenContext("ROOM2", wrongTmdb.key))
        assertIs<RoomLaunchResult.RoomFilmMismatch>(
            RoomPlayLauncher.handle(mismatchReq, library, { req, _ -> launched += req })
        )

        // 3. Different edition
        val wrongEdition = PartyFileRef("999|Remote.Secret.mkv", "Secret", canonicalId = "cid:m:secret", edition = "default")
        hostRoom("ROOM2", wrongEdition, posSec = 42.0)
        assertIs<RoomLaunchResult.RoomFilmMismatch>(
            RoomPlayLauncher.handle(mismatchReq.copy(roomOpen = RoomFilmOpenContext("ROOM2", wrongEdition.key)), library, { req, _ -> launched += req })
        )

        assertTrue(launched.isEmpty())
        val changeFiles = flushOutboxAndCollect(sent, sentinel)
        assertTrue(changeFiles.isEmpty())
    }

    @Test
    fun positiveControlExplicitHostChoiceOfAnotherFilmSendsSingleChangeFile() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<JSONObject>())
        val sentinel = CompletableDeferred<Unit>()
        Party.testPost = { _, body ->
            sent += body
            if (body.optString("type") == "variant_change" && body.optString("variant_key") == "FLUSH_SENTINEL") {
                sentinel.complete(Unit)
            }
            JSONObject()
        }

        val items = prepareItems(
            listOf(
                movieMagnet(501L, "Secret", "Secret.2022.Extended.mkv", tid = null, cid = "m:secret", edition = "extended"),
                movieMagnet(502L, "Other", "Other.2023.mkv", tid = "tmdb:movie:5020", cid = "m:other", edition = "default", year = 2023)
            )
        )
        val library = realLibrary(items)
        val currentRoomFile = PartyFileRef("999|Remote.Secret.mkv", "Secret", canonicalId = "cid:m:secret", edition = "extended")
        hostRoom("ROOM1", currentRoomFile, posSec = 42.0)

        val otherItem = items.first { it.m.id == 502L }
        val otherTarget = targetFor(otherItem, otherItem.m.files.first())!!
        val otherRequest = requestFor(
            otherTarget, otherItem, "https://mirror.invalid/other.mkv", emptyList(), emptyList(), false, { it.name }, emptyList()
        )
        val launched = ArrayList<PlayRequest>()

        val result = RoomPlayLauncher.handle(otherRequest, library, { req, _ -> launched += req })
        assertIs<RoomLaunchResult.Launched>(result)
        assertEquals(1, launched.size)
        assertEquals("502|Other.2023.mkv", launched.first().watchKey)

        val changeFiles = flushOutboxAndCollect(sent, sentinel)
        assertEquals(1, changeFiles.size, "Expected exactly one change_file, got: $changeFiles")
        assertEquals("502|Other.2023.mkv", changeFiles.first().getJSONObject("file").getString("key"))
    }

    @Test
    fun roomPlayTargetSkipsStaleVariantsAndMatchesLaunchRules() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<JSONObject>())
        val sentinel = CompletableDeferred<Unit>()
        Party.testPost = { _, body ->
            sent += body
            if (body.optString("type") == "variant_change" && body.optString("variant_key") == "FLUSH_SENTINEL") {
                sentinel.complete(Unit)
            }
            JSONObject()
        }

        val wrongEdition = movieMagnet(601L, "Secret", "Secret.2022.Default.mkv", tid = null, cid = "m:secret", edition = "default")
        val wrongMovie = movieMagnet(602L, "Other", "Other.2022.Extended.mkv", tid = "tmdb:movie:9002", cid = "m:other", edition = "extended")
        val wrongTmdbSameAlias = movieMagnet(604L, "Secret", "Secret.2022.WrongTmdb.mkv", tid = "tmdb:movie:9002", cid = "m:secret", edition = "extended")
        val good = movieMagnet(603L, "Secret", "Secret.2022.Extended.mkv", tid = "tmdb:movie:9001", cid = "m:secret", edition = "extended")
        val allItems = prepareItems(listOf(wrongEdition, wrongMovie, wrongTmdbSameAlias, good))
        val onlyStaleItems = prepareItems(listOf(wrongEdition, wrongMovie, wrongTmdbSameAlias))

        // 1. Stale/mismatched variants appear BEFORE the compatible variant in room.file.variants
        val roomFileWithGoodLater = PartyFileRef(
            key = "999|Remote.Secret.2022.Extended.mkv",
            title = "Secret",
            canonicalId = "cid:m:secret",
            edition = "extended",
            variants = listOf(
                PartyVariant("601|Secret.2022.Default.mkv", "Wrong edition"),
                PartyVariant("602|Other.2022.Extended.mkv", "Wrong movie"),
                PartyVariant("603|Secret.2022.Extended.mkv", "Good extended")
            )
        )
        val pickedFromVariants = roomPlayTarget(allItems, roomFileWithGoodLater)
        assertEquals(603L, pickedFromVariants?.magnetId)

        // 1b. Confirmed TMDB ID mismatch is rejected even when AI alias and edition match
        val tmdbRoomFile = roomFileWithGoodLater.copy(
            canonicalId = "tmdb:movie:9001",
            variants = listOf(
                PartyVariant("604|Secret.2022.WrongTmdb.mkv", "Wrong TMDB"),
                PartyVariant("603|Secret.2022.Extended.mkv", "Good TMDB")
            )
        )
        assertEquals(603L, roomPlayTarget(allItems, tmdbRoomFile)?.magnetId)
        assertNull(roomPlayTarget(onlyStaleItems, tmdbRoomFile))

        // 2. Only stale variants are listed, while the compatible source exists elsewhere in the library
        val roomFileWithOnlyStaleVariants = roomFileWithGoodLater.copy(
            canonicalId = "tmdb:movie:9001",
            variants = listOf(
                PartyVariant("601|Secret.2022.Default.mkv", "Wrong edition"),
                PartyVariant("602|Other.2022.Extended.mkv", "Wrong movie"),
                PartyVariant("604|Secret.2022.WrongTmdb.mkv", "Wrong TMDB")
            )
        )
        val pickedFromLibrary = roomPlayTarget(allItems, roomFileWithOnlyStaleVariants)
        assertEquals(603L, pickedFromLibrary?.magnetId)

        // 3. Only stale/incompatible local items exist -> no button / null target
        assertNull(roomPlayTarget(onlyStaleItems, roomFileWithOnlyStaleVariants))

        // 4. Opening the picked compatible source via the production path succeeds without change_file
        val library = realLibrary(allItems)
        hostRoom("ROOM1", roomFileWithOnlyStaleVariants, posSec = 30.0, playing = true)
        val launched = ArrayList<PlayRequest>()
        val result = RoomPlayLauncher.openRoomFilm(
            items = allItems,
            roomFile = roomFileWithOnlyStaleVariants,
            library = library,
            prepareLinks = { "https://mirror.invalid/secret.mkv" },
            buildRequest = { target, url, startMs, ctx ->
                val item = allItems.first { it.m.id == target.magnetId }
                requestFor(target, item, url, emptyList(), emptyList(), false, { it.name }, library.localVariantsFor("603|Secret.2022.Extended.mkv"))
                    .copy(startMs = startMs, roomOpen = ctx)
            },
            startPlayer = { req, _ -> launched += req }
        )
        val ok = assertIs<RoomLaunchResult.Launched>(result)
        assertEquals("603|Secret.2022.Extended.mkv", ok.request.watchKey)
        assertEquals(1, launched.size)
        val changeFiles = flushOutboxAndCollect(sent, sentinel)
        assertTrue(changeFiles.isEmpty(), "Expected no change_file, got: $changeFiles")
    }

    @Test
    fun movieRoomFileCannotMatchStaleSeriesEpisodeVariant() {
        val ep1 = MFile(0, "Show.S01E01.mkv", "Show.S01E01.mkv", false, 1_000_000_000L, "https://ad/70a")
        val ep2 = MFile(1, "Show.S01E02.mkv", "Show.S01E02.mkv", false, 1_000_000_000L, "https://ad/70b")
        val seriesMagnet = Magnet(
            id = 70L,
            name = "Show S01",
            status = "Ready",
            statusCode = 4,
            size = 2_000_000_000L,
            downloaded = 2_000_000_000L,
            files = listOf(ep1, ep2),
            canRemove = true,
            aiTitle = AiTitle("Show", null, "test", 1L, "accepted", kind = "series", canonicalId = "s:70")
        )
        val localMovie = movieMagnet(603L, "Secret", "Secret.2022.Extended.mkv", tid = "tmdb:movie:9001", cid = "m:secret", edition = "extended")
        val items = prepareItems(listOf(seriesMagnet, localMovie))

        // 1. Remote movie (absent locally) with stale episode variant MUST NOT match the series episode
        val remoteMovieWithStaleEp = PartyFileRef(
            key = "999|Remote.Movie.mkv",
            title = "Movie",
            canonicalId = "cid:m:unrelated",
            edition = "extended",
            variants = listOf(PartyVariant("70|Show.S01E01.mkv", "STALE EP"))
        )
        assertNull(roomPlayTarget(items, remoteMovieWithStaleEp))

        // 2. Local movie without canonicalId in room ref with stale episode variant MUST NOT match the series episode
        val coordinator = ru.suslikovanora.media.player.RoomVariantCoordinator(
            object : RoomVariantLibrary by realLibrary(items) {
                override fun isMovieOrCollectionMagnet(magnetId: Long): Boolean {
                    val it = items.firstOrNull { it.m.id == magnetId } ?: return false
                    return isCollection(it.playable, it.m) || it.playable is Playable.Movie
                }
            }
        )
        val localMovieNoIdWithStaleEp = PartyFileRef(
            key = "603|Secret.2022.Extended.mkv",
            title = "Secret",
            canonicalId = null,
            edition = null,
            variants = listOf(PartyVariant("70|Show.S01E01.mkv", "STALE EP"))
        )
        assertTrue(!coordinator.matchesRoomFile(localMovieNoIdWithStaleEp, "70|Show.S01E01.mkv", "s:70", emptyList()))

        // 3. Positive control: matching TV series episode still resolves normally
        val seriesRoom = PartyFileRef(
            key = "971|Show.S01E02.mkv",
            title = "Show S01E02",
            canonicalId = "s:70",
            edition = null
        )
        val seriesTarget = roomPlayTarget(items, seriesRoom)
        assertEquals("Show.S01E02.mkv", seriesTarget?.file?.path)
    }

    @Test
    fun playerPartySyncStepBlocksStaleEpisodeSwitchForMovieRoom() {
        val ep1 = MFile(0, "Show.S01E01.mkv", "Show.S01E01.mkv", false, 1_000_000_000L, "https://ad/70a")
        val ep2 = MFile(1, "Show.S01E02.mkv", "Show.S01E02.mkv", false, 1_000_000_000L, "https://ad/70b")
        val seriesMagnet = Magnet(
            id = 70L,
            name = "Show S01",
            status = "Ready",
            statusCode = 4,
            size = 2_000_000_000L,
            downloaded = 2_000_000_000L,
            files = listOf(ep1, ep2),
            canRemove = true,
            aiTitle = AiTitle("Show", null, "test", 1L, "accepted", kind = "series", canonicalId = "s:70")
        )
        val localMovie = movieMagnet(603L, "Secret", "Secret.2022.Extended.mkv", tid = "tmdb:movie:9001", cid = "m:secret", edition = "extended")
        val items = prepareItems(listOf(seriesMagnet, localMovie))
        val coordinator = ru.suslikovanora.media.player.RoomVariantCoordinator(
            object : RoomVariantLibrary by realLibrary(items) {
                override fun isMovieOrCollectionMagnet(magnetId: Long): Boolean {
                    val it = items.firstOrNull { it.m.id == magnetId } ?: return false
                    return isCollection(it.playable, it.m) || it.playable is Playable.Movie
                }
            }
        )
        val keys = listOf("70|Show.S01E01.mkv", "70|Show.S01E02.mkv")
        val switched = ArrayList<Pair<Int, String>>()
        val syncPlayer = object : ru.suslikovanora.media.core.party.SyncPlayer {
            override val timeMs: Long = 0L
            override val busy: Boolean = false
            override val engineMs: Long = 0L
            override val seekStamp: Long = 0L
            override val paused: Boolean = false
            override val running: Boolean = true
            override val userRate: Float = 1f
            override fun applyPaused(paused: Boolean) {}
            override fun seekTo(ms: Long) {}
            override fun setRate(rate: Float) {}
            override val minRoomMs: Long = 0L
        }
        val sync = ru.suslikovanora.media.player.PlayerPartySync(null, object : ru.suslikovanora.media.player.PlayerPartySync.Callback {
            override fun watchKey(): String = keys[0]
            override fun canonicalId(): String = "s:70"
            override fun baseMatchesRoomFile(): Boolean = coordinator.baseMatchesRoomFile(keys[0], "s:70", emptyList())
            override fun resolveRoomEntryIndex(keys: List<String>, roomFile: PartyFileRef): Int =
                coordinator.resolveEntryIndex(keys, roomFile, "s:70")
            override fun keys(): List<String> = keys
            override fun title(): String = "Show"
            override fun ready(): Boolean = true
            override fun queueState() = ru.suslikovanora.media.core.party.QueueState.Ready
            override fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean {
                switched += i to roomKey
                return true
            }
            override fun episodeUnavailable() {}
            override fun notice(text: String) {}
            override fun onTick(roomFilmReady: Boolean) {}
            override fun close() {}
        })
        sync.attachForTest(syncPlayer)

        fun guestRoom(file: PartyFileRef, seq: Long) {
            Party.resetForTest(
                PartyRoom(
                    id = "ROOM_G",
                    hostId = "host-user",
                    hostKey = "other-host",
                    hostName = "Host",
                    file = file,
                    state = PartyState(playing = true, pos = 10.0, rate = 1.0, anchorServerMs = 100_000L, seq = seq)
                ),
                roomId = "ROOM_G",
                myUserId = "guest-user",
                connected = true
            )
        }

        // 1. Remote movie with stale episode 2 variant MUST NOT trigger playIndex()
        guestRoom(
            PartyFileRef(
                key = "999|Remote.Movie.mkv",
                title = "Movie",
                canonicalId = "cid:m:unrelated",
                edition = "extended",
                variants = listOf(PartyVariant(keys[1], "STALE EP2"))
            ),
            seq = 1L
        )
        sync.stepForTest()
        assertTrue(switched.isEmpty(), "Expected no switch for remote movie room, got: $switched")

        // 2. Local movie without canonicalId and stale episode 2 variant MUST NOT trigger playIndex()
        guestRoom(
            PartyFileRef(
                key = "603|Secret.2022.Extended.mkv",
                title = "Secret",
                canonicalId = null,
                edition = null,
                variants = listOf(PartyVariant(keys[1], "STALE EP2"))
            ),
            seq = 2L
        )
        sync.stepForTest()
        assertTrue(switched.isEmpty(), "Expected no switch for local movie room, got: $switched")

        // 3. Fallback without resolveRoomEntryIndex override also rejects movie-vs-series conflict
        val bareSync = ru.suslikovanora.media.player.PlayerPartySync(null, object : ru.suslikovanora.media.player.PlayerPartySync.Callback {
            override fun watchKey(): String = keys[0]
            override fun canonicalId(): String = "s:70"
            override fun baseMatchesRoomFile(): Boolean = false
            override fun keys(): List<String> = keys
            override fun title(): String = "Show"
            override fun ready(): Boolean = true
            override fun queueState() = ru.suslikovanora.media.core.party.QueueState.Ready
            override fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean {
                switched += i to roomKey
                return true
            }
            override fun episodeUnavailable() {}
            override fun notice(text: String) {}
            override fun onTick(roomFilmReady: Boolean) {}
            override fun close() {}
        })
        bareSync.attachForTest(syncPlayer)
        guestRoom(
            PartyFileRef(
                key = "999|Remote.Movie.mkv",
                title = "Movie",
                canonicalId = "cid:m:unrelated",
                edition = "extended",
                variants = listOf(PartyVariant(keys[1], "STALE EP2"))
            ),
            seq = 3L
        )
        bareSync.stepForTest()
        assertTrue(switched.isEmpty(), "Expected no switch in bare PlayerPartySync, got: $switched")

        // 4. Positive control: matching TV series episode 2 switches to index 1
        guestRoom(
            PartyFileRef(key = "971|Show.S01E02.mkv", title = "Show S01E02", canonicalId = "s:70", edition = null),
            seq = 4L
        )
        sync.stepForTest()
        assertEquals(listOf(1 to "971|Show.S01E02.mkv"), switched)
    }

    @Test
    fun collectionWithMissingFirstFileNeverFallsBackToSeriesResolver() {
        val part2 = MFile(1, "02. Sequel (2024).mkv", "Col/02. Sequel (2024).mkv", false, 4_000_000_000L, "https://ad/800b", tid = "tmdb:movie:8809")
        val colWithoutPart1 = Magnet(
            id = 800L,
            name = "Secret Collection",
            status = "Ready",
            statusCode = 4,
            size = 4_000_000_000L,
            downloaded = 4_000_000_000L,
            files = listOf(part2),
            canRemove = true,
            aiTitle = AiTitle("Secret Collection", null, "test", 1L, "accepted", kind = "collection")
        )
        val items = prepareItems(listOf(colWithoutPart1))
        val library = object : RoomVariantLibrary by realLibrary(items) {
            override fun isMovieOrCollectionMagnet(magnetId: Long): Boolean {
                val it = items.firstOrNull { it.m.id == magnetId } ?: return false
                return isCollection(it.playable, it.m) || it.playable is Playable.Movie
            }
        }
        val coordinator = ru.suslikovanora.media.player.RoomVariantCoordinator(library)
        val keys = listOf("800|Col/01. Secret (2022).mkv", "800|Col/02. Sequel (2024).mkv")
        val staleRoomNoId = PartyFileRef(
            key = "999|Remote.Unknown.mkv",
            title = "Unknown",
            canonicalId = null,
            edition = null,
            variants = listOf(PartyVariant(keys[1], "STALE PART 2"))
        )

        // 1. Both explicit collection launch flag and missing-first-file snapshot reject stale part 2
        assertEquals(-1, coordinator.resolveEntryIndex(keys, staleRoomNoId, null, isCollectionQueue = true, isSeriesQueue = false))
        assertEquals(-1, coordinator.resolveEntryIndex(keys, staleRoomNoId, null))
        assertTrue(!coordinator.matchesRoomFile(staleRoomNoId, keys[1], null, emptyList()))

        // 2. Unconfirmed queue (empty snapshot, no flags, no series canonicalId) never runs series fallback
        val emptyLibrary = object : RoomVariantLibrary by realLibrary(emptyList()) {}
        val emptyCoordinator = ru.suslikovanora.media.player.RoomVariantCoordinator(emptyLibrary)
        assertEquals(-1, emptyCoordinator.resolveEntryIndex(keys, staleRoomNoId, null))

        // 3. Through PlayerPartySync.step(): stale part 2 MUST NOT trigger playIndex()
        val switched = ArrayList<Pair<Int, String>>()
        val syncPlayer = object : ru.suslikovanora.media.core.party.SyncPlayer {
            override val timeMs: Long = 0L
            override val busy: Boolean = false
            override val engineMs: Long = 0L
            override val seekStamp: Long = 0L
            override val paused: Boolean = false
            override val running: Boolean = true
            override val userRate: Float = 1f
            override fun applyPaused(paused: Boolean) {}
            override fun seekTo(ms: Long) {}
            override fun setRate(rate: Float) {}
            override val minRoomMs: Long = 0L
        }
        val sync = ru.suslikovanora.media.player.PlayerPartySync(null, object : ru.suslikovanora.media.player.PlayerPartySync.Callback {
            override fun watchKey(): String = keys[0]
            override fun canonicalId(): String? = null
            override fun baseMatchesRoomFile(): Boolean = coordinator.baseMatchesRoomFile(keys[0], null, emptyList())
            override fun resolveRoomEntryIndex(keys: List<String>, roomFile: PartyFileRef): Int =
                coordinator.resolveEntryIndex(keys, roomFile, null, isCollectionQueue = true, isSeriesQueue = false)
            override fun keys(): List<String> = keys
            override fun title(): String = "Secret"
            override fun ready(): Boolean = true
            override fun queueState() = ru.suslikovanora.media.core.party.QueueState.Ready
            override fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean {
                switched += i to roomKey
                return true
            }
            override fun episodeUnavailable() {}
            override fun notice(text: String) {}
            override fun onTick(roomFilmReady: Boolean) {}
            override fun close() {}
        })
        sync.attachForTest(syncPlayer)
        Party.resetForTest(
            PartyRoom(
                id = "ROOM_C",
                hostId = "host-user",
                hostKey = "other-host",
                hostName = "Host",
                file = staleRoomNoId,
                state = PartyState(playing = true, pos = 10.0, rate = 1.0, anchorServerMs = 100_000L, seq = 1L)
            ),
            roomId = "ROOM_C",
            myUserId = "guest-user",
            connected = true
        )
        sync.stepForTest()
        assertTrue(switched.isEmpty(), "Expected no switch to stale part 2, got: $switched")

        // 4. Positive control: matching part 2 by confirmed TMDB ID and edition resolves to index 1
        val matchingPart2 = PartyFileRef(
            key = "995|Remote.Sequel.mkv",
            title = "Sequel",
            canonicalId = "tmdb:movie:8809",
            edition = "default"
        )
        assertEquals(1, coordinator.resolveEntryIndex(keys, matchingPart2, null, isCollectionQueue = true, isSeriesQueue = false))
    }
}
