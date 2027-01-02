package ru.suslikovanora.media.player

import android.os.Handler
import android.os.SystemClock
import ru.suslikovanora.media.AppLog
import ru.suslikovanora.media.core.clockText
import ru.suslikovanora.media.core.party.PartyFileRef
import ru.suslikovanora.media.core.party.QueueState
import ru.suslikovanora.media.core.party.EpisodeFollow
import ru.suslikovanora.media.core.party.EpisodeSwitchRetry
import ru.suslikovanora.media.core.party.episodeFollow
import ru.suslikovanora.media.core.party.PartyLink
import ru.suslikovanora.media.core.party.PartyNotice
import ru.suslikovanora.media.core.party.PartyState
import ru.suslikovanora.media.core.party.PartySyncEngine
import ru.suslikovanora.media.core.party.SyncPlayer
import ru.suslikovanora.media.party.Party
import ru.suslikovanora.media.tr

/** The room for the shared sync engine. */
private object AndroidPartyLink : PartyLink {
    override val state: PartyState get() = Party.state
    override val canControl get() = Party.canControl
    override val canSeek get() = Party.canSeek
    override fun targetMs() = Party.targetMs()
    override fun othersBuffering() = Party.othersBuffering()
    override fun takeStartedByMe(key: String): Boolean {
        if (!Party.canControl) return false
        val started = Party.startedByMe ?: return false
        // The engine ticks with the active quality key, putFilm remembers the watch key: both mean the same film
        if (started != key && Party.file?.let { it.key == started && it.variants.any { v -> v.key == key } } != true) return false
        Party.startedByMe = null
        return true
    }
    override fun play(posMs: Long) = Party.play(posMs)
    override fun pause(posMs: Long) = Party.pause(posMs)
    override fun seek(posMs: Long) = Party.seek(posMs)
    override fun reportBuffering(loading: Boolean) = Party.reportBuffering(loading)
}

/**
 * Keeps [PlayerActivity][ru.suslikovanora.media.PlayerActivity] in the room's film: the loop is the shared
 * [PartySyncEngine] (the PC port is `desktop-qt/core/src/Party.cpp`), ticked every 400 ms on the main thread.
 * Works only while the player shows the room's film; otherwise it does nothing (and tells the room «not loading»).
 */
class PlayerPartySync(private val handler: Handler, private val cb: Callback) {
    interface Callback {
        /** Watch key (`magnetId|path`) of what is playing, null — not from the library. */
        fun watchKey(): String?
        /** Active variant key (`magnetId|path`) if the viewer switched quality, else null. */
        fun activeVariantKey(): String? = null
        /** Canonical ID of the current film/series, if known. */
        fun canonicalId(): String? = null
        /** The playlist's watch keys: index = the playlist's entry. */
        fun keys(): List<String>
        fun title(): String
        /** The film is open and on screen (not opening the next episode's tracks, not parked behind the lock screen). */
        fun ready(): Boolean
        fun queueState(): QueueState
        fun playIndex(i: Int, roomKey: String, onAborted: (Boolean) -> Unit): Boolean
        fun episodeUnavailable()
        fun notice(text: String)
        /** Called every tick: the player's own look for a guest («● Вместе», locked seeking). */
        fun onTick(roomFilmReady: Boolean)
        /** The host closed the room's film: a guest's player closes too. */
        fun close()
        fun variantsFor(key: String): List<ru.suslikovanora.media.core.party.PartyVariant> = emptyList()
    }

    private val partyLink = object : PartyLink by AndroidPartyLink {
        override fun takeStartedByMe(key: String): Boolean {
            if (!Party.canControl) return false
            val started = Party.startedByMe ?: return false
            val wk = cb.watchKey()
            val cid = cb.canonicalId()
            val same = started == key || started == wk ||
                Party.file?.matches(started, cid) == true ||
                (wk != null && cb.variantsFor(wk).any { it.key == started })
            if (!same) return false
            Party.startedByMe = null
            return true
        }
    }

    private val engine = PartySyncEngine(partyLink, log = { AppLog.write(it) }, notice = { n -> noticeText(n)?.let(cb::notice) })
    private var player: SyncPlayer? = null
    private var lastKey: String? = null
    private val episodeRetry = EpisodeSwitchRetry()
    private var running = false
    private var visible = false
    /** This player showed the room's film (a guest's player closes when the host closes it). */
    private var showedRoomFilm = false

    private val tick = object : Runnable {
        override fun run() {
            if (!running) return
            step()
            handler.postDelayed(this, PartySyncEngine.TICK_MS)
        }
    }

    fun start(p: SyncPlayer) {
        if (running) return
        player = p
        running = true
        Party.playerOpened()
        handler.post(tick)
    }

    fun sessionOpened(roomId: String?) {
        lastKey = null
        episodeRetry.select(null)
        showedRoomFilm = Party.isGuest && roomId != null && roomId == Party.roomId
    }

    /** The player closes: when the host closes the room's film, the room pauses (nobody would be watching it). */
    fun stop() {
        if (!running) return
        hostAway(player?.timeMs ?: Party.targetMs())
        running = false
        handler.removeCallbacks(tick)
        Party.watching--
        Party.playerHandlingFile = null
        player?.let { engine.idle(it) }
    }

    fun hostReturned() { visible = true }

    private fun matchesRoomFilm(): Boolean {
        val film = Party.file ?: return false
        val cid = cb.canonicalId()
        val key = cb.watchKey()
        if (film.matches(cb.activeVariantKey(), cid) || film.matches(key, cid)) return true
        return key != null && cb.variantsFor(key).any { film.matches(it.key, cid) }
    }

    /** The host's player went behind the lock screen / another app: the room waits for them on pause. */
    fun hostAway(posMs: Long) {
        if (!visible) return
        visible = false
        if (Party.isHost && matchesRoomFilm() && Party.state.playing) {
            AppLog.write("[party] host left the player: pause")
            Party.pause(posMs)
        }
        Party.reportWatching(false)
        player?.let { engine.idle(it) }
    }

    private fun findEpisodeIndex(keys: List<String>, f: PartyFileRef): Int = f.resolveIndex(keys, cb.canonicalId())

    private fun step() {
        val p = player ?: return
        if (!visible) return
        val key = cb.watchKey()
        val activeKey = cb.activeVariantKey()?.ifBlank { null } ?: key
        val cid = cb.canonicalId()
        val keys = cb.keys()
        // The host went on to another episode: the room follows
        if (key != lastKey) {
            lastKey = key
            val f = Party.file
            if (f != null && key != null && !f.matches(key, cid) && Party.isHost && (f.key in keys || findEpisodeIndex(keys, f) >= 0)) {
                val nextVariants = cb.variantsFor(key)
                Party.putFilm(PartyFileRef(key, cb.title(), canonicalId = cid, variants = nextVariants))
                val curVar = cb.activeVariantKey()?.ifBlank { null }
                if (curVar != null && curVar != key) {
                    Party.sendVariantChange(curVar, nextVariants.find { it.key == curVar })
                }
            }
        }
        // The room's episode changed (the host picked another one): this player follows, once per change
        val rf = Party.file
        val rk = rf?.key
        val roomEpIdx = if (rf != null) findEpisodeIndex(keys, rf) else -1
        val matchesFilm = rf?.matches(activeKey, cid) == true || rf?.matches(key, cid) == true ||
            (rf != null && key != null && cb.variantsFor(key).any { rf.matches(it.key, cid) }) ||
            (key != null && roomEpIdx >= 0 && keys.getOrNull(roomEpIdx) == key)
        Party.reportWatching(Party.inRoom && matchesFilm)
        val roomId = Party.roomId
        episodeRetry.select(if (Party.isGuest && !matchesFilm && roomId != null && rk != null) roomId to rk else null)
        val follow = if (episodeRetry.exhausted) EpisodeFollow.Notify else episodeFollow(cb.queueState(), roomEpIdx)
        if (Party.isGuest) {
            val handled = if (matchesFilm || (showedRoomFilm && follow != EpisodeFollow.Notify)) rk else null
            if (Party.playerHandlingFile != handled) Party.playerHandlingFile = handled
            if (matchesFilm && rk != null) Party.acknowledgeFilm(rk)
        }
        if (Party.inRoom && matchesFilm) showedRoomFilm = true
        else if (showedRoomFilm && Party.isGuest && cb.ready() && (rk == null || follow == EpisodeFollow.Notify)) {
            showedRoomFilm = false
            cb.close()
            return
        } else if (!Party.inRoom) showedRoomFilm = false

        if (rk != null && !matchesFilm && Party.isGuest && Party.state.playing && cb.ready() && follow == EpisodeFollow.Switch) {
            episodeRetry.start(SystemClock.elapsedRealtime())?.let { ticket ->
                val onAborted: (Boolean) -> Unit = { cancelled ->
                    if (episodeRetry.aborted(ticket, SystemClock.elapsedRealtime(), cancelled)) cb.episodeUnavailable()
                }
                AppLog.write("[party] room episode -> $roomEpIdx")
                val started = cb.playIndex(roomEpIdx, rk, onAborted)
                if (!started) onAborted(false)
            }
        }
        val roomFilmReady = Party.inRoom && matchesFilm && cb.ready()
        cb.onTick(roomFilmReady)
        if (roomFilmReady && activeKey != null) {
            engine.tick(p, activeKey, System.currentTimeMillis())
        } else engine.idle(p)
    }

    private fun hostWho() = Party.hostName.ifBlank { tr("party.sozdatel_komnaty") }

    /** Present tense: a name says nothing of a person's gender, «ставит» fits everyone. */
    private fun noticeText(n: PartyNotice): String? = when (n) {
        PartyNotice.Paused -> tr("party.stavit_pauzu", "who" to hostWho())
        PartyNotice.Resumed -> tr("party.prodolzhaet", "who" to hostWho())
        is PartyNotice.Seeked -> tr("party.peremativaet_na", "who" to hostWho(), "time" to clockText(n.posMs))
        PartyNotice.Waiting -> Party.members.filter { it.buffering && it.key != Party.myKey }.map { it.name }
            .takeIf { it.isNotEmpty() }?.let { tr("party.zhdyom_zagruzku", "names" to it.joinToString()) }
    }
}
