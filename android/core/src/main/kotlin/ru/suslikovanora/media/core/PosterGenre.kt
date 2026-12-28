package ru.suslikovanora.media.core

import java.util.Locale

enum class PosterGenre { Other, Animation, Cartoon, Anime }

fun posterGenreCode(animation: Boolean, language: String?) =
    if (animation) "1|" + language.orEmpty().trim().lowercase(Locale.ROOT) else "0"

fun posterGenre(code: String): PosterGenre = when {
    code == "1|ja" -> PosterGenre.Anime
    code == "1" || code == "1|" -> PosterGenre.Animation
    code.startsWith("1|") -> PosterGenre.Cartoon
    else -> PosterGenre.Other
}

fun itemGenre(item: LibraryItem, genreOf: (String) -> PosterGenre?): PosterGenre {
    var result = PosterGenre.Other
    for (query in item.posterQueries) {
        when (val genre = genreOf(query.lowercase(Locale.ROOT))) {
            PosterGenre.Anime, PosterGenre.Cartoon -> return genre
            PosterGenre.Animation -> result = genre
            else -> Unit
        }
    }
    return result
}

private val animeMarkers = listOf("anime", "аниме", "[horriblesubs]", "[erai-raws]", "[subsplease]", "[judas]", "[anilibria]", "anilibria")

fun isAnime(item: LibraryItem, genre: PosterGenre): Boolean = when (genre) {
    PosterGenre.Anime -> true
    PosterGenre.Cartoon -> false
    else -> {
        val text = (item.m.name + " " + item.baseTitle).lowercase(Locale.ROOT)
        animeMarkers.any { it in text }
    }
}
