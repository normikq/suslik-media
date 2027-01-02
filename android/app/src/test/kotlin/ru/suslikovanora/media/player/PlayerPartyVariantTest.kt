package ru.suslikovanora.media.player

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import ru.suslikovanora.media.core.party.PartyFileRef
import ru.suslikovanora.media.core.party.PartyRoom
import ru.suslikovanora.media.core.party.PartyVariant
import ru.suslikovanora.media.core.party.RoomUpdate
import ru.suslikovanora.media.core.party.SyncPlayer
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
        id = id,
        hostId = null,
        hostKey = null,
        hostName = "",
        hostOnly = true,
        file = file,
        state = null,
        members = null,
        serverTime = 0L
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

    @Test
    fun periodicReportVariantThroughRealTickRejectsStaleAndSendsValidGuestVariant() = runBlocking {
        val sent = Collections.synchronizedList(ArrayList<Pair<String, JSONObject>>())
        var onSent: ((JSONObject) -> Unit)? = null
        Party.testPost = { path, body ->
            sent += path to body
            onSent?.invoke(body)
            JSONObject()
        }

        val keyA = "401|A.2160p.mkv"
        val colPartA = PartyVariant(
            key = "404|Col/01. A (2021) 720p.mkv",
            label = "720p · из сборника «Col»",
            quality = "720p",
            score = 120
        )
        val localA = PartyVariant(key = keyA, label = "4K · LOCAL", quality = "4K", score = 400)
        val keyB = "402|B.1080p.mkv"
        val keyB2 = "403|B.720p.mkv"
        val localB = PartyVariant(key = keyB, label = "1080p B", quality = "1080p", score = 300)
        val localB2 = PartyVariant(key = keyB2, label = "720p B", quality = "720p", score = 150)

        // Room has A, with STALE B left in room.file.variants
        val roomFileAWithStaleB = PartyFileRef(
            key = keyA,
            title = "A",
            variants = listOf(PartyVariant(key = keyB, label = "STALE B", quality = "1080p", score = 200))
        )
        Party.resetForTest(
            PartyRoom(file = roomFileAWithStaleB, hostId = "host", hostKey = "host-client"),
            roomId = "ROOM1",
            myUserId = "guest-1",
            connected = false
        )

        var currentWatchKey = keyB
        var activeVariantKey: String? = keyB
        var localVariants = listOf(localB, localB2)
        var uiVariants = emptyList<PartyVariant>()
        var hostVariantKey: String? = null
        var knownDurationMs = 5_400_000L
        var baseMatchesRoom = false // authoritative check: B != A even though stale B is in room.file.variants

        val sync = PlayerPartySync(null, object : PlayerPartySync.Callback {
            override fun watchKey(): String? = currentWatchKey
            override fun activeVariantKey(): String? = activeVariantKey
            override fun keys(): List<String> = listOf(currentWatchKey)
            override fun title(): String = "Film"
            override fun ready(): Boolean = true
            override fun queueState() = ru.suslikovanora.media.core.party.QueueState.Ready
            override fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean = false
            override fun episodeUnavailable() {}
            override fun notice(text: String) {}
            override fun baseMatchesRoomFile(): Boolean = baseMatchesRoom
            override fun onTick(roomFilmReady: Boolean) {
                val rf = Party.file
                val matchesBase = Party.inRoom && rf != null && baseMatchesRoom
                val merged = mergeRoomVariants(
                    localVariants = localVariants,
                    roomVariants = rf?.variants.orEmpty(),
                    matchesCurrentRoom = matchesBase,
                    isKnownLocalMagnet = { it in setOf(401L, 402L, 403L, 404L) },
                    isAllowedLocalKey = { it == colPartA.key }
                )
                val r = applyRoomVariantTick(
                    inRoom = Party.inRoom,
                    roomFilmReady = roomFilmReady,
                    matchesBase = matchesBase,
                    roomFileKey = rf?.key,
                    roomId = Party.roomId,
                    hostVariantKey = rf?.key,
                    watchKey = currentWatchKey,
                    activeVariantKey = activeVariantKey,
                    durationMs = knownDurationMs,
                    mergedVariants = merged,
                    currentUiVariants = uiVariants,
                    currentBitrateMbps = 0.0
                )
                if (r.variantsChanged) uiVariants = r.variants
                hostVariantKey = r.hostVariantKey
                r.report?.let { rep ->
                    Party.reportVariant(rep.variantKey, rep.durationMs, rep.variant, rep.expectedRoomId, rep.expectedRoomFileKey)
                }
            }
            override fun close() {}
            override fun variantsFor(key: String): List<PartyVariant> = localVariants
        })
        sync.attachForTest(stubPlayer(knownDurationMs))

        // 1. Negative: player watches B while room has A (+ stale B in variants)
        sync.stepForTest()
        // Flush outbox with a sentinel ping action so we don't rely on arbitrary sleep
        val flushDone = CompletableDeferred<Unit>()
        onSent = { if (it.optString("type") == "variant_change" && it.optString("variant_key") == "FLUSH") flushDone.complete(Unit) }
        // Confirm via a second real tick + switching to A (if B had been queued it would arrive before A!)
        currentWatchKey = keyA
        activeVariantKey = colPartA.key
        localVariants = listOf(localA, colPartA)
        baseMatchesRoom = true

        val validArrived = CompletableDeferred<JSONObject>()
        onSent = { b -> if (b.optString("type") == "variant_change" && b.optString("variant_key") == colPartA.key) validArrived.complete(b) }
        sync.stepForTest()
        val body = withTimeout(5_000) { validArrived.await() }

        // Neither B nor B2 was sent; valid guest source A arrived with variant + duration_ms, no change_file
        val variantChanges = sent.map { it.second }.filter { it.optString("type") == "variant_change" }
        assertEquals(1, variantChanges.size)
        assertEquals(colPartA.key, body.optString("variant_key"))
        assertEquals(5_400_000L, body.optLong("duration_ms"))
        assertNotNull(body.optJSONObject("variant"))
        assertEquals(colPartA.key, body.optJSONObject("variant")!!.optString("key"))
        assertFalse(sent.any { it.second.optString("type") == "change_file" })

        // Dedup: repeated tick does NOT send a second identical report
        val secondArrived = CompletableDeferred<Unit>()
        onSent = { b -> if (b.optString("type") == "variant_change") secondArrived.complete(Unit) }
        sync.stepForTest()
        // Send a subsequent distinct duration to prove outbox drained cleanly with no duplicate before it
        knownDurationMs = 5_401_000L
        val nextArrived = CompletableDeferred<JSONObject>()
        onSent = { b -> if (b.optString("type") == "variant_change" && b.optLong("duration_ms") == 5_401_000L) nextArrived.complete(b) }
        sync.stepForTest()
        withTimeout(5_000) { nextArrived.await() }
        assertEquals(2, sent.count { it.second.optString("type") == "variant_change" })
    }

    @Test
    fun outboxRechecksRoomFileBeforeHttpSendAndPreservesHostOrder() = runBlocking {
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
            roomId = "R1",
            myUserId = "guest-1",
            connected = true
        )

        // Action #1 blocks inside testPost
        Party.reportBuffering(true)
        withTimeout(5_000) { firstEntered.await() }

        // Queue stale variant_change for A while action #1 is blocked
        Party.sendVariantChange(keyA2, PartyVariant(keyA2, "720p A", "720p"), expectedRoomId = "R1", expectedRoomFileKey = keyA)

        // Room changes to B while variant_change(A) is still waiting in outbox
        Party.applyForTest(roomFileUpdate("R1", PartyFileRef(keyB, "B")))

        // Queue fresh variant_change for B
        Party.sendVariantChange(keyB2, PartyVariant(keyB2, "720p B", "720p"), expectedRoomId = "R1", expectedRoomFileKey = keyB)

        // Release action #1 and wait until fresh B arrives
        releaseFirst.complete(Unit)
        withTimeout(5_000) { validBArrived.await() }

        // Stale variant_change for A MUST have been skipped by outbox
        assertFalse(sent.any { it.optString("type") == "variant_change" && it.optString("variant_key") == keyA2 })
        assertTrue(sent.any { it.optString("type") == "variant_change" && it.optString("variant_key") == keyB2 })

        // Host episode switch: putFilm(ep2) followed immediately by sendVariantChange(ep2Variant)
        sent.clear()
        Party.resetForTest(
            PartyRoom(file = PartyFileRef("601|Ep1.1080p.mkv", "Ep1"), hostId = "me", hostKey = "host-client"),
            roomId = "R1",
            myUserId = "me",
            connected = false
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

    @Test
    fun roomVariantsClearedImmediatelyWhenLeavingRoomOrSwitchingFilm() {
        val localSolo = PartyVariant(key = "701|Solo.2160p.mkv", label = "4K · LOCAL", quality = "4K", score = 400)
        val roomDup = PartyVariant(key = "701|Solo.2160p.mkv", label = "4K · ROOM", quality = "4K", score = 400)
        val roomRemote = PartyVariant(key = "999|Remote/Solo.1080p.mkv", label = "1080p · REMOTE", quality = "1080p", score = 300)

        val queue = listOf("701|Solo.2160p.mkv", "701|Next.mkv")
        var activeKey: String? = "701|Solo.2160p.mkv"
        var uiVariants: List<PartyVariant> = emptyList()
        var hostVariantKey: String? = null
        var roomFileMatches = true

        Party.resetForTest(
            PartyRoom(
                file = PartyFileRef("701|Solo.2160p.mkv", "Solo", variants = listOf(roomDup, roomRemote)),
                hostId = "host",
                hostKey = "host-client"
            ),
            roomId = "R2",
            myUserId = "guest-1",
            connected = false
        )

        val sync = PlayerPartySync(null, object : PlayerPartySync.Callback {
            override fun watchKey(): String? = queue[0]
            override fun activeVariantKey(): String? = activeKey
            override fun keys(): List<String> = queue
            override fun title(): String = "Solo"
            override fun ready(): Boolean = true
            override fun queueState() = ru.suslikovanora.media.core.party.QueueState.Ready
            override fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean = false
            override fun episodeUnavailable() {}
            override fun notice(text: String) {}
            override fun baseMatchesRoomFile(): Boolean = roomFileMatches
            override fun onTick(roomFilmReady: Boolean) {
                val rf = Party.file
                val matchesBase = Party.inRoom && rf != null && roomFileMatches
                val merged = mergeRoomVariants(
                    localVariants = listOf(localSolo),
                    roomVariants = rf?.variants.orEmpty(),
                    matchesCurrentRoom = matchesBase,
                    isKnownLocalMagnet = { it == 701L },
                    isAllowedLocalKey = { false }
                )
                val r = applyRoomVariantTick(
                    inRoom = Party.inRoom,
                    roomFilmReady = roomFilmReady,
                    matchesBase = matchesBase,
                    roomFileKey = rf?.key,
                    roomId = Party.roomId,
                    hostVariantKey = rf?.key,
                    watchKey = queue[0],
                    activeVariantKey = activeKey,
                    durationMs = 0L,
                    mergedVariants = merged,
                    currentUiVariants = uiVariants,
                    currentBitrateMbps = 0.0
                )
                if (r.variantsChanged) uiVariants = r.variants
                hostVariantKey = r.hostVariantKey
            }
            override fun close() {}
            override fun variantsFor(key: String): List<PartyVariant> = listOf(localSolo)
        })
        sync.attachForTest(stubPlayer())

        // 1. Watching room film -> remote variant added, local metadata wins on duplicate
        sync.stepForTest()
        assertEquals(listOf("701|Solo.2160p.mkv", "999|Remote/Solo.1080p.mkv"), uiVariants.map { it.key })
        assertEquals("4K · LOCAL", uiVariants.first().label)
        assertEquals("701|Solo.2160p.mkv", hostVariantKey)

        // 2. Leave room while personal playback continues -> remote variant disappears immediately; active key & queue preserved
        Party.leave()
        roomFileMatches = false
        sync.stepForTest()
        assertEquals(listOf("701|Solo.2160p.mkv"), uiVariants.map { it.key })
        assertNull(hostVariantKey)
        assertEquals("701|Solo.2160p.mkv", activeKey)
        assertEquals(listOf("701|Solo.2160p.mkv", "701|Next.mkv"), queue)

        // 3. Re-enter room with film A, then switch room film to B without library refresh -> remote variant disappears immediately
        Party.resetForTest(
            PartyRoom(
                file = PartyFileRef("701|Solo.2160p.mkv", "Solo", variants = listOf(roomDup, roomRemote)),
                hostId = "host",
                hostKey = "host-client"
            ),
            roomId = "R3",
            myUserId = "guest-1",
            connected = false
        )
        roomFileMatches = true
        sync.stepForTest()
        assertEquals(listOf("701|Solo.2160p.mkv", "999|Remote/Solo.1080p.mkv"), uiVariants.map { it.key })

        Party.applyForTest(roomFileUpdate("R3", PartyFileRef("888|Other.mkv", "Other")))
        roomFileMatches = false
        sync.stepForTest()
        assertEquals(listOf("701|Solo.2160p.mkv"), uiVariants.map { it.key })
        assertNull(hostVariantKey)
        assertEquals("701|Solo.2160p.mkv", activeKey)
        assertEquals(listOf("701|Solo.2160p.mkv", "701|Next.mkv"), queue)
    }
}
