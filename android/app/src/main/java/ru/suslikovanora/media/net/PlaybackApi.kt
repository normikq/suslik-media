package ru.suslikovanora.media.net

import kotlinx.coroutines.CancellationException
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import ru.suslikovanora.media.AppLog
import ru.suslikovanora.media.core.MirrorLink
import ru.suslikovanora.media.core.PlaybackLinks
import ru.suslikovanora.media.core.playbackError
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal object PlaybackApi {
    private val anonymous by lazy {
        OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).build()
    }

    suspend fun sign(
        video: PlaybackLinks.Source,
        audio: List<PlaybackLinks.Source> = emptyList(),
        subtitles: List<PlaybackLinks.Source> = emptyList()
    ): PlaybackLinks.Signed = stage("POST /api/file/mirror-urls") {
        PlaybackLinks.signed(
            Api.post("/api/file/mirror-urls", PlaybackLinks.mirrorRequest(video, audio, subtitles)),
            audio.size, subtitles.size, Api.BASE
        )
    }

    fun source(url: String) = PlaybackLinks.Source(MirrorLink.param(url, "link"), MirrorLink.fileName(url))

    suspend fun playlist(request: String): List<PlaybackLinks.Entry> {
        val body = JSONObject(request)
        val url = stage("POST /api/playlist") {
            Api.post("/api/playlist", body).optString("url").also {
                require(PlaybackLinks.ownUrl(it, Api.BASE)) { "Invalid playlist URL" }
            }
        }
        val text = stage("GET /api/playlist") {
            withContext(Dispatchers.IO) {
                anonymous.newCall(Request.Builder().url(url).build()).execute().use { response ->
                    val content = response.body?.string().orEmpty()
                    if (!response.isSuccessful) throw Api.HttpError(response.code, content)
                    content
                }
            }
        }
        return stage("M3U validation (HTTP 200)") {
            val items = body.getJSONArray("items")
            val expected = List(items.length()) { items.getJSONObject(it).getString("link") }
            PlaybackLinks.playlist(text, expected, Api.BASE)
        }
    }

    suspend fun <T> stage(name: String, block: suspend () -> T): T = try {
        block()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        AppLog.write(playbackError(name, (e as? Api.HttpError)?.code, e.message ?: e.javaClass.simpleName))
        throw e
    }
}
