// Перенос android/core/src/test/.../SeriesGroupingTest.kt (SeriesGroupingTest и AiTitleSearchGroupingTest).
#include "TestUtil.h"

#include <QRandomGenerator>

using namespace suslik::core;
using namespace testutil;

namespace {
constexpr qint64 MB = 1024LL * 1024;

Magnet mag(const QString &name, const QList<std::pair<QString, qint64>> &files) {
    Magnet m = magnet(1, name, S("Ready"), 4, 0, 0, {});
    for (qsizetype i = 0; i < files.size(); ++i) {
        m.files << MFile{int(i), afterLastSlash(files[i].first), files[i].first, false, files[i].second, S("https://x/%1").arg(i)};
        m.size += files[i].second;
    }
    return m;
}

LibraryItem one(const Magnet &m) { return prepareItems({m}).first(); }

QList<MFile> seasonFiles(int season, qint64 sizeMb) {
    QList<MFile> out;
    for (int i = 1; i <= 10; ++i)
        out << MFile{i, S("Cyberpunk Edgerunners S0%1E%2.mkv").arg(season).arg(i), S("Season %1/E%2.mkv").arg(season).arg(i), false, sizeMb * MB, std::nullopt};
    return out;
}

LibraryItem single(qint64 id, const QString &name, qint64 sizeMb, const QList<MFile> &files) {
    return one(magnet(id, name, S("Ready"), 4, sizeMb * MB, 0, files));
}

MFile plain(const QString &name, qint64 sizeMb) { return MFile{1, name, name, false, sizeMb * MB, std::nullopt}; }

QList<int> seasonsOf(const Playable &p) {
    QList<int> out;
    for (const auto &s : p.seasons) out << s.season;
    return out;
}

AiTitle acceptedDune() {
    AiTitle a;
    a.base = S("Дюна"); a.model = S("m"); a.at = 1; a.status = S("accepted"); a.kind = S("movie"); a.original = S("Dune"); a.year = 2021;
    return a;
}

Magnet movie(qint64 id, const QString &name, std::optional<AiTitle> ai) {
    Magnet m = magnet(id, name, S("Ready"), 4, 4000 * MB, 0, {MFile{0, name + S(".mkv"), name + S(".mkv"), false, 4000 * MB, S("https://x/%1").arg(id)}});
    m.aiTitle = ai;
    return m;
}

AiTitle ai(const QString &base, std::optional<int> season, const QString &kind) {
    AiTitle a;
    a.base = base; a.season = season; a.model = S("m"); a.at = 1; a.status = S("accepted"); a.kind = kind;
    return a;
}
} // namespace

class SeriesGroupingTest : public QObject {
    Q_OBJECT
private slots:
    void sharedSeasonsKeepTheirOwnVersions() {
        auto pack = single(10, S("Show 1080p"), 20000, seasonFiles(1, 1000) + seasonFiles(2, 1000));
        auto hd = single(20, S("Show 720p"), 5000, seasonFiles(2, 500));
        auto third = single(30, S("Show 720p"), 5000, seasonFiles(3, 500));
        auto special = third.playable.seasons.first();
        special.season = 0;
        third.playable.seasons.prepend(special);
        hd.playable.seasons.first().items.removeFirst();
        const auto all = seriesSeasons({third, hd, pack});
        QCOMPARE(all.size(), 4);
        QCOMPARE(all[0].ids, QList<qint64>{10});
        QCOMPARE(all[1].ids, (QList<qint64>{20, 10}));
        QCOMPARE(all[2].ids, QList<qint64>{30});
        QCOMPARE(all.last().number, 0);
        QVERIFY(!all[1].episodeFor(30, 3));
        QCOMPARE(all[1].episodeFor(20, 3)->episode, 3);
        QCOMPARE(all[1].episodeFor(20, 1)->episode, 2);
    }

    void seasonMarksDoNotSplitTheTitle() {
        const QString a = titleKey(cleanTitle(S("Breaking.Bad.S01.1080p.BluRay")));
        QCOMPARE(a, S("breaking bad"));
        QCOMPARE(titleKey(cleanTitle(S("Breaking Bad Season 2 1080p"))), a);
        QCOMPARE(titleKey(cleanTitle(S("Breaking Bad [1-3 сезон] 1080p"))), a);
        QCOMPARE(titleKey(cleanTitle(S("Breaking Bad Complete 720p"))), a);
    }

    void differentShowsKeepDifferentKeys() { QVERIFY(titleKey(S("Cyberpunk Edgerunners")) != titleKey(S("Cyberpunk 2077"))); }

    void numberedEpisodesAreASeriesNotACollection() {
        QList<std::pair<QString, qint64>> files;
        for (int i = 1; i <= 10; ++i) files << std::pair{S("Show/Show - %1 [1080p].mkv").arg(i, 2, 10, QLatin1Char('0')), 800 * MB};
        const auto p = buildPlayable(mag(S("Show [WEB-DL 1080p]"), files));
        QVERIFY(p.isSeries());
        QCOMPARE(p.seasons.size(), 1);
        QCOMPARE(p.seasons[0].items.size(), 10);
        QCOMPARE(p.seasons[0].items.first().episode, 1);
        QVERIFY(!p.seasons[0].items.first().title);
    }

    void seasonFromTheReleaseNameWhenFilesDoNotSayIt() {
        QCOMPARE(nameSeason(S("Show.S02.1080p")), std::optional<int>(2));
        QCOMPARE(nameSeason(S("Сериал / Сезон: 2 / Серии: 1-10 из 10")), std::optional<int>(2));
        QCOMPARE(nameSeason(S("Сериал (2-й сезон) [2024]")), std::optional<int>(2));
        QVERIFY(!nameSeason(S("Show S01-S03")));
        QVERIFY(!nameSeason(S("Сериал [1-3 сезон]")));
        QVERIFY(!nameSeason(S("Сериал (2 сезона)")));
        QVERIFY(!nameSeason(S("Cyberpunk 2077")));
        QList<std::pair<QString, qint64>> f1, f2, f3;
        for (int i = 1; i <= 3; ++i) {
            f1 << std::pair{S("Show.S02.1080p/Show.E0%1.mkv").arg(i), 800 * MB};
            f2 << std::pair{S("Сериал/Сериал - 0%1 [1080p].mkv").arg(i), 800 * MB};
        }
        for (int i = 1; i <= 2; ++i) f3 << std::pair{S("Show/Show.S01E0%1.mkv").arg(i), 800 * MB};
        const auto ep = buildPlayable(mag(S("Show.S02.1080p"), f1));
        QVERIFY(ep.isSeries());
        QCOMPARE(seasonsOf(ep), (QList<int>{2}));
        const auto num = buildPlayable(mag(S("Сериал (2 сезон) WEB-DL"), f2));
        QVERIFY(num.isSeries());
        QCOMPARE(seasonsOf(num), (QList<int>{2}));
        QCOMPARE(num.seasons[0].items.first().season, 2);
        const auto own = buildPlayable(mag(S("Show S02"), f3)); // свой сезон файлов важнее названия
        QVERIFY(own.isSeries());
        QCOMPARE(seasonsOf(own), (QList<int>{1}));
    }

    void bareSeasonNumberSplitsSeasonsInsideSameGroupWithoutAi() {
        auto bareFiles = [](const QString &prefix, qint64 sizeMb, int count = 10) {
            QList<MFile> out;
            for (int i = 1; i <= count; ++i) {
                const QString fname = S("%1 - %2.mkv").arg(prefix).arg(i, 2, 10, QLatin1Char('0'));
                out << MFile{i, fname, prefix + QLatin1Char('/') + fname, false, sizeMb * MB, std::nullopt};
            }
            return out;
        };
        const auto s2a = single(1, S("Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]"), 26200,
                                bareFiles(S("Cyberpunk Edgerunners 2"), 2620));
        const auto s2b = single(2, S("Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]"), 24800,
                                bareFiles(S("Cyberpunk Edgerunners 2"), 2480));
        const auto s2c = single(3, S("Cyberpunk Edgerunners 2 [WEB-DL 1080p]"), 12300,
                                bareFiles(S("Cyberpunk Edgerunners 2"), 1230));
        const auto s1a = single(4, S("Cyberpunk Edgerunners 4K HEVC AI"), 23000,
                                bareFiles(S("Cyberpunk Edgerunners"), 2300));
        const auto s1b = single(5, S("Cyberpunk - Edgerunners [2022] [WEB-DL] [Dolby Vision] [1080p] [RUS + JAP] [Multi-14]"), 26000,
                                bareFiles(S("Cyberpunk - Edgerunners"), 2600));
        const auto s1c = single(6, S("[Deadmau- RAWS] Cyberpunk.Edgerunners.S01.x264.2022.BDRip.1080p.Deadmauvlad"), 10500,
                                seasonFiles(1, 1050));
        const auto s1d = single(7, S("Cyberpunk.Edgerunners"), 8200,
                                bareFiles(S("Cyberpunk.Edgerunners"), 820));

        // Имитация общего TMDB-постера без принятого AI-ответа (как на скриншотах 1–2)
        const auto posterOf = [](const LibraryItem &) -> std::optional<QString> { return S("/api/poster/img/w500/cp.jpg"); };
        const auto [shown, versionsMap] = groupVersions({s2a, s2b, s2c, s1a, s1b, s1c, s1d}, posterOf);
        QCOMPARE(shown.size(), 1);
        QCOMPARE(seasonsOf(shown.first().playable), (QList<int>{2}));
        QCOMPARE(shown.first().playable.seasons.first().items.first().episode, 1);
        QCOMPARE(shown.first().playable.seasons.first().items.last().episode, 10);
        QVERIFY(versionsMap.contains(shown.first().m.id));
        const auto versions = versionsMap.value(shown.first().m.id);
        QCOMPARE(versions.size(), 7);
        for (const auto &v : versions) {
            QVERIFY(v.playable.isSeries());
            QCOMPARE(v.playable.seasons.size(), 1);
            QCOMPARE(v.playable.seasons.first().items.size(), 10);
            QCOMPARE(v.playable.seasons.first().items.first().episode, 1);
            QCOMPARE(v.playable.seasons.first().items.last().episode, 10);
        }
        const auto all = seriesSeasons(versions);
        QCOMPARE(all.size(), 2);
        QCOMPARE(all[0].number, 1);
        QCOMPARE(all[0].ids.size(), 4);
        QCOMPARE(all[1].number, 2);
        QCOMPARE(all[1].ids.size(), 3);
        const auto sections = versionSections(versions);
        QCOMPARE(sections.size(), 2);
        QCOMPARE(sections[0].title.value(), S("Сезон 1"));
        QCOMPARE(sections[0].items.size(), 4);
        QCOMPARE(sections[1].title.value(), S("Сезон 2"));
        QCOMPARE(sections[1].items.size(), 3);

        // Одиночный релиз без авторитетной опоры остаётся в сезоне 1
        Magnet standaloneNoMeta = magnet(98, S("Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]"), S("Ready"), 4, 26200 * MB, 0,
                                         bareFiles(S("Cyberpunk Edgerunners 2"), 2620));
        QCOMPARE(seasonsOf(buildPlayable(standaloneNoMeta)), (QList<int>{1}));

        // Одиночный релиз с авторитетной meta.original (TMDB) также определяет сезон 2
        Magnet standalone = standaloneNoMeta;
        standalone.id = 99;
        standalone.meta.title = S("Киберпанк: Бегущие по краю");
        standalone.meta.original = S("Cyberpunk: Edgerunners");
        standalone.meta.kind = S("series");
        standalone.meta.source = S("tmdb");
        QCOMPARE(seasonsOf(buildPlayable(standalone)), (QList<int>{2}));

        // Файлы с явным сезоном S01/Season 1/1x01 не переопределяются голым числом в имени раздачи
        Magnet explicitFiles = standalone;
        explicitFiles.files = seasonFiles(1, 1000);
        QCOMPARE(seasonsOf(buildPlayable(explicitFiles)), (QList<int>{1}));
        Magnet nxFiles = standalone;
        nxFiles.files.clear();
        for (int i = 1; i <= 3; ++i)
            nxFiles.files << MFile{i, S("Show 1x0%1.mkv").arg(i), S("Show/Show 1x0%1.mkv").arg(i), false, 800 * MB, std::nullopt};
        QCOMPARE(seasonsOf(buildPlayable(nxFiles)), (QList<int>{1}));

        // Принятый AI-ответ с season = 1 блокирует вывод сезона 2 по голой цифре
        Magnet aiLocked = standalone;
        aiLocked.aiTitle = ai(S("Cyberpunk: Edgerunners"), 1, S("series"));
        QCOMPARE(seasonsOf(buildPlayable(aiLocked)), (QList<int>{1}));
    }

    void bareSeasonAndNameSeasonRejectFalsePositivesAndSupportKinozal() {
        auto filesOf = [](int count = 5) {
            QList<MFile> out;
            for (int i = 1; i <= count; ++i)
                out << MFile{i, S("ep - %1.mkv").arg(i, 2, 10, QLatin1Char('0')), S("ep - %1.mkv").arg(i, 2, 10, QLatin1Char('0')), false, 800 * MB, std::nullopt};
            return out;
        };
        const auto sharedPoster = [](const LibraryItem &) -> std::optional<QString> { return S("/p"); };
        auto seasonInGroup = [&](const QList<LibraryItem> &group, qint64 targetId) -> QList<int> {
            const auto [shown, vmap] = groupVersions(group, sharedPoster);
            Q_ASSERT(!shown.isEmpty());
            const qint64 rootId = shown.first().m.id;
            Q_ASSERT(vmap.contains(rootId));
            for (const auto &v : vmap.value(rootId))
                if (v.m.id == targetId) return seasonsOf(v.playable);
            Q_ASSERT(false);
            return {};
        };

        // 1. Таблица nameSeason: Kinozal, пробелы Unicode, одиночные сезоны и диапазоны
        QCOMPARE(nameSeason(QStringLiteral("Show (2\u00a0сезон) [2024]")), std::optional<int>(2));
        QCOMPARE(nameSeason(S("Show (4 сезон: 1-10 серии из 10)")), std::optional<int>(4));
        QCOMPARE(nameSeason(S("Show (2 сезон: 5 серия)")), std::optional<int>(2));
        QCOMPARE(nameSeason(S("Show (1-й сезон: 1-10)")), std::optional<int>(1));
        QCOMPARE(nameSeason(QStringLiteral("Show (2 сезон\u00a0: 1-10)")), std::optional<int>(2));
        QCOMPARE(nameSeason(S("Король Талсы (4 сезон: 1-10 серии из 10) / Tulsa King / 2026")), std::optional<int>(4));
        QCOMPARE(nameSeason(S("Невеста (3 сезон: 1-226 серии из 226) / Gelin / 2025-2026")), std::optional<int>(3));
        QVERIFY(!nameSeason(S("Show (1-2 сезоны: 1-10)")));
        QVERIFY(!nameSeason(S("Show (Сезон: 1-2)")));
        QVERIFY(!nameSeason(QStringLiteral("Show (Сезон\u00a0: 1-2)")));
        QVERIFY(!nameSeason(S("Show / Сезон: 2-3 / Серии: 1-52")));
        QVERIFY(!nameSeason(S("Невеста (1-2 сезоны: 1-319 серии из 319) / Gelin / 2024-2025")));
        QVERIFY(!nameSeason(S("Стражи Вселенной / Сезон: 2-3 / Серии: 1-52 из 52")));
        QVERIFY(!nameSeason(S("Праздники (0-4 сезоны: 1-76 серии из 76) / 2023-2026")));

        // 2. Дробные техтеги, аудио, кодеки и пробелы Unicode (NBSP / EM SPACE)
        const auto baseShow = single(10, S("Show [1080p]"), 4000, filesOf());
        Magnet fracAuth = magnet(11, S("Show 12.5Mbps"), S("Ready"), 4, 4000 * MB, 0, filesOf());
        fracAuth.meta.title = S("Show");
        fracAuth.meta.source = S("tmdb");
        QCOMPARE(seasonsOf(buildPlayable(fracAuth)), (QList<int>{1}));
        QCOMPARE(seasonInGroup({baseShow, one(fracAuth)}, 11), (QList<int>{1}));

        const QList<std::pair<QString, int>> bareCases{
            {S("Show 12,5Mbps"), 1},
            {S("Show 2 5.1"), 2},
            {S("Show 2 7.1"), 2},
            {S("Show 2 AV1 10Mbps"), 2},
            {S("Show 2 12.5Mbps"), 2},
            {S("Show.2.H.265.7.1.1080p"), 2},
            {S("Cyberpunk.Edgerunners.2.1080p"), 2},
            {S("Show 2 4K"), 2},
            {S("Show 2 HEVC"), 2},
            {S("Show 2 HDR10+"), 2},
            {S("Show 2 DV"), 2},
            {S("Show 2 REMUX"), 2},
            {S("Show 2 10bit"), 2},
            {S("Show 2 8-bit"), 2},
            {S("Show 2 x264"), 2},
            {S("Show 2 2024"), 2},
            {S("Show 2 (2024)"), 2},
            {S("Show 2 [1080p WEB-DL]"), 2},
            {QStringLiteral("Show\u00a02"), 2},
            {QStringLiteral("Show\u20032"), 2},
            {S("Show 2 - Something"), 1},
            {S("Show 2: Subtitle"), 1},
            {S("Show 2 (Subtitle)"), 1},
            {S("Show Part 2 [1080p]"), 1},
            {S("Show Cour 2"), 1},
            {S("Show Vol. 2"), 1},
            {S("Show Часть 2"), 1},
            {S("Show 4K 2K 8K 10bit H.265 x264 AV1 5.1 7.1 60fps 10Mbps HDR10+ 2022"), 1},
            {S("Cyberpunk 2077"), 1},
            {S("24"), 1},
            {S("3 Body Problem"), 1},
        };
        const auto edgerunnersBase = single(12, S("Cyberpunk.Edgerunners"), 4000, filesOf());
        for (int idx = 0; idx < bareCases.size(); ++idx) {
            const auto &[name, expected] = bareCases[idx];
            const qint64 id = 100 + idx;
            const auto item = single(id, name, 4000, filesOf());
            const auto &ref = name.startsWith(S("Cyberpunk.Edgerunners")) ? edgerunnersBase : baseShow;
            QCOMPARE(seasonInGroup({ref, item}, id), (QList<int>{expected}));
        }

        // Final Season Part 2 рядом с Final Season сохраняет сезон 1
        QCOMPARE(seasonInGroup({single(150, S("Final Season"), 4000, filesOf()),
                                single(151, S("Final Season Part 2"), 4000, filesOf())}, 151), (QList<int>{1}));

        // Babylon 5.2 рядом с Babylon 5 сохраняет сезон 1
        const auto babylonBase = single(160, S("Babylon 5"), 4000, filesOf());
        QCOMPARE(seasonInGroup({babylonBase, single(161, S("Babylon 5.2"), 4000, filesOf())}, 161), (QList<int>{1}));

        // 3. Самостоятельные сериалы: разные tmdb:tv:* ID и авторитетные полные названия
        Magnet show1 = magnet(201, S("Show (2019)"), S("Ready"), 4, 4000 * MB, 0, filesOf());
        show1.tid = S("tmdb:tv:11");
        show1.meta.title = S("Show");
        show1.meta.original = S("Show");
        show1.meta.source = S("tmdb");
        Magnet show2 = magnet(202, S("Show 2 (2024)"), S("Ready"), 4, 4000 * MB, 0, filesOf());
        show2.tid = S("tmdb:tv:22");
        show2.meta.title = S("Show 2");
        show2.meta.original = S("Show 2");
        show2.meta.source = S("tmdb");
        QCOMPARE(seasonInGroup({one(show1), one(show2)}, 202), (QList<int>{1}));

        // Даже без tid авторитетное название Show 2 блокирует перенумерацию по соседу Show
        Magnet show2NoTid = show2;
        show2NoTid.id = 203;
        show2NoTid.tid.clear();
        QCOMPARE(seasonInGroup({baseShow, one(show2NoTid)}, 203), (QList<int>{1}));

        // Локализованное название с цифрой, но авторитетный оригинал подтверждает базу Cyberpunk: Edgerunners
        Magnet cp2Loc = magnet(204, S("Cyberpunk Edgerunners 2 [2160p]"), S("Ready"), 4, 4000 * MB, 0, filesOf());
        cp2Loc.meta.title = S("Киберпанк: Бегущие по краю 2");
        cp2Loc.meta.original = S("Cyberpunk: Edgerunners");
        cp2Loc.meta.source = S("tmdb");
        QCOMPARE(seasonInGroup({edgerunnersBase, one(cp2Loc)}, 204), (QList<int>{2}));

        // Babylon 5 с авторитетным оригиналом Babylon 5 рядом с Babylon
        Magnet babylon5 = magnet(205, S("Babylon 5 [1080p]"), S("Ready"), 4, 4000 * MB, 0, filesOf());
        babylon5.meta.title = S("Вавилон 5");
        babylon5.meta.original = S("Babylon 5");
        babylon5.meta.source = S("tmdb");
        QCOMPARE(seasonInGroup({single(206, S("Babylon"), 4000, filesOf()), one(babylon5)}, 205), (QList<int>{1}));

        // Show 2 рядом только с Show 3, Show 1 или копией Show 2 сохраняет сезон 1
        QCOMPARE(seasonInGroup({single(210, S("Show 3"), 4000, filesOf()), single(211, S("Show 2"), 4000, filesOf())}, 211), (QList<int>{1}));
        QCOMPARE(seasonInGroup({single(212, S("Show 1"), 4000, filesOf()), single(213, S("Show 2"), 4000, filesOf())}, 213), (QList<int>{1}));
        QCOMPARE(seasonInGroup({single(214, S("Show 2 [1080p]"), 4000, filesOf()), single(215, S("Show 2 [WEB-DL]"), 4000, filesOf())}, 215), (QList<int>{1}));

        // Show 2 [1080p] рядом с Show S01 [1080p] получает сезон 2
        QCOMPARE(seasonInGroup({single(220, S("Show S01 [1080p]"), 4000, filesOf()),
                                single(221, S("Show 2 [1080p]"), 4000, filesOf())}, 221), (QList<int>{2}));

        // Show 2 [1080p] рядом только с Show [Deadmau- RAWS] сохраняет сезон 1 (тег группы остаётся в cleanTitle)
        QCOMPARE(seasonInGroup({single(222, S("Show [Deadmau- RAWS]"), 4000, filesOf()),
                                single(223, S("Show 2 [1080p]"), 4000, filesOf())}, 223), (QList<int>{1}));
    }

    void watchedSeasonIsTheOneHoldingTheFile() {
        QList<std::pair<QString, qint64>> files;
        for (int s = 1; s <= 2; ++s)
            for (int e = 1; e <= 3; ++e) files << std::pair{S("Show/Season %1/E0%2.mkv").arg(s).arg(e), 800 * MB};
        const LibraryItem show = one(mag(S("Show"), files));
        QCOMPARE(watchedSeason(show, S("Show/Season 2/E02.mkv"))->season, 2);
        QCOMPARE(watchedSeason(show, S("Show/Season 2/E02.mkv"))->items.size(), 3);
        QVERIFY(!watchedSeason(show, S("Show/none.mkv")));
        const LibraryItem trilogy = one(mag(S("Trilogy"), {{S("Film 1 (1999).mkv"), 4000 * MB}, {S("Film 2 (2003).mkv"), 4200 * MB}}));
        QVERIFY(!watchedSeason(trilogy, S("Film 1 (1999).mkv")));
    }

    void trilogyStaysACollection() {
        const auto p = buildPlayable(mag(S("Trilogy"), {{S("Film 1 (1999).mkv"), 4000 * MB}, {S("Film 2 (2003).mkv"), 4200 * MB}, {S("Film 3 (2003).mkv"), 4100 * MB}}));
        QVERIFY(p.isSeries());
        QCOMPARE(p.seasons[0].items.first().title.value(), S("Film 1"));
    }

    void versionsSortBySeasonChronologicallyAndQualityAndSize() {
        const auto s2Large = single(1, S("Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]"), 26200, seasonFiles(2, 2620));
        const auto s1Large = single(2, S("Cyberpunk - Edgerunners [2022] [WEB-DL] [Dolby Vision] [1080p] [RU...]"), 26000, seasonFiles(1, 2600));
        const auto s2Small = single(3, S("Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]"), 24800, seasonFiles(2, 2480));
        const auto s1Small = single(4, S("[Deadmau- RAWS] Cyberpunk.Edgerunners.S01.x264.2022.BDRip.1080..."), 16200, seasonFiles(1, 1620));
        const QList<LibraryItem> unsorted{s2Large, s1Large, s2Small, s1Small};
        QCOMPARE(ids(sortVersions(unsorted)), (QList<qint64>{2, 4, 1, 3}));
        const auto sections = versionSections(unsorted);
        QCOMPARE(sections.size(), 2);
        QCOMPARE(sections[0].title.value(), S("Сезон 1"));
        QCOMPARE(ids(sections[0].items), (QList<qint64>{2, 4}));
        QCOMPARE(sections[1].title.value(), S("Сезон 2"));
        QCOMPARE(ids(sections[1].items), (QList<qint64>{1, 3}));
    }

    void movieTrilogySortsByYearAndPart() {
        const auto part3 = single(3, S("The Return of the King (2003) 4K Remux"), 45000, {plain(S("The Return of the King (2003).mkv"), 45000)});
        const auto part1Hd = single(1, S("The Fellowship of the Ring (2001) 1080p"), 15000, {plain(S("The Fellowship of the Ring (2001).mkv"), 15000)});
        const auto part2 = single(2, S("The Two Towers (2002) 4K Remux"), 40000, {plain(S("The Two Towers (2002).mkv"), 40000)});
        const auto part1Uhd = single(4, S("The Fellowship of the Ring (2001) 4K Remux"), 42000, {plain(S("The Fellowship of the Ring (2001).mkv"), 42000)});
        const QList<LibraryItem> unsorted{part3, part1Hd, part2, part1Uhd};
        QCOMPARE(ids(sortVersions(unsorted)), (QList<qint64>{4, 1, 2, 3}));
        const auto sections = versionSections(unsorted);
        QCOMPARE(sections.size(), 3);
        QCOMPARE(sections[0].title.value(), S("2001 год"));
        QCOMPARE(ids(sections[0].items), (QList<qint64>{4, 1}));
        QCOMPARE(sections[1].title.value(), S("2002 год"));
        QCOMPARE(ids(sections[1].items), (QList<qint64>{2}));
        QCOMPARE(sections[2].title.value(), S("2003 год"));
        QCOMPARE(ids(sections[2].items), (QList<qint64>{3}));
    }

    void singleSeasonOrMovieHasNullSectionTitle() {
        const auto v1 = single(1, S("Inception (2010) 1080p"), 10000, {plain(S("Inception.mkv"), 10000)});
        const auto v2 = single(2, S("Inception (2010) 4K"), 30000, {plain(S("Inception.mkv"), 30000)});
        const auto sections = versionSections({v1, v2});
        QCOMPARE(sections.size(), 1);
        QVERIFY(!sections.first().title);
        QCOMPARE(ids(sections.first().items), (QList<qint64>{2, 1}));
    }

    // ---- AiTitleSearchGroupingTest ----

    void searchSeesTheAcceptedTitleOnly() {
        const LibraryItem item = one(movie(1, S("Sousou.no.Frieren"), acceptedDune()));
        QVERIFY(item.searchText.contains(S("дюна")));
        QVERIFY(item.searchText.contains(S("dune")));
        AiTitle sug = acceptedDune();
        sug.status = S("suggested");
        const LibraryItem suggested = one(movie(1, S("Sousou.no.Frieren"), sug));
        QVERIFY(!suggested.searchText.contains(S("дюна")));
        QVERIFY(suggested.withAiTitle(acceptedDune()).searchText.contains(S("дюна")));
    }

    void aiYearJoinsReleasesWithoutYearInName() {
        const auto items = prepareItems({movie(1, S("Dune.2021.1080p"), acceptedDune()), movie(2, S("Dune.BDRip"), acceptedDune())});
        const auto [shown, versions] = groupVersions(items);
        QCOMPARE(shown.size(), 1);
        QCOMPARE(versions.value(1).size(), 2);
    }

    void russianOnlyCollectionWordsWork() {
        const Magnet lotr = mag(S("Властелин колец: Трилогия (2001-2003)"), {{S("LOTR/Братство кольца (2001).mkv"), 4000 * MB},
                                                                              {S("LOTR/Две крепости (2002).mkv"), 4000 * MB},
                                                                              {S("LOTR/Возвращение короля (2003).mkv"), 4000 * MB}});
        const LibraryItem item = one(lotr);
        QVERIFY(isCollection(item.playable, &item.m));
        QVERIFY(collectionKind(3, lotr.name) == CollectionKind::Trilogy);
        QVERIFY(collectionKind(3, S("Дилогия + бонус")) == CollectionKind::Dilogy);
        QVERIFY(collectionKind(8, S("Гарри Поттер: Коллекция 8 фильмов")) == CollectionKind::Collection);
        QCOMPARE(versionLine(item, false), S("Кинотрилогия • 3 фильма"));
        const Playable serial = Playable::series({Season{1, {Episode{1, 1, lotr.files[0], std::nullopt}, Episode{1, 2, lotr.files[1], std::nullopt}}}});
        auto renamed = [&](const QString &n) { Magnet m = lotr; m.name = n; return m; };
        const Magnet a = renamed(S("Пила все части")), b = renamed(S("Матрица 3 в 1")), c = renamed(S("Шоу: трилогия, 2 сезон"));
        QVERIFY(isCollection(serial, &a));
        QVERIFY(isCollection(serial, &b));
        QVERIFY(!isCollection(serial, &c));
    }

    void aShowCalledSagaOrCollectionStaysAShow() {
        QList<std::pair<QString, qint64>> files;
        for (int i = 1; i <= 24; ++i) files << std::pair{S("Vinland/Vinland Saga - %1 [1080p].mkv").arg(i, 2, 10, QLatin1Char('0')), 800 * MB};
        for (const QString &name : {S("Сага о Винланде / Vinland Saga [1080p]"), S("Cowboy Bebop Complete Collection [BD 1080p]")}) {
            const Magnet m = mag(name, files);
            const auto p = buildPlayable(m);
            QVERIFY2(p.isSeries(), qPrintable(name));
            QCOMPARE(p.seasons.size(), 1);
            QCOMPARE(p.seasons[0].items.size(), 24);
            QVERIFY(!p.seasons[0].items.first().title);
            QVERIFY(!isCollection(p, &m));
        }
        QList<std::pair<QString, qint64>> mi;
        for (int i = 0; i < 6; ++i) mi << std::pair{S("MI/Mission %1 (%2).mkv").arg(i + 1).arg(1996 + i * 4), 4000 * MB};
        const auto p = buildPlayable(mag(S("Миссия невыполнима: коллекция"), mi));
        QVERIFY(p.isSeries());
        QVERIFY(p.seasons[0].items.first().title);
    }

    void acceptedAiKindDecidesWhetherItIsACollection() {
        const Magnet m = mag(S("Властелин колец: Трилогия"), {{S("A (2001).mkv"), 4000 * MB}, {S("B (2002).mkv"), 4000 * MB}});
        const Playable series = Playable::series({Season{1, {Episode{1, 1, m.files[0], std::nullopt}, Episode{1, 2, m.files[1], std::nullopt}}}});
        QVERIFY(isCollection(series, &m));
        Magnet asSeries = m;
        asSeries.aiTitle = ai(S("Шоу"), 1, S("series"));
        QVERIFY(!isCollection(series, &asSeries));
        Magnet asCollection = m;
        asCollection.name = S("Шоу");
        asCollection.aiTitle = ai(S("Шоу"), std::nullopt, S("collection"));
        QVERIFY(isCollection(series, &asCollection));
    }

    void romanNumeralsElsewhereAreNotParts() {
        QVERIFY(!itemPart(one(mag(S("X-Men (2000) 1080p"), {{S("X-Men.2000.mkv"), 4000 * MB}}))));
        QCOMPARE(itemPart(one(mag(S("Дюна: Часть II (2024)"), {{S("Dune2.mkv"), 4000 * MB}}))), std::optional<int>(2));
        QVERIFY(!itemPart(one(mag(S("8 фильмов"), {{S("a.mkv"), MB}}))));
        LibraryItem second = one(mag(S("Тачки 2 (2011)"), {{S("Cars2.mkv"), 4000 * MB}}));
        second.baseTitle = S("Тачки");
        QCOMPARE(itemPart(second), std::optional<int>(2));
    }

    void sortingManyMixedVersionsKeepsATotalOrder() {
        const QStringList names{S("Film Part 2"), S("Film (2000)"), S("Film Part 1 (2005)"), S("Film"), S("Film Part 3 (1999)"), S("Film (2010) 4K")};
        QList<LibraryItem> items;
        for (int i = 0; i < 64; ++i) {
            Magnet m = mag(names[i % names.size()], {{S("f%1.mkv").arg(i), (1000LL + (i * 37) % 11) * MB}});
            m.id = i;
            items << one(m);
        }
        QRandomGenerator rng(7);
        for (qsizetype i = items.size() - 1; i > 0; --i) items.swapItemsAt(i, rng.bounded(int(i + 1)));
        const auto sorted = sortVersions(items);
        QCOMPARE(sorted.size(), 64);
        QList<LibraryItem> reversed(sorted.rbegin(), sorted.rend());
        QCOMPARE(ids(sortVersions(reversed)), ids(sorted));
        QCOMPARE(itemPart(sorted.first()), std::optional<int>(1));
    }

    void collectionsGroupByTitleAndEditionNeverBySharedPosterOrSeries() {
        auto mkCol = [](qint64 id, const QString &name, const QString &base, const QString &edition = {}) {
            Magnet m = mag(name, {{S("Film A (2008).mkv"), 2000 * MB}, {S("Film B (2010).mkv"), 2000 * MB}});
            m.id = id;
            AiTitle a = ai(base, std::nullopt, S("collection"));
            if (!edition.isEmpty()) a.edition = edition;
            m.aiTitle = a;
            return one(m);
        };
        const auto colA = mkCol(1, S("Alpha Collection 1080p"), S("Alpha Collection"));
        const auto colA4k = mkCol(2, S("Alpha Collection 2160p"), S("Alpha Collection"));
        const auto colB = mkCol(3, S("Beta Collection 1080p"), S("Beta Collection"));
        const auto colAExt = mkCol(4, S("Alpha Collection Extended"), S("Alpha Collection"), S("extended"));
        const auto seriesA = single(5, S("Alpha Collection S01"), 4000, seasonFiles(1, 400));
        const PosterOf shared = [](const LibraryItem &) -> std::optional<QString> { return S("/api/poster/img/w500/shared.jpg"); };

        const auto [shown, versions] = groupVersions({colA, colA4k, colB, colAExt, seriesA}, shared);
        QCOMPARE(ids(shown), (QList<qint64>{1, 3, 4, 5}));
        QCOMPARE(ids(versions.value(1)), (QList<qint64>{2, 1}));
    }
};

QTEST_APPLESS_MAIN(SeriesGroupingTest)
#include "SeriesGroupingTest.moc"
