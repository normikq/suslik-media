package ru.suslikovanora.media.library

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import ru.suslikovanora.media.core.LibraryItem
import ru.suslikovanora.media.core.PosterGenre
import ru.suslikovanora.media.core.itemGenre
import ru.suslikovanora.media.core.posterCacheKey
import ru.suslikovanora.media.core.posterGenre

/**
 * Жанр анимации и язык оригинала из /api/poster. Заполняется из кэша и ответов сервера.
 */
object Animation {
    private val genres = mutableStateMapOf<String, PosterGenre>()
    /** Меняется при обновлении категорий, чтобы пересчитать фильтр и счётчики. */
    var version by mutableStateOf(0)

    fun record(key: String, code: String, bump: Boolean = true): Boolean {
        val genre = posterGenre(code)
        if (genres[key] == genre) return false
        genres[key] = genre
        if (bump) version++
        return true
    }

    fun of(item: LibraryItem): PosterGenre = itemGenre(item) { genres[posterCacheKey(it, item.m)] }
}
