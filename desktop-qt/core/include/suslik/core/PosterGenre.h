#pragma once
#include "Model.h"

namespace suslik::core {

// poster_anim: после времени записи раньше хранились только 0 и 1.
enum class PosterGenre { Other, Animation, Cartoon, Anime };

inline QString posterGenreCode(const QJsonObject &poster) {
    if (!poster.value(QStringLiteral("animation")).toBool()) return QStringLiteral("0");
    const auto lang = poster.value(QStringLiteral("lang")).toString().trimmed().toLower();
    return QStringLiteral("1|") + lang;
}

inline PosterGenre posterGenre(const QString &code) {
    if (code == QLatin1String("1|ja")) return PosterGenre::Anime;
    if (code == QLatin1String("1") || code == QLatin1String("1|")) return PosterGenre::Animation;
    if (code.startsWith(QLatin1String("1|"))) return PosterGenre::Cartoon;
    return PosterGenre::Other;
}

inline PosterGenre itemGenre(const LibraryItem &item, const QHash<QString, PosterGenre> &genres, qint64 magnetId = 0) {
    // Уточнённые запросы (оригинал и год) идут раньше общих.
    auto result = PosterGenre::Other;
    for (const auto &q : item.posterQueries) {
        const auto genre = genres.value(posterCacheKey(q, magnetId));
        if (genre == PosterGenre::Anime || genre == PosterGenre::Cartoon) return genre;
        if (genre == PosterGenre::Animation) result = genre;
    }
    return result;
}

} // namespace suslik::core
