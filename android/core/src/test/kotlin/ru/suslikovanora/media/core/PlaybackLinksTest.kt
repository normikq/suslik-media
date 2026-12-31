package ru.suslikovanora.media.core

import org.json.JSONObject
import java.net.URLEncoder
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PlaybackLinksTest {
    private val base = "https://example.test/media"
    private val first = "https://files.test/a+фильм?x=1&y=😀"
    private val second = "https://files.test/2?x=a%20b"
    private val name = "Кино+ 😀, #1.mkv"

    private fun mirror(link: String, host: String = base) =
        "$host/api/file/proxy/${encode(name)}?link=${encode(link)}&exp=123&sig=test"

    private fun encode(value: String) = URLEncoder.encode(value, "UTF-8").replace("+", "%20")

    @Test fun validatesEntirePlaylistInOrderAndDecodesLinks() {
        val expected = listOf(first, second)
        val one = mirror(first)
        val two = mirror(second)
        val valid = "\uFEFF#EXTM3U\r\n#EXTINF:-1,Привет, мир 😀\r\n$one\r\n$two\r\n"
        val entries = PlaybackLinks.playlist(valid, expected, base)
        assertEquals(listOf("Привет, мир 😀", name), entries.map { it.title })
        assertEquals(listOf(one, two), entries.map { it.url })
        assertEquals(first, MirrorLink.param(entries.first().url, "link"))
        for (invalid in listOf(
            "#EXTM3U\n$one", "#EXTM3U\n$two\n$one", "#EXTM3U\n$one\n$one",
            "#EXTM3U\n$one\nmalformed URL\n$two", "#EXTM3U\n$one\n${mirror(second, "https://other.test")}",
            "#EXTM3U\n$one\n${mirror(second).replace("link=", "missing=")}"
        )) {
            assertFailsWith<IllegalArgumentException> { PlaybackLinks.playlist(invalid, expected, base) }
        }
    }

    @Test fun preservesNullSidecarSlotsAndSpecialCharacters() {
        val sources = listOf(PlaybackLinks.Source(first, name), PlaybackLinks.Source(null, "bad"), PlaybackLinks.Source(second, "last"))
        val body = PlaybackLinks.mirrorRequest(sources.first(), sources, sources)
        assertEquals(name, body.getJSONObject("video").getString("name"))
        assertEquals(first, body.getJSONArray("audio").getJSONObject(0).getString("link"))
        assertTrue(body.getJSONArray("subtitles").getJSONObject(1).isNull("link"))
        val response = JSONObject("""{"audio":[null,null,null],"subtitles":[null,null,null]}""")
            .put("url", mirror(first))
        response.getJSONArray("audio").put(0, mirror(first)).put(2, mirror(second))
        response.getJSONArray("subtitles").put(1, mirror(second))
        val signed = PlaybackLinks.signed(response, sources.size, sources.size, base)
        assertEquals(listOf(mirror(first), null, mirror(second)), signed.audio)
        val names = sources.zip(signed.audio).mapNotNull { (source, url) -> url?.let { source.name } }
        assertEquals(listOf(name, "last"), names)
        assertEquals(listOf(null, mirror(second), null), signed.subtitles)
        assertFalse(MirrorLink.isExpired(mirror(first), nowSec = 1))
        assertTrue(MirrorLink.isExpired(mirror(first), nowSec = 70))
    }

    @Test fun logsStatusAndMessageWithoutSecretsOrAddresses() {
        val log = playbackError("GET /api/playlist", 409,
            """Медиатека изменилась: ${mirror(first)} {"token":"secret value","sig":"secret2"} token=secret3&sig=secret4""")
        assertTrue(log.contains("GET /api/playlist HTTP 409"))
        assertTrue(log.contains("Медиатека изменилась"))
        assertFalse(log.contains("secret"))
        assertFalse(log.contains("example.test"))
        assertFalse(log.contains("files.test"))
    }
}
