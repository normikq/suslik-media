package ru.suslikovanora.media.core.sync

import ru.suslikovanora.media.core.episodePair

fun watchEpisode(key: String) = episodePair(key.substringAfter('|', ""))

fun watchForFile(
    key: String?, cid: String?, series: Boolean,
    direct: (String) -> WatchEntry?, entries: () -> Sequence<WatchEntry>
): WatchEntry? = key?.takeIf { it.isNotBlank() }?.let(direct) ?: watchFallback(key, cid, series, entries)

fun watchFallback(key: String?, cid: String?, series: Boolean, entries: () -> Sequence<WatchEntry>): WatchEntry? {
    if (key.isNullOrBlank() || '|' !in key || cid.isNullOrBlank()) return null
    val episode = watchEpisode(key)
    if (episode == null && (series || cid.startsWith("s:"))) return null
    return entries().filter {
        it.cid == cid && it.key.substringBefore('|') != key.substringBefore('|') &&
            (episode == null || watchEpisode(it.key) == episode)
    }.maxByOrNull { it.at }
}

/** Progress may be shared only by versions of the same numbered episode, or versions of a film. */
fun canShareFileProgress(key: String, variant: String, series: Boolean): Boolean {
    if (key == variant) return true
    if ('|' !in key || '|' !in variant || key.substringBefore('|') == variant.substringBefore('|')) return false
    val episode = watchEpisode(key)
    val alternate = watchEpisode(variant)
    return if (series || episode != null || alternate != null) episode != null && episode == alternate else true
}
