package ru.suslikovanora.media.core.party

enum class QueueState { Idle, Loading, Ready, Failed }

class QueueSession {
    private var generation = 0L
    var state = QueueState.Idle
        private set

    fun start(): Long {
        state = QueueState.Loading
        return ++generation
    }

    fun reset() {
        generation++
        state = QueueState.Idle
    }

    fun complete(ticket: Long, success: Boolean): Boolean {
        if (ticket != generation || state != QueueState.Loading) return false
        state = if (success) QueueState.Ready else QueueState.Failed
        return true
    }
}

enum class EpisodeFollow { Notify, Wait, Switch }

fun episodeFollow(state: QueueState, index: Int): EpisodeFollow = when {
    index < 0 -> EpisodeFollow.Notify
    state == QueueState.Loading -> EpisodeFollow.Wait
    state == QueueState.Ready -> EpisodeFollow.Switch
    else -> EpisodeFollow.Notify
}

/** Retry preparation while the room still wants the same episode. */
class EpisodeSwitchRetry {
    private var target: Pair<String, String>? = null
    private var attempt: Long? = null
    private var generation = 0L
    private var failures = 0
    private var retryAt = 0L
    val exhausted: Boolean get() = failures >= 4 // Initial attempt plus three retries.

    fun select(next: Pair<String, String>?) {
        if (next == target) return
        target = next
        attempt = null
        failures = 0
        retryAt = 0L
    }

    fun start(now: Long): Long? {
        if (target == null || attempt != null || exhausted || now < retryAt) return null
        return (++generation).also { attempt = it }
    }

    /** Returns true once when the retry budget has been exhausted. */
    fun aborted(ticket: Long, now: Long, cancelled: Boolean): Boolean {
        if (ticket != attempt) return false
        attempt = null
        retryAt = now + 3000L
        if (!cancelled) failures++
        return exhausted
    }
}
