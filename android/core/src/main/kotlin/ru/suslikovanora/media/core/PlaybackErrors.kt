package ru.suslikovanora.media.core

private val urls = Regex("""(?i)(?:https?:(?:\\?/){2}|https?%3a%2f%2f|(?<![:/])//)[^\s<>"']+""")
private val secrets = Regex("""(?i)(\b[\w-]*(?:sig(?:nature)?|token)\b["']?\s*(?:[:=]|%3d)\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}\]"']+)""")

fun playbackError(stage: String, code: Int?, message: String?): String {
    val safe = secrets.replace(urls.replace(message.orEmpty(), "[URL]")) { it.groupValues[1] + "[скрыто]" }
        .replace(Regex("""[\p{Cntrl}]+"""), " ").take(300)
    return "[playback] $stage${code?.let { " HTTP $it" }.orEmpty()}: ${safe.ifBlank { "unknown error" }}"
}
