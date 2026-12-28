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

    fun fail() {
        state = QueueState.Failed
    }
}

enum class EpisodeFollow { Notify, Wait, Switch }

fun episodeFollow(state: QueueState, index: Int): EpisodeFollow = when {
    index < 0 -> EpisodeFollow.Notify
    state == QueueState.Loading -> EpisodeFollow.Wait
    state == QueueState.Ready -> EpisodeFollow.Switch
    else -> EpisodeFollow.Notify
}
