package ru.suslikovanora.media.player

import kotlinx.coroutines.CompletableDeferred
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
import ru.suslikovanora.media.core.party.PartyVariant
import ru.suslikovanora.media.core.party.QueueState
import ru.suslikovanora.media.core.party.RoomUpdate
import ru.suslikovanora.media.core.party.SyncPlayer
import ru.suslikovanora.media.core.prepareItems
import ru.suslikovanora.media.core.watchKey
import ru.suslikovanora.media.party.Party
import java.util.Collections
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Tests the REAL production [RoomVariantCoordinator] + [PlayerPartySync] + [Party.outbox] pipeline
 * backed by a real [FilmSourceIndex] and [prepareItems] snapshot (no stubbed match/tick results).
 */
class PlayerPartyVariantTest {
    @BeforeTest
    fun setUp() {
        Party.testMonoMs = { System.nanoTime() / 1_000_000L }
    }

    @AfterTest
    fun tearDown() {
        Party.testActionRecorder = null
        Party.testPost = null
        Party.testMonoMs = null
        Party.resetForTest(PartyRoom(), null, null, connected = false)
    }

    private fun roomFileUpdate(id: String, file: PartyFileRef) = RoomUpdate(
        id = id, hostId = null, hostKey = null, hostName = "", hostOnly = true,
        file = file, state = null, members = null, serverTime = 0L
    )

    private fun stubPlayer(lenMs: Long = 0L): SyncPlayer = object : SyncPlayer {
        override val timeMs: Long = lenMs / 2
        override val busy: Boolean = false
        override val engineMs: Long = lenMs / 2
        override val seekStamp: Long = 0L
        override val paused: Boolean = false
        override val running: Boolean = true
        override val userRate: Float = 1f
        override fun applyPaused(paused: Boolean) {}
        override fun seekTo(ms: Long) {}
        override fun setRate(rate: Float) {}
        override val minRoomMs: Long = 0L
    }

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
            override fun canMatchFilmProgress(keyA: String, keyB: String): Boolean? {
                val a = filmSource(keyA) ?: return null
                val b = filmSource(keyB) ?: return null
                val aCol = isCollection(a.item.playable, a.item.m)
                val bCol = isCollection(b.item.playable, b.item.m)
                val aMovie = a.item.playable is Playable.Movie
                val bMovie = b.item.playable is Playable.Movie
                if (!aCol && !bCol && !(aMovie && bMovie)) return null
                return index.matches(a.item, a.file, b.item, b.file, VersionGrouping.SameEdition)
            }
            override fun localVariantsFor(watchKey: String): List<PartyVariant> {
                val src = filmSource(watchKey) ?: return emptyList()
                return index.find(src.item, src.file, VersionGrouping.SameEdition).map { s ->
                    val suffix = if (isCollection(s.item.playable, s.item.m)) "из сборника «${s.item.baseTitle}»" else null
                    buildPartyVariant(s.item, s.file, null, suffix)
                }.sortedByDescending { it.score }
            }
        }
    }

    private fun movieMagnet(
        id: Long,
        name: String,
        path: String,
        size: Long,
        tid: String? = null,
        cid: String? = null,
        edition: String = "default",
        year: Int = 2021
    ) = Magnet(
        id = id, name = name, status = "Ready", statusCode = 4, size = size, downloaded = size,
        files = listOf(MFile(0, path, path, false, size, "https://ad/$id")),
        canRemove = true, tid = tid,
        meta = MediaMeta(name.substringBefore(' '), name.substringBefore(' '), year, "movie", edition, "tmdb", emptyList()),
        aiTitle = cid?.let { AiTitle(name.substringBefore(' '), null, "m", 1, "accepted", kind = "movie", year = year, canonicalId = it) }
    )

    @Test
    fun scenario1_remoteRoomFileMissingLocallyWithStaleVariantBlocksReportAndManualSwitch() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<JSONObject>())
        val sentinelArrived = CompletableDeferred<Unit>()
        Party.testPost = { _, body ->
            sent += body
            if (body.optString("type") == "variant_change" && body.optString("variant_key") == "SENTINEL") {
                sentinelArrived.complete(Unit)
            }
            JSONObject()
        }

        // Local library contains ONLY B1 and B2 (and a collection whose shared cid must NOT match remote A)
        val b1 = movieMagnet(402L, "Gamma 2022 1080p", "Gamma.2022.1080p.mkv", 8_000_000_000L, tid = "tmdb:movie:402", cid = "m:gamma", year = 2022)
        val b2 = movieMagnet(403L, "Gamma 2022 720p", "Gamma.2022.720p.mkv", 4_000_000_000L, tid = "tmdb:movie:402", cid = "m:gamma", year = 2022)
        val col = Magnet(
            id = 410L, name = "Mixed Pack", status = "Ready", statusCode = 4, size = 12_000_000_000L, downloaded = 12_000_000_000L,
            files = listOf(
                MFile(0, "01. Gamma (2022).mkv", "Pack/01. Gamma (2022).mkv", false, 6_000_000_000L, "https://ad/410a"),
                MFile(1, "02. Other (2020).mkv", "Pack/02. Other (2020).mkv", false, 6_000_000_000L, "https://ad/410b")
            ),
            canRemove = true,
            aiTitle = AiTitle("Mixed Pack", null, "m", 1, "accepted", kind = "collection", canonicalId = "m:mixed_pack")
        )
        val items = prepareItems(listOf(b1, b2, col))
        val coordinator = RoomVariantCoordinator(realLibrary(items))

        val keyB1 = "402|Gamma.2022.1080p.mkv"
        val keyB2 = "403|Gamma.2022.720p.mkv"
        val keyColPart = "410|Pack/01. Gamma (2022).mkv"
        val keyRemoteA = "999|Remote/Alpha.2021.2160p.mkv"

        // Room main file A is ABSENT locally; room.file.variants still carries stale B1
        Party.resetForTest(
            PartyRoom(
                file = PartyFileRef(
                    key = keyRemoteA,
                    title = "Alpha",
                    canonicalId = "m:mixed_pack", // shared collection ID must NOT match a collection part!
                    variants = listOf(PartyVariant(keyB1, "STALE B1", "1080p", score = 200))
                ),
                hostId = "host",
                hostKey = "host-client"
            ),
            roomId = "ROOM1",
            myUserId = "guest-1",
            connected = false
        )

        var currentKey = keyB1
        var activeKey: String? = keyB1
        var uiVariants = emptyList<PartyVariant>()
        var hostVariantKey: String? = null
        val durationMs = 5_400_000L

        val sync = PlayerPartySync(null, object : PlayerPartySync.Callback {
            override fun watchKey(): String? = currentKey
            override fun activeVariantKey(): String? = activeKey
            override fun canonicalId(): String? = "m:mixed_pack"
            override fun baseMatchesRoomFile(): Boolean =
                coordinator.baseMatchesRoomFile(currentKey, "m:mixed_pack", coordinator.mergedVariantsFor(currentKey, "m:mixed_pack", emptyList()))
            override fun keys(): List<String> = listOf(currentKey)
            override fun title(): String = "Gamma"
            override fun ready(): Boolean = true
            override fun queueState() = QueueState.Ready
            override fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean = false
            override fun episodeUnavailable() {}
            override fun notice(text: String) {}
            override fun onTick(roomFilmReady: Boolean) {
                val r = coordinator.onTick(
                    roomFilmReady = roomFilmReady,
                    watchKey = currentKey,
                    canonicalId = "m:mixed_pack",
                    activeVariantKey = activeKey,
                    durationMs = durationMs,
                    currentUiVariants = uiVariants,
                    currentBitrateMbps = 0.0
                )
                if (r.variantsChanged) uiVariants = r.variants
                hostVariantKey = r.hostVariantKey
            }
            override fun close() {}
            override fun variantsFor(key: String): List<PartyVariant> = emptyList()
        })
        sync.attachForTest(stubPlayer(durationMs))

        // Real tick for B1 while room has absent A (+ stale B1 in variants)
        sync.stepForTest()
        val wasMatchingB1 = coordinator.baseMatchesRoomFile(keyB1, "m:gamma", emptyList())
        assertFalse(wasMatchingB1)
        assertFalse(coordinator.publishSwitchVariant(wasMatchingB1, "ROOM1", keyRemoteA, keyB1, "m:gamma", keyB2))

        // Real tick & switch for collection part sharing collection canonicalId with remote A
        currentKey = keyColPart
        activeKey = keyColPart
        sync.stepForTest()
        assertFalse(coordinator.baseMatchesRoomFile(keyColPart, "m:mixed_pack", emptyList()))
        assertFalse(coordinator.publishSwitchVariant(true, "ROOM1", keyRemoteA, keyColPart, "m:mixed_pack", keyB2))

        // Flush outbox with a sentinel directly on Party to confirm zero variant_change left for B1/B2/colPart
        Party.sendVariantChange("SENTINEL", null, "ROOM1", keyRemoteA)
        withTimeout(5_000) { sentinelArrived.await() }
        val vcs = sent.filter { it.optString("type") == "variant_change" && it.optString("variant_key") != "SENTINEL" }
        assertTrue(vcs.isEmpty(), "Expected no variant_change for B/B2/colPart, got: $vcs")
    }

    @Test
    fun scenario2_confirmedMatchSendsGuestVariantAndDurationWithoutChangeFileAndDedups() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<JSONObject>())
        var onSent: ((JSONObject) -> Unit)? = null
        Party.testPost = { _, body ->
            sent += body
            onSent?.invoke(body)
            JSONObject()
        }

        val soloA = movieMagnet(401L, "Alpha 2021 2160p", "Alpha.2021.2160p.mkv", 20_000_000_000L, tid = "tmdb:movie:401", cid = "m:alpha")
        val colA = Magnet(
            id = 404L, name = "SciFi Col", status = "Ready", statusCode = 4, size = 12_000_000_000L, downloaded = 12_000_000_000L,
            files = listOf(
                MFile(0, "01. Alpha (2021) 720p.mkv", "Col/01. Alpha (2021) 720p.mkv", false, 4_000_000_000L, "https://ad/404a", tid = "tmdb:movie:401"),
                MFile(1, "02. Beta (2020) 720p.mkv", "Col/02. Beta (2020) 720p.mkv", false, 4_000_000_000L, "https://ad/404b", tid = "tmdb:movie:499")
            ),
            canRemove = true,
            aiTitle = AiTitle("SciFi Col", null, "m", 1, "accepted", kind = "collection")
        )
        val items = prepareItems(listOf(soloA, colA))
        val coordinator = RoomVariantCoordinator(realLibrary(items))

        val keySoloA = "401|Alpha.2021.2160p.mkv"
        val keyColA = "404|Col/01. Alpha (2021) 720p.mkv"
        Party.resetForTest(
            PartyRoom(file = PartyFileRef(keySoloA, "Alpha", canonicalId = "m:alpha", edition = "default", variants = emptyList()), hostId = "host", hostKey = "host-client"),
            roomId = "ROOM2",
            myUserId = "guest-1",
            connected = false
        )

        var activeKey: String? = keyColA
        var durationMs = 5_400_000L
        var uiVariants = emptyList<PartyVariant>()
        val sync = PlayerPartySync(null, object : PlayerPartySync.Callback {
            override fun watchKey(): String? = keySoloA
            override fun activeVariantKey(): String? = activeKey
            override fun canonicalId(): String? = "m:alpha"
            override fun baseMatchesRoomFile(): Boolean = coordinator.baseMatchesRoomFile(keySoloA, "m:alpha", emptyList())
            override fun keys(): List<String> = listOf(keySoloA)
            override fun title(): String = "Alpha"
            override fun ready(): Boolean = true
            override fun queueState() = QueueState.Ready
            override fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean = false
            override fun episodeUnavailable() {}
            override fun notice(text: String) {}
            override fun onTick(roomFilmReady: Boolean) {
                val r = coordinator.onTick(
                    roomFilmReady = roomFilmReady,
                    watchKey = keySoloA,
                    canonicalId = "m:alpha",
                    activeVariantKey = activeKey,
                    durationMs = durationMs,
                    currentUiVariants = uiVariants,
                    currentBitrateMbps = 0.0
                )
                if (r.variantsChanged) uiVariants = r.variants
            }
            override fun close() {}
            override fun variantsFor(key: String): List<PartyVariant> = emptyList()
        })
        sync.attachForTest(stubPlayer(durationMs))

        val firstArrived = CompletableDeferred<JSONObject>()
        onSent = { b -> if (b.optString("type") == "variant_change" && b.optString("variant_key") == keyColA) firstArrived.complete(b) }
        sync.stepForTest()
        val body = withTimeout(5_000) { firstArrived.await() }
        assertEquals(keyColA, body.optString("variant_key"))
        assertEquals(5_400_000L, body.optLong("duration_ms"))
        assertNotNull(body.optJSONObject("variant"))
        assertEquals(keyColA, body.optJSONObject("variant")!!.optString("key"))
        assertFalse(sent.any { it.optString("type") == "change_file" })

        // Repeated tick with identical state does NOT duplicate; changing duration proves dedup held
        sync.stepForTest()
        durationMs = 5_401_000L
        val nextArrived = CompletableDeferred<JSONObject>()
        onSent = { b -> if (b.optString("type") == "variant_change" && b.optLong("duration_ms") == 5_401_000L) nextArrived.complete(b) }
        sync.stepForTest()
        withTimeout(5_000) { nextArrived.await() }
        assertEquals(2, sent.count { it.optString("type") == "variant_change" })
    }

    @Test
    fun scenario3_roomOnlyVariantClearedImmediatelyOnLeaveOrRoomFilmChange() {
        val solo = movieMagnet(701L, "Solo 2021 2160p", "Solo.2021.2160p.mkv", 20_000_000_000L, tid = "tmdb:movie:701", cid = "m:solo")
        val items = prepareItems(listOf(solo))
        val coordinator = RoomVariantCoordinator(realLibrary(items))

        val keySolo = "701|Solo.2021.2160p.mkv"
        val keyRemote = "999|Remote/Solo.1080p.mkv"
        val roomDup = PartyVariant(keySolo, "4K · ROOM", "4K", score = 400)
        val roomRemote = PartyVariant(keyRemote, "1080p · REMOTE", "1080p", score = 300)
        val queue = listOf(keySolo, "701|Next.mkv")
        var activeKey: String? = keySolo
        var uiVariants = emptyList<PartyVariant>()
        var hostVariantKey: String? = null

        val sync = PlayerPartySync(null, object : PlayerPartySync.Callback {
            override fun watchKey(): String? = queue[0]
            override fun activeVariantKey(): String? = activeKey
            override fun canonicalId(): String? = "m:solo"
            override fun baseMatchesRoomFile(): Boolean = coordinator.baseMatchesRoomFile(queue[0], "m:solo", emptyList())
            override fun keys(): List<String> = queue
            override fun title(): String = "Solo"
            override fun ready(): Boolean = true
            override fun queueState() = QueueState.Ready
            override fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean = false
            override fun episodeUnavailable() {}
            override fun notice(text: String) {}
            override fun onTick(roomFilmReady: Boolean) {
                val r = coordinator.onTick(
                    roomFilmReady = roomFilmReady,
                    watchKey = queue[0],
                    canonicalId = "m:solo",
                    activeVariantKey = activeKey,
                    durationMs = 0L,
                    currentUiVariants = uiVariants,
                    currentBitrateMbps = 0.0
                )
                if (r.variantsChanged) uiVariants = r.variants
                hostVariantKey = r.hostVariantKey
            }
            override fun close() {}
            override fun variantsFor(key: String): List<PartyVariant> = emptyList()
        })
        sync.attachForTest(stubPlayer())

        // 1. Watching room film -> room-only variant added, local metadata wins on duplicate key
        Party.resetForTest(
            PartyRoom(file = PartyFileRef(keySolo, "Solo", canonicalId = "m:solo", variants = listOf(roomDup, roomRemote)), hostId = "host", hostKey = "host-client"),
            roomId = "R2", myUserId = "guest-1", connected = false
        )
        sync.stepForTest()
        assertEquals(setOf(keySolo, keyRemote), uiVariants.map { it.key }.toSet())
        assertTrue(uiVariants.first { it.key == keySolo }.label != "4K · ROOM")
        assertEquals(keySolo, hostVariantKey)

        // 2. Leave room while personal playback continues -> room-only variant disappears immediately; active key & queue preserved
        Party.leave()
        sync.stepForTest()
        assertEquals(listOf(keySolo), uiVariants.map { it.key })
        assertNull(hostVariantKey)
        assertEquals(keySolo, activeKey)
        assertEquals(listOf(keySolo, "701|Next.mkv"), queue)

        // 3. Re-enter room then switch room film to unrelated remote movie (no library refresh) -> cleared immediately
        Party.resetForTest(
            PartyRoom(file = PartyFileRef(keySolo, "Solo", canonicalId = "m:solo", variants = listOf(roomDup, roomRemote)), hostId = "host", hostKey = "host-client"),
            roomId = "R3", myUserId = "guest-1", connected = false
        )
        sync.stepForTest()
        assertEquals(setOf(keySolo, keyRemote), uiVariants.map { it.key }.toSet())
        Party.applyForTest(roomFileUpdate("R3", PartyFileRef("888|Other.mkv", "Other")))
        sync.stepForTest()
        assertEquals(listOf(keySolo), uiVariants.map { it.key })
        assertNull(hostVariantKey)
        assertEquals(keySolo, activeKey)
        assertEquals(listOf(keySolo, "701|Next.mkv"), queue)
    }

    @Test
    fun scenario4_outboxRechecksRoomFileBeforeHttpSendAndPreservesHostOrder() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<JSONObject>())
        val firstEntered = CompletableDeferred<Unit>()
        val releaseFirst = CompletableDeferred<Unit>()
        val validBArrived = CompletableDeferred<Unit>()
        val hostDone = CompletableDeferred<Unit>()
        var blockFirst = true

        Party.testPost = { _, body ->
            if (blockFirst) {
                blockFirst = false
                firstEntered.complete(Unit)
                releaseFirst.await()
            }
            sent += body
            if (body.optString("type") == "variant_change" && body.optString("variant_key") == "502|B.720p.mkv") {
                validBArrived.complete(Unit)
            }
            if (body.optString("type") == "variant_change" && body.optString("variant_key") == "602|Ep2.720p.mkv") {
                hostDone.complete(Unit)
            }
            JSONObject()
        }

        val keyA = "501|A.1080p.mkv"
        val keyA2 = "501|A.720p.mkv"
        val keyB = "502|B.1080p.mkv"
        val keyB2 = "502|B.720p.mkv"
        Party.resetForTest(
            PartyRoom(file = PartyFileRef(keyA, "A"), hostId = "host", hostKey = "host-client"),
            roomId = "R1", myUserId = "guest-1", connected = true
        )

        Party.reportBuffering(true)
        withTimeout(5_000) { firstEntered.await() }
        Party.sendVariantChange(keyA2, PartyVariant(keyA2, "720p A", "720p"), expectedRoomId = "R1", expectedRoomFileKey = keyA)
        Party.applyForTest(roomFileUpdate("R1", PartyFileRef(keyB, "B")))
        Party.sendVariantChange(keyB2, PartyVariant(keyB2, "720p B", "720p"), expectedRoomId = "R1", expectedRoomFileKey = keyB)
        releaseFirst.complete(Unit)
        withTimeout(5_000) { validBArrived.await() }

        assertFalse(sent.any { it.optString("type") == "variant_change" && it.optString("variant_key") == keyA2 })
        assertTrue(sent.any { it.optString("type") == "variant_change" && it.optString("variant_key") == keyB2 })

        sent.clear()
        Party.resetForTest(
            PartyRoom(file = PartyFileRef("601|Ep1.1080p.mkv", "Ep1"), hostId = "me", hostKey = "host-client"),
            roomId = "R1", myUserId = "me", connected = false
        )
        val ep2Key = "602|Ep2.1080p.mkv"
        val ep2Var = PartyVariant("602|Ep2.720p.mkv", "720p Ep2", "720p")
        Party.putFilm(PartyFileRef(ep2Key, "Ep2", variants = listOf(ep2Var)))
        Party.sendVariantChange(ep2Var.key, ep2Var, expectedRoomId = "R1", expectedRoomFileKey = ep2Key)
        withTimeout(5_000) { hostDone.await() }
        assertEquals(listOf("change_file", "variant_change"), sent.map { it.optString("type") })
        assertEquals(ep2Key, sent[0].optJSONObject("file")?.optString("key"))
        assertEquals(ep2Var.key, sent[1].optString("variant_key"))
    }
}
