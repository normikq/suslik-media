package ru.suslikovanora.media.party

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Call
import okhttp3.Request
import org.json.JSONObject
import ru.suslikovanora.media.AppLog
import ru.suslikovanora.media.core.party.PartyClock
import ru.suslikovanora.media.core.party.PartyEvent
import ru.suslikovanora.media.core.party.PartyFileRef
import ru.suslikovanora.media.core.party.PartyMember
import ru.suslikovanora.media.core.party.PartyProtocol
import ru.suslikovanora.media.core.party.PartyRoom
import ru.suslikovanora.media.core.party.RoomUpdate
import ru.suslikovanora.media.core.party.VoiceState
import ru.suslikovanora.media.core.party.VoiceUpdate
import ru.suslikovanora.media.net.Api
import ru.suslikovanora.media.tr
import java.util.concurrent.TimeUnit

/**
 * Совместный просмотр: одна комната на приложение (как `desktop-qt/app/src/party/Party.cpp` на ПК). Сервер (`/api/rooms`) хранит, что и где
 * играет; изменения приходят потоком событий (SSE). Данные комнаты, разбор ответов и права — в общем модуле
 * (`core/party/PartyProtocol.kt`); здесь — сеть (OkHttp) и состояние для Compose. Живёт в процессе: медиатека и плеер
 * видят одну и ту же комнату.
 */
object Party {
    /** The room as the server last told it (seq rule, members' list: [PartyRoom.merge] / [PartyRoom.reduce]). */
    private var room by mutableStateOf(PartyRoom())

    var roomId by mutableStateOf<String?>(null)
        private set
    val hostName get() = room.hostName
    val hostKey get() = room.hostKey
    val hostOnly get() = room.hostOnly
    fun isHost(m: ru.suslikovanora.media.core.party.PartyMember): Boolean = room.isCreator(m)
    val file get() = room.file
    val state get() = room.state
    val members get() = room.members
    val activity get() = room.activity
    var connected by mutableStateOf(false)
        private set
    /** Why the app left the room by itself (shown on the room page until the next create / join). */
    var notice by mutableStateOf<String?>(null)
    /** Grows each time the server put this device out of the room (the account joined from another one): the player pauses. */
    var kickedTick by mutableStateOf(0)
        private set
    /** My user id on the server (the shared password account is "shared"). */
    var myUserId by mutableStateOf<String?>(null)
        private set

    val inRoom get() = roomId != null

    /** Приглушение, когда говорят в Discord: своя настройка и кто говорит (voice_changed, settings_changed). */
    private val voice = VoiceState()
    /** Ждём, когда фраза наберёт порог min_ms (короткий шорох не глушит). */
    private var voiceTimer: Job? = null
    /** Множитель громкости фильма: 1 — как есть, 0,9 — на 10 % тише (PlayerActivity плавно ведёт к нему плеер). */
    var duckFactor by mutableStateOf(1.0)
        private set
    /** Only the host picks the film, pauses and seeks for everyone (the server checks it too). */
    val isHost get() = room.isHost(myUserId, myKey)
    /** A room member who does not control shared playback. */
    val isGuest get() = inRoom && !isHost
    fun isCreator(m: PartyMember) = room.isCreator(m)
    val canControl get() = inRoom && isHost
    val canSeek get() = inRoom && isHost

    /**
     * This phone / TV in the room (the server keeps one entry per client id). The same after a restart: the creator of a
     * room under the shared password stays its host, and entering the same room again is not refused with «already
     * connected from another device» while the server has not yet noticed the old stream is gone.
     */
    val clientId: String by lazy {
        val prefs = Api.appCtx?.getSharedPreferences("party", android.content.Context.MODE_PRIVATE)
        prefs?.getString("client_id", null)?.takeIf { Regex("^(an|tv)_[0-9a-f]{12}$").matches(it) }
            ?: PartyProtocol.newClientId(if (ru.suslikovanora.media.Tv.cached == true) "tv" else "an")
                .also { id -> prefs?.edit()?.putString("client_id", id)?.apply() }
    }
    /** How the server shows this device to the others: sha-256 of [clientId], 16 hex (rooms.js clientKey). */
    val myKey: String by lazy { PartyProtocol.clientKey(clientId) }
    val clock = PartyClock()

    /** I have just put this film into the room: my player starts the room from its own place (PartySyncEngine). */
    @Volatile var startedByMe: String? = null

    var acknowledgedFilms by mutableStateOf<Set<String>>(emptySet())
        private set
    var playerHandlingFile by mutableStateOf<String?>(null)

    @Synchronized fun acknowledgeFilm(key: String) {
        if (file?.key == key && key !in acknowledgedFilms) acknowledgedFilms = acknowledgedFilms + key
    }

    private fun resetFilmNotices() {
        acknowledgedFilms = emptySet()
        playerHandlingFile = null
    }

    /** Players showing the room's film here (PlayerActivity): when the host closes the last one, the room pauses. */
    @Volatile var watching = 0
    private var closeFilmJob: Job? = null

    fun playerOpened() {
        watching++
        closeFilmJob?.cancel()
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var stream: Job? = null
    @Volatile private var streamCall: Call? = null

    /** The stream never times out by itself (the server sends a ping); no HTTP cache for it. */
    private val streamClient by lazy { Api.plain.newBuilder().readTimeout(0, TimeUnit.MILLISECONDS).build() }

    /** Where the room is now, ms (estimated from the server's anchor with the calibrated clock). */
    fun targetMs(): Long = state.targetMs(clock.serverNow(mono()))

    @Volatile internal var testMonoMs: (() -> Long)? = null

    /** Monotonic clock for the room: changing the system time (NTP) does not move the room's place. */
    private fun mono() = testMonoMs?.invoke() ?: android.os.SystemClock.elapsedRealtime()

    fun othersBuffering(): Boolean = room.othersBuffering(myKey)

    /**
     * One entry at a time (create / join / a room link): two at once — a double tap, a link arriving while joining —
     * each started its own event stream, and the first one stayed running with nobody to stop it.
     */
    private val entering = Mutex()

    suspend fun create(): String? = entering.withLock {
        try {
            val t0 = mono()
            val res = Api.post(PartyProtocol.ROOMS, PartyProtocol.createBody(clientId), repeatable = false)
            myUserId = PartyProtocol.hostIdOf(res) // the creator is the host
            enter(roomOf(res), t0)
            null
        } catch (e: Exception) { Api.describe(e) }
    }

    suspend fun join(code: String): String? = entering.withLock { joinNow(code) }

    private suspend fun joinNow(code: String): String? {
        val id = PartyProtocol.normalizeCode(code)
        if (id.isEmpty()) return tr("party.vvedite_kod")
        return try {
            val t0 = mono()
            val res = Api.post(PartyProtocol.joinPath(id), PartyProtocol.joinBody(clientId))
            PartyProtocol.memberIdOf(res)?.let { myUserId = it }
            enter(roomOf(res), t0)
            null
        } catch (e: Exception) { Api.describe(e) }
    }

    /**
     * suslik://room/<код> из Discord Activity: в эту комнату (из прежней — сначала выйдя: сервер не пускает одно устройство
     * в две). Гость получает приглашение посмотреть фильм ведущего. null — получилось, иначе текст ошибки.
     */
    suspend fun openLink(link: String): String? = entering.withLock { openLinkNow(link) }

    private suspend fun openLinkNow(link: String): String? {
        val id = PartyProtocol.roomFromLink(link) ?: return null
        AppLog.write("[party] link to room $id")
        if (roomId == id) return null
        roomId?.let { old ->
            stopStream()
            roomId = null; startedByMe = null; resetFilmNotices()
            synchronized(this) { room = PartyRoom() }
            reportedBuffering = false
            sentVariant = null
            runCatching { Api.post(PartyProtocol.leavePath(old), PartyProtocol.leaveBody(clientId)) }
        }
        return joinNow(id)
    }

    fun leave() {
        val id = roomId ?: return
        stopStream()
        roomId = null; startedByMe = null; resetFilmNotices()
        synchronized(this) { room = PartyRoom(); voice.clearSpeakers(); voiceTimer?.cancel(); noteDuck() }
        reportedBuffering = false
        sentVariant = null
        scope.launch { runCatching { Api.post(PartyProtocol.leavePath(id), PartyProtocol.leaveBody(clientId)) } }
    }

    /** Puts a film into the room (paused at the start, as the server does): the host only; my player will start it. */
    fun putFilm(f: PartyFileRef) {
        if (!inRoom || !isHost || file?.key == f.key) return
        synchronized(this) { room = room.putFile(f) }
        startedByMe = f.key
        action(PartyProtocol.changeFile(f))
    }

    fun selectFilm(file: PartyFileRef, startMs: Long) {
        if (!canControl) return
        startedByMe = null
        action(PartyProtocol.changeFile(file).put("pos", startMs / 1000.0))
    }

    fun startCurrentFilm(watchKey: String?) {
        if (canControl && !state.playing) startedByMe = watchKey
    }

    suspend fun suggest(file: PartyFileRef, poster: String?, year: Int?) {
        val id = roomId ?: return
        val entry = PartyProtocol.fileJson(file)
        if (poster != null) entry.put("poster", poster)
        if (year != null) entry.put("year", year)
        val body = PartyProtocol.withClient(JSONObject().put("type", "suggest").put("file", entry), clientId)
        val result = Api.post(PartyProtocol.actionPath(id), body)
        if (roomId == id) PartyProtocol.roomOf(result)?.let(::apply)
    }

    /**
     * The host closed the film: the room is left without it, and the guests' players close too. A moment later and only
     * if no player shows it by then: re-creating the player (rotation) or opening the next film is not closing.
     */
    fun closeIfNobodyWatches() {
        val id = roomId ?: return
        val key = file?.key ?: return
        closeFilmJob?.cancel()
        closeFilmJob = scope.launch(Dispatchers.Main.immediate) {
            delay(1500)
            if (watching != 0 || roomId != id || !isHost || file?.key != key) return@launch
            AppLog.write("[party] host closed the film: the room has none now")
            synchronized(this@Party) { room = room.clearFile() }
            action(PartyProtocol.closeFile())
        }
    }

    fun play(posMs: Long) = action(PartyProtocol.play(posMs))
    fun pause(posMs: Long) = action(PartyProtocol.pause(posMs))
    fun seek(posMs: Long) { if (canSeek) action(PartyProtocol.seek(posMs)) }

    internal data class OutboxItem(
        val roomId: String,
        val body: JSONObject,
        val expectedRoomFileKey: String? = null,
        val reportStamp: String? = null
    )

    // One at a time, in order: «put the film» must reach the server before «play from here»
    private val outbox = Channel<OutboxItem>(Channel.UNLIMITED).also { ch ->
        scope.launch {
            for (item in ch) {
                val id = item.roomId
                val body = item.body
                if (item.expectedRoomFileKey != null) {
                    val matches = synchronized(this@Party) {
                        roomId == id && file?.key == item.expectedRoomFileKey
                    }
                    if (!matches) {
                        if (item.reportStamp != null && item.reportStamp == sentVariant) {
                            sentVariant = null
                        }
                        AppLog.write("[party] skipping stale variant_change for ${item.expectedRoomFileKey} (room file is ${file?.key})")
                        continue
                    }
                }
                try {
                    val post = testPost
                    val res = timed {
                        if (post != null) post(PartyProtocol.actionPath(id), body)
                        else Api.post(PartyProtocol.actionPath(id), body)
                    }
                    // My own change comes back at once (the stream may be a moment later)
                    if (roomId == id) PartyProtocol.roomOf(res)?.let { apply(it) }
                } catch (e: Exception) {
                    AppLog.write(ru.suslikovanora.media.core.playbackError(
                        "room action ${body.optString("type")}", (e as? Api.HttpError)?.code, e.message ?: Api.describe(e)
                    ))
                    // The account went to another device: this one is out, its commands must not move the room
                    if (e is Api.HttpError && e.code == 403 && roomId == id) {
                        leave(); notice = tr("party.vhod_bolshe_ne_deystvuet"); kickedTick++
                    }
                    if (body.optString("type") == "change_file" && roomId == id) {
                        if (body.has("pos")) notice = Api.describe(e)
                        else synchronized(this@Party) { room = room.fileRejected() }
                    }
                }
            }
        }
    }

    @Volatile private var reportedBuffering = false
    private var playerWatching = false

    @Synchronized fun reportWatching(open: Boolean) {
        if (playerWatching == open) return
        playerWatching = open
        if (!open) reportedBuffering = false
        sendPlayerStatus()
    }

    private fun sendPlayerStatus() {
        val id = roomId ?: return
        if (!connected) return
        val body = PartyProtocol.buffering(reportedBuffering).put("watching", playerWatching)
        outbox.trySend(OutboxItem(id, PartyProtocol.withClient(body, clientId)))
    }

    /** «My player is loading» / «ready»: while anyone is loading the room waits (any member may say it). */
    @Synchronized fun reportBuffering(loading: Boolean) {
        if (roomId == null) return
        if (loading == reportedBuffering) return
        reportedBuffering = loading
        AppLog.write("[party] ${if (loading) "loading: the room waits" else "ready"}")
        sendPlayerStatus()
    }

    /** Test hook for JVM unit tests verifying exact room actions without network. */
    @Volatile internal var testActionRecorder: ((roomId: String, body: JSONObject) -> Unit)? = null
    /** Test transport injected into the real outbox coroutine (replaces Api.post inside outbox). */
    @Volatile internal var testPost: (suspend (path: String, body: JSONObject) -> JSONObject)? = null

    internal fun resetForTest(roomState: PartyRoom, roomId: String?, myUserId: String?, connected: Boolean = false) {
        synchronized(this) {
            this.room = roomState
            this.roomId = roomId
            this.myUserId = myUserId
            this.connected = connected
            this.sentVariant = null
            this.reportedBuffering = false
            this.playerWatching = false
            this.startedByMe = null
        }
    }

    internal fun applyForTest(update: RoomUpdate) = apply(update)

    fun sendVariantChange(
        variantKey: String,
        variant: ru.suslikovanora.media.core.party.PartyVariant? = null,
        expectedRoomId: String? = null,
        expectedRoomFileKey: String? = null
    ) {
        val id = roomId ?: return
        val f = file ?: return
        if (variantKey.isBlank()) return
        if (expectedRoomId != null && id != expectedRoomId) return
        val expectedFile = expectedRoomFileKey ?: f.key
        if (f.key != expectedFile) return
        val known = variantKey == f.key || f.variants.any { it.key == variantKey }
        val body = PartyProtocol.withClient(PartyProtocol.variantChange(variantKey, 0, if (known) null else variant), clientId)
        val recorder = testActionRecorder
        if (recorder != null) recorder(id, body) else outbox.trySend(OutboxItem(id, body, expectedFile))
    }

    /** Что уже сообщили комнате о своём варианте: ключ, длина и фильм комнаты в тот момент («вариант|длина|фильм»). */
    @Volatile private var sentVariant: String? = null

    /** Свой вариант и длина его раздачи, когда плеер её узнал: тот же ключ и длина повторно не шлются.
     *  [variant] — описание раздачи, которой нет в списке комнаты (гость добавил свою). */
    fun reportVariant(
        variantKey: String,
        durationMs: Long,
        variant: ru.suslikovanora.media.core.party.PartyVariant?,
        expectedRoomId: String? = null,
        expectedRoomFileKey: String? = null
    ) {
        val id = roomId ?: return
        val f = file ?: return
        if (variantKey.isBlank() || durationMs <= 0) return
        if (expectedRoomId != null && id != expectedRoomId) return
        val expectedFile = expectedRoomFileKey ?: f.key
        if (f.key != expectedFile) return
        val stamp = "$variantKey|$durationMs|${f.key}"
        if (stamp == sentVariant) return
        sentVariant = stamp
        val known = variantKey == f.key || f.variants.any { it.key == variantKey }
        val body = PartyProtocol.withClient(PartyProtocol.variantChange(variantKey, durationMs, if (known) null else variant), clientId)
        AppLog.write("[party] my version ${variantKey.substringAfterLast('/')}, ${durationMs / 1000} s long")
        val recorder = testActionRecorder
        if (recorder != null) recorder(id, body) else outbox.trySend(OutboxItem(id, body, expectedFile, stamp))
    }

    /** Длина раздачи ведущего, мс; 0 — ещё не знаем. */
    val hostDurationMs: Long get() = members.firstOrNull { isHost(it) }?.durationMs ?: 0L

    /** Раздача, которую сейчас смотрит ведущий (иначе — фильм комнаты). */
    val hostVariantKey: String? get() = members.firstOrNull { isHost(it) }?.variantKey ?: file?.key

    /** Сдвиг своей раздачи [myKey] от раздачи ведущего: сохранённая гостями подстройка пары, иначе разница длин. */
    fun shiftFor(myKey: String?, myDurationMs: Long): Long =
        if (!inRoom || isHost) 0L
        else ru.suslikovanora.media.core.party.roomShiftMs(room.variantOffsets, hostVariantKey, hostDurationMs, myKey, myDurationMs)

    private fun action(body: JSONObject) {
        val id = roomId ?: return
        if (!canControl) return
        outbox.trySend(OutboxItem(id, PartyProtocol.withClient(body, clientId)))
    }

    /** A request whose answer carries `server_time`: one more sample for the clock. */
    private suspend fun timed(call: suspend () -> JSONObject): JSONObject {
        val context = currentCoroutineContext()
        context.ensureActive()
        val t0 = mono()
        val res = call()
        val st = PartyProtocol.roomOf(res)?.serverTime ?: 0L
        synchronized(this) {
            context.ensureActive()
            if (st > 0L) clock.addSample(t0, mono(), st)
        }
        return res
    }

    private fun roomOf(res: JSONObject): RoomUpdate =
        PartyProtocol.roomOf(res)?.takeIf { it.id != null } ?: throw java.io.IOException(tr("party.server_ne_prislal_komnatu"))

    @Synchronized private fun enter(update: RoomUpdate, t0: Long) {
        stopStream()
        notice = null; resetFilmNotices()
        clock.reset()
        if (update.serverTime > 0L) clock.addSample(t0, mono(), update.serverTime)
        reportedBuffering = false
        sentVariant = null
        // A fresh snapshot: another room's seq must not hide this one's state
        playerWatching = false
        room = PartyRoom().merge(update)
        val id = update.id!!
        roomId = id
        startStream(id)
        val path = PartyProtocol.roomPath(id)
        clockJob = scope.launch {
            // Refine the clock in the background, then keep it in sync during playback.
            repeat(3) { runCatching { timed { Api.get(path) } } }
            while (isActive) {
                delay(PartyClock.RESAMPLE_MS)
                runCatching { timed { Api.get(path) } }
            }
        }
    }
    private var clockJob: Job? = null

    @Synchronized private fun apply(update: RoomUpdate) {
        room = room.merge(update)
        if (room.file == null) resetFilmNotices()
    }

    private fun startStream(id: String) {
        stream = scope.launch {
            var failures = 0
            while (isActive && roomId == id) {
                try {
                    // identity: a compressed answer would hold the events back until the buffer fills
                    val req = Request.Builder().url(Api.BASE + PartyProtocol.eventsPath(id, clientId))
                        .header("Accept", "text/event-stream").header("Accept-Encoding", "identity").get().build()
                    val call = streamClient.newCall(req)
                    streamCall = call
                    call.execute().use { res ->
                        if (!isActive || roomId != id) return@use
                        when (res.code) {
                            404 -> { AppLog.write("[party] room $id is gone"); leave(); notice = tr("party.komnata_zakryta"); return@launch }
                            // The sign-in no longer works (signed out, access revoked): repeating makes no sense
                            401, 403 -> {
                                AppLog.write("[party] stream: HTTP ${res.code}, leaving the room")
                                leave(); notice = tr("party.vhod_bolshe_ne_deystvuet"); kickedTick++; return@launch
                            }
                        }
                        if (!res.isSuccessful) throw Api.HttpError(res.code, res.body?.string().orEmpty())
                        connected = true; failures = 0
                        val src = res.body?.source() ?: throw java.io.IOException("no body")
                        while (isActive && roomId == id) {
                            val line = src.readUtf8Line() ?: break
                            PartyProtocol.parseEventLine(line)?.let(::onEvent)
                            // после onEvent: init уже назвал свой id (чья настройка, говорю ли я)
                            PartyProtocol.voiceOf(line)?.let(::onVoice)
                        }
                    }
                } catch (e: Exception) {
                    if (!isActive || roomId != id) break
                    AppLog.write(ru.suslikovanora.media.core.playbackError("room SSE", (e as? Api.HttpError)?.code, e.message))
                }
                connected = false
                delay((1000L shl failures.coerceAtMost(4)).coerceAtMost(15_000L)); failures++
            }
        }
    }

    @Synchronized private fun stopStream() {
        clockJob?.cancel(); clockJob = null
        stream?.cancel(); stream = null
        runCatching { streamCall?.cancel() }; streamCall = null
        connected = false
    }

    var onRefreshLibrary: (() -> Unit)? = null

    // Under the same lock as apply(): «member joined/left» from the stream and the answer to my own action (outbox thread)
    // both rewrite [room]; without the lock one of the two changes could be lost
    @Synchronized private fun onEvent(e: PartyEvent) {
        if (e is PartyEvent.Init) {
            e.myUserId?.let { myUserId = it }
            // новый поток (вход, переподключение): говорящих назовёт сам init
            voice.clearSpeakers()
        }
        if (e is PartyEvent.RefreshLibrary) {
            onRefreshLibrary?.invoke()
            return
        }
        room = room.reduce(e)
        if (e is PartyEvent.Init) sendPlayerStatus()
        if (room.file == null) resetFilmNotices()
    }

    @Synchronized private fun onVoice(u: VoiceUpdate) {
        voice.apply(u, myUserId, android.os.SystemClock.elapsedRealtime())
        noteDuck()
        scheduleVoice()
    }

    // Кто-то говорит, но порог ещё не набран: проверить, когда наберётся
    @Synchronized private fun scheduleVoice() {
        voiceTimer?.cancel()
        val due = voice.nextDueMs(android.os.SystemClock.elapsedRealtime())
        if (due < 0) return
        voiceTimer = scope.launch {
            delay(due.coerceAtMost(60_000L) + 1)
            synchronized(this@Party) {
                voice.tick(android.os.SystemClock.elapsedRealtime())
                noteDuck()
            }
            scheduleVoice()
        }
    }

    private fun noteDuck() {
        val f = if (inRoom) voice.factor(myUserId) else 1.0
        if (f == duckFactor) return
        duckFactor = f
        // кто говорит, в журнал не пишем: только что громкость сменилась
        AppLog.write("[party] voice duck: " + if (f < 1.0) "x%.2f".format(java.util.Locale.ROOT, f) else "off")
    }
}
