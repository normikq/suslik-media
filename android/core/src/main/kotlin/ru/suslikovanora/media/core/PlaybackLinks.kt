package ru.suslikovanora.media.core

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

object PlaybackLinks {
    data class Source(val link: String?, val name: String) {
        fun json() = JSONObject().put("link", link ?: JSONObject.NULL).put("name", name)
    }

    data class Signed(val url: String, val audio: List<String?>, val subtitles: List<String?>)
    data class Entry(val title: String, val url: String)

    fun mirrorRequest(video: Source, audio: List<Source>, subtitles: List<Source>) = JSONObject()
        .put("video", video.json())
        .put("audio", JSONArray(audio.map(Source::json)))
        .put("subtitles", JSONArray(subtitles.map(Source::json)))

    fun signed(body: JSONObject, audioCount: Int, subtitleCount: Int, base: String): Signed {
        fun slots(field: String, count: Int): List<String?> {
            val array = body.optJSONArray(field)
            return List(count) { index -> (array?.opt(index) as? String)?.takeIf { mirrorUrl(it, base) } }
        }
        val url = (body.opt("url") as? String)?.takeIf { mirrorUrl(it, base) }
        requireNotNull(url) { "Invalid video URL in signing response" }
        return Signed(url, slots("audio", audioCount), slots("subtitles", subtitleCount))
    }

    fun ownUrl(url: String, base: String): Boolean {
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        return uri.host != null && uri.userInfo == null && uri.fragment == null && SiteAddress.isOwn(url, base)
    }

    private fun mirrorUrl(url: String, base: String): Boolean {
        val endpoint = "$base/api/file/proxy"
        return ownUrl(url, base) && (url.startsWith("$endpoint/") || url.startsWith("$endpoint?")) &&
            !MirrorLink.param(url, "link").isNullOrBlank() && !MirrorLink.param(url, "sig").isNullOrBlank() &&
            MirrorLink.expiresAt(url)?.let { it > 0L } == true
    }

    fun playlist(text: String, expected: List<String>, base: String): List<Entry> {
        val lines = text.removePrefix("\uFEFF").lineSequence().map(String::trim).filter(String::isNotEmpty).iterator()
        require(lines.hasNext() && lines.next() == "#EXTM3U") { "Missing M3U header" }
        val entries = mutableListOf<Entry>()
        var title = ""
        while (lines.hasNext()) {
            val line = lines.next()
            if (line.startsWith("#")) {
                if (line.startsWith("#EXTINF:")) title = line.substringAfter(',', "")
                continue
            }
            val index = entries.size
            require(mirrorUrl(line, base) && expected.getOrNull(index) == MirrorLink.param(line, "link")) {
                "Invalid M3U URL or source link at entry ${index + 1}"
            }
            entries += Entry(title.ifBlank { MirrorLink.fileName(line) }, line)
            title = ""
        }
        require(entries.size == expected.size) { "M3U contains ${entries.size} entries, expected ${expected.size}" }
        return entries
    }
}
