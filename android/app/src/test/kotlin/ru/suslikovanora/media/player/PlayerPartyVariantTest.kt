package ru.suslikovanora.media.player

import org.json.JSONObject
import ru.suslikovanora.media.core.party.PartyFileRef
import ru.suslikovanora.media.core.party.PartyRoom
import ru.suslikovanora.media.core.party.PartyVariant
import ru.suslikovanora.media.party.Party
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class PlayerPartyVariantTest {
    @AfterTest
    fun tearDown() {
        Party.testActionRecorder = null
        Party.resetForTest(PartyRoom(), null, null)
    }

    @Test
    fun variantChangeGatedToCurrentRoomFilmAndUnchangedRoom() {
        val actions = ArrayList<Pair<String, JSONObject>>()
        Party.testActionRecorder = { roomId, body -> actions += roomId to body }
        val roomFileA = PartyFileRef(key = "101|A.2160p.mkv", title = "A", variants = emptyList())
        Party.resetForTest(PartyRoom(file = roomFileA), roomId = "ROOM1", myUserId = "guest-1")

        // 1. Guest watches film B while room has film A: local switch OK, no variant_change sent
        assertFalse(
            shouldSendRoomVariantChange(
                wasMatchingRoom = false,
                expectedRoomId = null,
                expectedRoomFileKey = null,
                currentRoomId = Party.roomId,
                currentRoomFileKey = Party.file?.key,
                stillMatchesRoom = false,
                targetKey = "202|B.720p.mkv",
                admissibleKeys = setOf("201|B.1080p.mkv", "202|B.720p.mkv")
            )
        )
        assertTrue(actions.isEmpty())

        // 2. Guest watches A and selects admissible variant missing from room.file.variants:
        // sends variant_change WITH variant payload and NO change_file
        val colVar = PartyVariant(
            key = "103|ColB/03. A (2021) 720p.mkv",
            label = "720p · из сборника «ColB»",
            quality = "720p",
            score = 120
        )
        val allow = shouldSendRoomVariantChange(
            wasMatchingRoom = true,
            expectedRoomId = "ROOM1",
            expectedRoomFileKey = "101|A.2160p.mkv",
            currentRoomId = Party.roomId,
            currentRoomFileKey = Party.file?.key,
            stillMatchesRoom = true,
            targetKey = colVar.key,
            admissibleKeys = setOf("101|A.2160p.mkv", colVar.key)
        )
        assertTrue(allow)
        Party.sendVariantChange(colVar.key, colVar, expectedRoomId = "ROOM1", expectedRoomFileKey = "101|A.2160p.mkv")
        assertEquals(1, actions.size)
        val body = actions[0].second
        assertEquals("variant_change", body.optString("type"))
        assertEquals(colVar.key, body.optString("variant_key"))
        val sentVariant = body.optJSONObject("variant")
        assertNotNull(sentVariant)
        assertEquals(colVar.key, sentVariant.optString("key"))
        assertEquals(colVar.label, sentVariant.optString("label"))
        assertFalse(actions.any { it.second.optString("type") == "change_file" })

        // 3. Room film changes while async variant-url request is in flight: late response does NOT emit
        actions.clear()
        val roomFileC = PartyFileRef(key = "301|C.1080p.mkv", title = "C", variants = emptyList())
        Party.resetForTest(PartyRoom(file = roomFileC), roomId = "ROOM1", myUserId = "guest-1")
        assertFalse(
            shouldSendRoomVariantChange(
                wasMatchingRoom = true,
                expectedRoomId = "ROOM1",
                expectedRoomFileKey = "101|A.2160p.mkv",
                currentRoomId = Party.roomId,
                currentRoomFileKey = Party.file?.key,
                stillMatchesRoom = false,
                targetKey = colVar.key,
                admissibleKeys = setOf("101|A.2160p.mkv", colVar.key)
            )
        )
        // Party.sendVariantChange itself also guards against stale expectedRoomFileKey / expectedRoomId
        Party.sendVariantChange(colVar.key, colVar, expectedRoomId = "ROOM1", expectedRoomFileKey = "101|A.2160p.mkv")
        assertTrue(actions.isEmpty())
        Party.sendVariantChange(colVar.key, colVar, expectedRoomId = "ROOM2", expectedRoomFileKey = roomFileC.key)
        assertTrue(actions.isEmpty())
    }

    @Test
    fun mergeRoomVariantsFiltersStaleLocalKeysAndKeepsUnknownRoomVariant() {
        val localSolo = PartyVariant(key = "101|A.2160p.mkv", label = "4K · LOCAL", quality = "4K", score = 400)
        val roomDup = PartyVariant(key = "101|A.2160p.mkv", label = "4K · ROOM", quality = "4K", score = 400)
        val roomStaleLocal = PartyVariant(key = "103|ColB/A.mkv", label = "720p · STALE", quality = "720p", score = 200)
        val roomAbsentLocal = PartyVariant(key = "999|Remote/A.mkv", label = "1080p · REMOTE", quality = "1080p", score = 300)

        // Initially 103 is allowed, 999 is not in local library
        val initial = mergeRoomVariants(
            localVariants = listOf(localSolo),
            roomVariants = listOf(roomDup, roomStaleLocal, roomAbsentLocal),
            matchesCurrentRoom = true,
            isKnownLocalMagnet = { it == 101L || it == 103L },
            isAllowedLocalKey = { it == "103|ColB/A.mkv" }
        )
        assertEquals(listOf("101|A.2160p.mkv", "999|Remote/A.mkv", "103|ColB/A.mkv"), initial.map { it.key })
        // Local metadata wins for duplicate key
        assertEquals("4K · LOCAL", initial.first().label)

        // After tid/edition update, 103 is rejected; repeated room event MUST NOT bring it back
        val afterUpdate = mergeRoomVariants(
            localVariants = listOf(localSolo),
            roomVariants = listOf(roomDup, roomStaleLocal, roomAbsentLocal),
            matchesCurrentRoom = true,
            isKnownLocalMagnet = { it == 101L || it == 103L },
            isAllowedLocalKey = { false }
        )
        assertEquals(listOf("101|A.2160p.mkv", "999|Remote/A.mkv"), afterUpdate.map { it.key })

        // When NOT matching current room film, absent-locally room variant is excluded too
        val otherFilm = mergeRoomVariants(
            localVariants = listOf(localSolo),
            roomVariants = listOf(roomAbsentLocal),
            matchesCurrentRoom = false,
            isKnownLocalMagnet = { it == 101L },
            isAllowedLocalKey = { false }
        )
        assertEquals(listOf("101|A.2160p.mkv"), otherFilm.map { it.key })
    }
}
