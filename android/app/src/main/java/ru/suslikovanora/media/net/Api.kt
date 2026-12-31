package ru.suslikovanora.media.net

import ru.suslikovanora.media.core.*

import android.webkit.CookieManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import ru.suslikovanora.media.tr

/**
 * The site's JSON API. Login state is the WebView's own session cookie (CookieManager), so the native
 * screens and the website tabs are always signed in (and out) together, and the server sees the same
 * device cookie ("sdev") for ownership checks.
 */
object Api {
    /**
     * Адрес сервера приходит из сборки (BuildConfig, секрет SITE_URL), в репозитории его нет: домен и, если сервер
     * не в корне, путь (`https://домен/путь`). API — `BASE + "/api/…"`.
     */
    val BASE = SiteAddress.normalize(ru.suslikovanora.media.BuildConfig.SITE_URL)
    val HOST = SiteAddress.host(BASE)
    /** The site's pages (the page where a sign-in code is confirmed lives under it). */
    val SITE = "$BASE/media/"

    class HttpError(val code: Int, message: String) : Exception(message)

    @Volatile private var lastFlush = 0L
    @Volatile var appCtx: android.content.Context? = null
        private set
    /** Tester code («Настройки → Бета-версии»): sent with every request to our server, unlocks beta updates. */
    private fun betaCode(): String? = appCtx?.getSharedPreferences("settings", android.content.Context.MODE_PRIVATE)
        ?.takeIf { !it.getBoolean("beta_off", false) } // «Канал обновлений: Релиз»
        ?.getString("beta_code", null)?.takeIf { it.isNotBlank() }

    private object CookieBridge : Interceptor {
        override fun intercept(chain: Interceptor.Chain): Response {
            val req = chain.request()
            val ours = SiteAddress.isOwn(req.url.toString(), BASE)
            val builder = req.newBuilder()
            if (ours) {
                builder.header("X-Suslik-Tz", java.util.TimeZone.getDefault().id)
                val tv = appCtx?.let { ru.suslikovanora.media.Tv.isTv(it) } == true
                builder.header("X-Suslik-Client", if (tv) "android-tv" else "android")
                CookieManager.getInstance().getCookie(BASE)?.takeIf { it.isNotBlank() }?.let { builder.header("Cookie", it) }
                betaCode()?.let { builder.header("X-Beta-Code", it) }
                // Discord sign-in by code: the device token outlives the cookie session (only to our own server)
                deviceToken?.let { builder.header(ru.suslikovanora.media.core.auth.DeviceAuth.TOKEN_HEADER, it) }
            }
            val res = chain.proceed(builder.build())
            if (ours) {
                val set = res.headers("Set-Cookie")
                if (set.isNotEmpty()) {
                    val cm = CookieManager.getInstance()
                    for (c in set) cm.setCookie(BASE, c)
                    // The server renews the login cookie on every answer: writing the cookie file to disk each time
                    // (dozens of times while posters load) is wasted work. Once a minute is enough; CookieManager
                    // also saves by itself, and the activity flushes when it goes to the background.
                    val now = android.os.SystemClock.elapsedRealtime()
                    if (now - lastFlush > 60_000L) { lastFlush = now; cm.flush() }
                }
            }
            return res
        }
    }

    /**
     * A redirect to another host repeats the request with everything [CookieBridge] added (OkHttp itself drops only
     * `Authorization`): the session cookie, the device token and the beta code would go to that host. Seen by every
     * request that really goes out, so they are taken off there.
     */
    private object OwnHeadersOnly : Interceptor {
        private val ours = listOf("Cookie", "X-Beta-Code", "X-Suslik-Tz", "X-Suslik-Client",
            ru.suslikovanora.media.core.auth.DeviceAuth.TOKEN_HEADER)
        override fun intercept(chain: Interceptor.Chain): Response {
            val req = chain.request()
            if (ours.none { req.header(it) != null } || SiteAddress.isOwn(req.url.toString(), BASE)) return chain.proceed(req)
            return chain.proceed(req.newBuilder().apply { ours.forEach { removeHeader(it) } }.build())
        }
    }

    private fun authPrefs() = appCtx?.getSharedPreferences("auth", android.content.Context.MODE_PRIVATE)

    /** Discord sign-in by device code: the server's token for this phone, sent with every request to our server. */
    var deviceToken: String?
        get() = authPrefs()?.getString("device_token", null)?.takeIf { it.isNotBlank() }
        set(value) { authPrefs()?.edit()?.apply { if (value == null) remove("device_token") else putString("device_token", value) }?.apply() }

    /** True if a device token or session cookie is already saved locally. */
    fun hasSavedCredentials(): Boolean =
        deviceToken != null || runCatching { !CookieManager.getInstance().getCookie(BASE).isNullOrBlank() }.getOrDefault(false)

    @Volatile private var cacheDir: java.io.File? = null
    /** Called once by the activities: enables the small HTTP cache (needs a Context for its folder). */
    fun init(ctx: android.content.Context) {
        appCtx = ctx.applicationContext
        if (cacheDir == null) { cacheDir = java.io.File(ctx.applicationContext.cacheDir, "http"); moveCookies() }
    }

    /**
     * Сервер переехал на другой адрес (новая сборка с другим SITE_URL): cookie сеанса и устройства («sdev») WebView хранит
     * по адресу, поэтому переносим их со старого — иначе вход по паролю и «свои раздачи» пропали бы. Токен устройства
     * (вход через Discord) от адреса не зависит. Сервер на обоих адресах один, и сеансы у него те же.
     */
    private fun moveCookies() {
        val prefs = authPrefs() ?: return
        val old = prefs.getString("site_base", null)
        if (old == BASE || BASE.isEmpty()) return
        runCatching {
            val cm = CookieManager.getInstance()
            if (old != null && cm.getCookie(BASE).isNullOrBlank()) {
                cm.getCookie(old)?.split(';')?.map { it.trim() }?.filter { '=' in it }?.forEach {
                    // Path=/ — как ставит сервер; срок продлевает сам сервер (сеанс — при каждом ответе)
                    cm.setCookie(BASE, "$it; Path=/; Max-Age=34560000; Secure; HttpOnly; SameSite=Lax")
                }
                cm.flush()
            }
        }
        prefs.edit().putString("site_base", BASE).apply()
    }

    /**
     * API calls (one connection pool, keep-alive, HTTP/2). With the 10 MB cache the client sends the ETag back, so an
     * unchanged library is answered "304 Not Modified" (a few hundred bytes) instead of the whole list again: less
     * data, and the radio goes back to sleep sooner.
     */
    val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .apply { cacheDir?.let { cache(okhttp3.Cache(it, 10L * 1024 * 1024)) } }
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .addInterceptor(CookieBridge)
            .addNetworkInterceptor(OwnHeadersOnly)
            .apply { if (ru.suslikovanora.media.Diag.on) eventListenerFactory(ru.suslikovanora.media.Diag.http) } // debug build: [http] timings
            .build()
    }

    /** Same connections, no HTTP cache: posters (Coil keeps its own image cache) and the update download. */
    val plain: OkHttpClient by lazy { client.newBuilder().cache(null).build() }

    /**
     * The film reserve's downloads: the same pool and connections, but short timeouts. A dead connection is noticed in
     * seconds (the reserve also has its own stall watcher) instead of the 30 s of the API client.
     */
    val reserve: OkHttpClient by lazy {
        plain.newBuilder().connectTimeout(8, TimeUnit.SECONDS).readTimeout(15, TimeUnit.SECONDS).build()
    }

    private val jsonType = "application/json".toMediaType()

    data class ConditionalResponse(val notModified: Boolean, val json: JSONObject, val etag: String?)

    suspend fun get(path: String): JSONObject = call(Request.Builder().url(BASE + path).get().build())

    suspend fun getConditional(path: String, etag: String?): ConditionalResponse {
        val builder = Request.Builder().url(BASE + path).get()
        if (!etag.isNullOrBlank()) builder.header("If-None-Match", etag)
        return callRaw(builder.build(), hedged = true, allow304 = true)
    }

    suspend fun delete(path: String): JSONObject =
        call(Request.Builder().url(BASE + path).delete().build(), hedged = false)

    suspend fun postPng(path: String, bytes: ByteArray): JSONObject =
        call(Request.Builder().url(BASE + path).post(bytes.toRequestBody("image/png".toMediaType())).build(), hedged = false)

    /** Upload a .torrent file the way the site does (raw body, name in a header). */
    suspend fun postTorrent(bytes: ByteArray, filename: String): JSONObject =
        call(Request.Builder().url("$BASE/api/torrents")
            .header("X-Torrent-Filename", java.net.URLEncoder.encode(filename, "UTF-8").replace("+", "%20"))
            .post(bytes.toRequestBody("application/x-bittorrent".toMediaType())).build(), hedged = false)

    /**
     * [repeatable] = false for a request that must not run twice (adds a torrent): a timed-out attempt may still have
     * reached the server, so it is not repeated on a new connection.
     */
    suspend fun post(path: String, body: JSONObject? = null, repeatable: Boolean = true): JSONObject =
        call(Request.Builder().url(BASE + path).post((body?.toString() ?: "{}").toRequestBody(jsonType)).build(), hedged = repeatable)

    suspend fun resolveVariantUrl(variantKey: String, adId: Long? = null, path: String? = null): JSONObject {
        val body = JSONObject()
        body.put("variant_key", variantKey)
        if (adId != null) body.put("ad_id", adId)
        if (!path.isNullOrBlank()) body.put("path", path)
        return post("/api/file/variant-url", body)
    }

    private val watchdog by lazy {
        java.util.concurrent.Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "api-watchdog").apply { isDaemon = true } }
    }

    /**
     * One attempt. If the server's answer (headers) does not arrive within [limitMs], the call is cancelled: on a mobile
     * network a new connection sometimes hangs in the TLS handshake for the whole 30 s (2.0.2 journal: library 20 s,
     * unlock and mirror-url 30 s), while a fresh one connects in a second.
     */
    private fun attemptRaw(request: Request, limitMs: Long?, allow304: Boolean): ConditionalResponse {
        val call = client.newCall(request)
        val timedOut = java.util.concurrent.atomic.AtomicBoolean(false)
        val task = limitMs?.let { watchdog.schedule({ timedOut.set(true); call.cancel() }, it, TimeUnit.MILLISECONDS) }
        try {
            call.execute().use { res ->
                task?.cancel(false)
                if (timedOut.get()) throw java.net.SocketTimeoutException("no answer in ${limitMs} ms")
                val etag = res.header("ETag")?.takeIf { it.isNotBlank() }
                if (allow304 && res.code == 304) return ConditionalResponse(notModified = true, json = JSONObject(), etag = etag)
                val text = res.body?.string().orEmpty()
                val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                if (!res.isSuccessful) {
                    throw HttpError(res.code, json.optString("error").ifBlank { tr("api.oshibka_servera_code", "code" to res.code) })
                }
                return ConditionalResponse(notModified = false, json = json, etag = etag)
            }
        } catch (e: java.io.IOException) {
            if (timedOut.get() && e !is java.net.SocketTimeoutException) throw java.net.SocketTimeoutException("no answer in ${limitMs} ms")
            throw e
        } finally {
            task?.cancel(false)
        }
    }

    private suspend fun callRaw(request: Request, hedged: Boolean = true, allow304: Boolean = false): ConditionalResponse = withContext(Dispatchers.IO) {
        if (!hedged) return@withContext attemptRaw(request, null, allow304)
        val limits = longArrayOf(6_000L, 8_000L, 10_000L)
        var n = 0
        while (true) {
            try {
                return@withContext attemptRaw(request, limits[n], allow304)
            } catch (e: java.io.IOException) {
                // No DNS answer means no network at all: another attempt will not help. Any other failure (reset, TLS,
                // refused) is often a connection that died with the switch Wi-Fi ↔ mobile or a VPN drop: a new one works.
                if (e is java.net.UnknownHostException) throw e
                n++
                if (n >= limits.size || kotlin.coroutines.coroutineContext[kotlinx.coroutines.Job]?.isActive == false) throw e
                val timeout = e is java.net.SocketTimeoutException
                ru.suslikovanora.media.AppLog.write("api: ${if (timeout) "no answer" else e.javaClass.simpleName} for ${request.url.encodedPath}, retrying on a new connection ($n)")
                runCatching { client.connectionPool.evictAll() }
                if (!timeout) kotlinx.coroutines.delay(1_000) // a failure at once: give the new network a moment
            }
        }
        @Suppress("UNREACHABLE_CODE") error("unreachable")
    }

    private suspend fun call(request: Request, hedged: Boolean = true): JSONObject = callRaw(request, hedged, allow304 = false).json

    /** Human-readable message for any failure (no network, timeout, server error). */
    fun describe(e: Throwable): String = when (e) {
        is HttpError -> e.message ?: tr("api.oshibka_servera")
        is java.net.UnknownHostException -> tr("api.net_podklyucheniya_k_internetu")
        is java.net.SocketTimeoutException -> tr("api.server_ne_otvetil_vovremya")
        is java.io.IOException -> tr("api.net_svyazi_s_serverom")
        else -> e.message ?: tr("api.neizvestnaya_oshibka")
    }
}
