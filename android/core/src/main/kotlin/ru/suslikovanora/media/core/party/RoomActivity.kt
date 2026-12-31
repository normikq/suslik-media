package ru.suslikovanora.media.core.party

import org.json.JSONArray
import org.json.JSONObject

data class RoomViewer(val name: String, val watched: Boolean, val score: Int?)
data class RoomSuggestion(val key: String, val name: String, val author: String?, val viewers: List<RoomViewer>)
data class RoomPoll(val endsAt: Long, val tally: Map<String, Int>, val allVoted: Boolean)
data class RoomSpin(val key: String, val name: String, val startedAt: Long, val endsAt: Long)

data class RoomActivity(
    val suggestions: List<RoomSuggestion> = emptyList(),
    val current: RoomSuggestion? = null,
    val poll: RoomPoll? = null,
    val spin: RoomSpin? = null
) {
    fun merge(update: RoomActivityUpdate): RoomActivity {
        val existing = suggestions.associateBy { it.key }
        val candidates = update.suggestions?.map { candidate ->
            val old = existing[candidate.key]
            candidate.copy(author = candidate.author ?: old?.author, viewers = if (update.hasWatchActivity) {
                candidate.viewers
            } else old?.viewers ?: candidate.viewers)
        } ?: suggestions
        return RoomActivity(
            candidates,
            if (update.hasWatchActivity) update.current else current,
            if (update.hasPoll) update.poll else poll,
            if (update.hasSpin) update.spin else spin
        )
    }
}

data class RoomActivityUpdate(
    val suggestions: List<RoomSuggestion>? = null,
    val current: RoomSuggestion? = null,
    val hasWatchActivity: Boolean = false,
    val poll: RoomPoll? = null,
    val hasPoll: Boolean = false,
    val spin: RoomSpin? = null,
    val hasSpin: Boolean = false
)

internal fun JSONObject.stringOrNull(field: String): String? =
    (opt(field) as? String)?.trim()?.takeIf(String::isNotEmpty)

private fun JSONArray.objects() = (0 until length()).mapNotNull(::optJSONObject)

private fun JSONObject.suggestion(): RoomSuggestion? {
    val key = stringOrNull("key") ?: return null
    val viewers = optJSONArray("viewers")?.objects().orEmpty().mapNotNull { viewer ->
        val name = viewer.stringOrNull("name") ?: return@mapNotNull null
        val score = viewer.optInt("score").takeIf { it in 1..10 }
        val watched = viewer.optBoolean("watched")
        if (watched || score != null) RoomViewer(name, watched, score) else null
    }
    return RoomSuggestion(key, stringOrNull("name") ?: key.substringAfterLast('/'), stringOrNull("by_name"), viewers)
}

internal fun roomActivityUpdate(data: JSONObject, watch: JSONObject?): RoomActivityUpdate {
    val suggestions = data.optJSONArray("candidates")?.objects()?.mapNotNull { it.suggestion() }
    val watched = watch?.optJSONArray("candidates")?.objects()?.mapNotNull { it.suggestion() }
    val ratings = watched.orEmpty().associateBy { it.key }
    val merged = suggestions?.map { row ->
        val rated = ratings[row.key]
        row.copy(author = row.author ?: rated?.author, viewers = rated?.viewers ?: row.viewers)
    } ?: watched
    val poll = data.optJSONObject("poll")?.let {
        val tally = it.optJSONObject("tally")
        RoomPoll(it.optLong("ends_at"), tally?.keys()?.asSequence()?.associateWith(tally::optInt).orEmpty(), it.optBoolean("all_voted"))
    }
    val spin = data.optJSONObject("spin")?.let {
        RoomSpin(it.stringOrNull("key").orEmpty(), it.stringOrNull("name").orEmpty(), it.optLong("started_at"), it.optLong("ends_at"))
    }
    return RoomActivityUpdate(merged, watch?.optJSONObject("current")?.suggestion(), watch != null,
        poll, data.has("poll"), spin, data.has("spin"))
}
