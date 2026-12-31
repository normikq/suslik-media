package ru.suslikovanora.media.core

import org.json.JSONObject

data class PosterDetails(
    val cast: String?,
    val country: String?,
    val directors: String?,
    val creators: String?,
    val runtime: Int?,
    val genres: List<String>,
    val version: Int?
) {
    companion object {
        fun parse(json: JSONObject): PosterDetails {
            val genres = json.optJSONArray("genres")
            return PosterDetails(
                json.text("cast"), json.text("country"), json.text("directors"), json.text("creators"),
                json.optInt("runtime").takeIf { it in 1..999 },
                List(genres?.length() ?: 0) { (genres?.opt(it) as? String)?.trim().orEmpty() }.filter(String::isNotEmpty),
                json.optInt("details_version").takeIf { it > 0 }
            )
        }

        private fun JSONObject.text(key: String) = (opt(key) as? String)?.trim()?.takeIf(String::isNotEmpty)
    }
}
