package ru.suslikovanora.media.player

import android.os.Handler
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import ru.suslikovanora.media.AppLog
import ru.suslikovanora.media.core.playbackError
import ru.suslikovanora.media.core.PlaybackLinks.Entry
import ru.suslikovanora.media.core.party.QueueSession
import ru.suslikovanora.media.core.party.QueueState
import ru.suslikovanora.media.net.PlaybackApi

/**
 * Manages video playlist queue (.m3u), episode transitions,
 * next episode card UI, and countdown timer.
 */
class PlayerPlaylistQueue(
    private val handler: Handler,
    private val scope: CoroutineScope,
    private val callback: Callback
) {
    interface Callback {
        fun isActivityAlive(): Boolean
        fun getCurrentIndexInRequest(): Int
        suspend fun prepareEntry(entry: Entry, index: Int): Entry?
        /** [finished]: the current file is left on its end credits and counts as watched to the end. */
        fun onSaveCurrentPosition(finished: Boolean)
        fun onPlayEntry(entry: Entry, index: Int, roomKey: String?)
        fun onQueueUiUpdated(hasMultiple: Boolean, hasPrevious: Boolean, hasNext: Boolean, displayText: String?, episodes: List<String>, index: Int)
        /** The card came up at the end of the file (or on its end credits, [onCredits]: it goes on playing). */
        fun onNextEpisodeOffered(onCredits: Boolean)
        /** The countdown waits while the viewer holds a pause (on the credits). */
        fun isPaused(): Boolean
        /** The card «Следующая: …» shows [title], starting in [seconds]. */
        fun onNextCountdown(title: String, seconds: Int)
        fun onNextCardDismissed()
        fun onEpisodePreparationFailed()
    }

    companion object {
        const val NEXT_COUNTDOWN_S = 10
    }

    private val session = QueueSession()
    val state: QueueState get() = session.state
    private var loadJob: Job? = null
    private var transition: Job? = null

    private var queue: List<Entry> = emptyList()
    private var queueIndex: Int = -1

    private var countdown = 0
    private var countdownOnCredits = false
    /** The countdown card is up (on the credits or at the end). */
    var nextOffered = false
        private set
    /** The card counts on the credits while the file plays (not at its end). */
    val offeredOnCredits: Boolean get() = nextOffered && countdownOnCredits

    val size: Int get() = queue.size
    val currentIndex: Int get() = queueIndex
    val hasNext: Boolean get() = state == QueueState.Ready && queue.size > 1 && queueIndex in 0 until queue.size - 1
    val hasPrevious: Boolean get() = state == QueueState.Ready && queue.size > 1 && queueIndex > 0
    val entries: List<Entry> get() = queue
    val currentEntry: Entry? get() = queue.getOrNull(queueIndex)

    private val countdownRunnable = object : Runnable {
        override fun run() {
            if (countdownOnCredits && callback.isPaused()) { handler.postDelayed(this, 500L); return }
            if (countdown <= 0) {
                hideNextCard()
                playEntry(queueIndex + 1, finished = true)
                return
            }
            queue.getOrNull(queueIndex + 1)?.let { callback.onNextCountdown(it.title, countdown) }
            countdown--
            handler.postDelayed(this, 1000L)
        }
    }

    fun fetchPlaylist(request: String) {
        val ticket = session.start()
        loadJob = scope.launch {
            val loaded = try {
                PlaybackApi.playlist(request)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            if (!callback.isActivityAlive()) return@launch
            val index = callback.getCurrentIndexInRequest()
            val valid = loaded != null && index in loaded.indices
            if (!session.complete(ticket, valid)) return@launch
            if (valid) {
                queue = loaded
                queueIndex = index
            } else if (loaded != null) {
                AppLog.write(playbackError("M3U validation", 200, "Current file is missing from the request"))
            }
            notifyUiUpdated()
        }
    }

    fun reset() {
        session.reset()
        loadJob?.cancel()
        transition?.cancel()
        queue = emptyList()
        queueIndex = -1
        hideNextCard()
        notifyUiUpdated()
    }

    fun playEntry(
        index: Int,
        finished: Boolean = false,
        roomKey: String? = null,
        isCurrent: () -> Boolean = { true },
        onAborted: ((cancelled: Boolean) -> Unit)? = null
    ): Boolean {
        if (state != QueueState.Ready || index !in queue.indices || index == queueIndex) return false
        hideNextCard()
        transition?.cancel()
        transition = scope.launch {
            val entry = callback.prepareEntry(queue[index], index)
            if (!callback.isActivityAlive() || !isCurrent()) return@launch
            if (entry == null) {
                if (onAborted != null) onAborted(false) else callback.onEpisodePreparationFailed()
                return@launch
            }
            callback.onSaveCurrentPosition(finished)
            queueIndex = index
            callback.onPlayEntry(entry, index, roomKey)
            notifyUiUpdated()
        }.also { job ->
            if (onAborted != null) job.invokeOnCompletion { error ->
                if (error is CancellationException) handler.post {
                    if (callback.isActivityAlive() && isCurrent()) onAborted(true)
                }
            }
        }
        return true
    }

    /** [finished]: from the card on the end credits — the current one counts as watched. */
    fun playNext(finished: Boolean = false) {
        if (hasNext) playEntry(queueIndex + 1, finished)
    }

    fun playPrevious() {
        if (hasPrevious) playEntry(queueIndex - 1)
    }

    /** The card of the next entry with a countdown of [seconds] (0 — at once); [onCredits] — the file still plays. */
    fun offerNextEpisode(seconds: Int = NEXT_COUNTDOWN_S, onCredits: Boolean = false): Boolean {
        if (!hasNext) return false
        // Already counting on the credits: the end of the file keeps that countdown
        if (nextOffered && !onCredits) { countdownOnCredits = false; callback.onNextEpisodeOffered(false); return true }
        countdown = seconds.coerceAtLeast(0)
        countdownOnCredits = onCredits
        nextOffered = true
        handler.removeCallbacks(countdownRunnable)
        handler.post(countdownRunnable)
        callback.onNextEpisodeOffered(onCredits)
        return true
    }

    fun hideNextCard() {
        handler.removeCallbacks(countdownRunnable)
        nextOffered = false
        callback.onNextCardDismissed()
    }

    fun stop() {
        handler.removeCallbacks(countdownRunnable)
    }

    fun notifyUiUpdated() {
        val has = state == QueueState.Ready && queue.size > 1 && queueIndex >= 0
        val text = if (has) "${queueIndex + 1}/${queue.size}" else null
        callback.onQueueUiUpdated(
            hasMultiple = has,
            hasPrevious = has && queueIndex > 0,
            hasNext = has && queueIndex < queue.size - 1,
            displayText = text,
            episodes = if (has) queue.map { it.title } else emptyList(),
            index = if (has) queueIndex else -1
        )
    }
}
