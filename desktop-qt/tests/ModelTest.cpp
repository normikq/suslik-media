// Перенос android/core/src/test/.../ModelTest.kt.
#include "TestUtil.h"
#include "suslik/core/PosterGenre.h"
#include <QElapsedTimer>
#include <QJsonArray>

using namespace suslik::core;
using namespace testutil;

class ModelTest : public QObject {
    Q_OBJECT

    static QJsonObject aiLibrary(const QString &status) {
        QByteArray text = "{\n"
"          \"aiTitleReadyAt\": 1700000000000,\n"
"          \"magnets\": [\n"
"            { \"id\": 1, \"name\": \"Тачки 2 (2011) BDRip\", \"statusCode\": 4,\n"
"              \"files\": [ { \"name\": \"Cars.2.mkv\", \"path\": \"Cars.2.mkv\", \"type\": \"file\", \"size\": 4000, \"sourceLink\": \"https://host/1\" } ] },\n"
"            { \"id\": 2, \"name\": \"Cars.Two.2011.720p\", \"statusCode\": 4, \"canAiTitle\": true,\n"
"              \"aiTitle\": { \"base\": \" Тачки 2 \", \"season\": null, \"source\": \"ai\", \"model\": \"gemini-3.5-flash-lite\", \"at\": 5, \"status\": \"STATUS\" },\n"
"              \"files\": [ { \"name\": \"Cars2.mkv\", \"path\": \"Cars2.mkv\", \"type\": \"file\", \"size\": 2000, \"sourceLink\": \"https://host/2\" } ] }\n"
"          ]\n"
"        }";
        return json(text.replace("STATUS", status.toUtf8()));
    }

    static MFile aiFile(int i, const QString &path, qint64 mb) {
        return MFile{i, afterLastSlash(path), path, false, mb * 1024 * 1024, S("https://host/%1").arg(i)};
    }

    static Magnet aiMagnet(const QList<MFile> &files, std::optional<QString> kind, std::optional<int> season, const QString &status = S("accepted")) {
        Magnet m = magnet(1, S("Show"), S("Ready"), 4, 0, 0, files);
        AiTitle ai;
        ai.base = S("Show"); ai.season = season; ai.model = S("m"); ai.at = 1; ai.status = status; ai.kind = kind;
        m.aiTitle = ai;
        return m;
    }

    static std::optional<QString> firstTitle(const Playable &p) { return p.seasons.value(0).items.value(0).title; }


    static void checkReleaseQueries(const QString &name, const QStringList &expected) {
        const auto release = magnet(1, name, S("Ready"), 4, 0, 0, {});
        auto queries = prepareItems({release}).first().posterQueries;
        auto sorted = expected;
        queries.sort();
        sorted.sort();
        QCOMPARE(queries, sorted);
    }

private slots:
    void posterGenreRequiresAnimationAndOriginalLanguage() {
        const auto classify = [](bool animated, const QString &lang) {
            return posterGenre(posterGenreCode({{S("animation"), animated}, {S("lang"), lang}}));
        };
        QCOMPARE(classify(true, S("ja")), PosterGenre::Anime);
        QCOMPARE(classify(true, S("en")), PosterGenre::Cartoon);
        QCOMPARE(classify(false, S("ja")), PosterGenre::Other);
        QCOMPARE(classify(true, {}), PosterGenre::Animation);
        QCOMPARE(posterGenre(S("1")), PosterGenre::Animation);
        QCOMPARE(posterGenre(S("0")), PosterGenre::Other);
    }

    void posterGenrePrefersSpecificQueryWithLanguage() {
        LibraryItem item;
        item.posterQueries = {S("Title (2024)"), S("Title")};
        QHash<QString, PosterGenre> genres{{S("title"), PosterGenre::Anime}};
        QCOMPARE(itemGenre(item, genres), PosterGenre::Anime);
        genres.insert(S("title (2024)"), PosterGenre::Animation);
        QCOMPARE(itemGenre(item, genres), PosterGenre::Anime);
        genres.insert(S("title (2024)"), PosterGenre::Cartoon);
        QCOMPARE(itemGenre(item, genres), PosterGenre::Cartoon);
    }

    // 1. parseLibrary и Magnet
    void parseLibraryEmptyOrInvalidJson() {
        QVERIFY(parseLibrary(QJsonObject()).isEmpty());
        QVERIFY(parseLibrary(json("{\"magnets\": []}")).isEmpty());
        QVERIFY(parseLibrary(json("{\"magnets\": \"not-an-array\"}")).isEmpty());
    }

    void parseLibraryValidMagnetsAndFiles() {
        const auto list = parseLibrary(json("{\n"
"          \"magnets\": [\n"
"            { \"id\": 101, \"name\": \"Interstellar.2014.1080p\", \"status\": \"Downloading\", \"statusCode\": 2, \"size\": 10000000, \"downloaded\": 5000000,\n"
"              \"canRemove\": false, \"favorite\": true, \"mine\": true,\n"
"              \"files\": [\n"
"                { \"name\": \"Interstellar.mkv\", \"path\": \"Interstellar/Interstellar.mkv\", \"type\": \"file\", \"size\": 9500000, \"sourceLink\": \"https://alldebrid.com/f/xyz\" },\n"
"                { \"name\": \"Subs\", \"path\": \"Interstellar/Subs\", \"type\": \"folder\", \"size\": 0, \"sourceLink\": \"\" },\n"
"                { \"name\": \"insecure.srt\", \"path\": \"Interstellar/Subs/insecure.srt\", \"type\": \"file\", \"size\": 5000, \"sourceLink\": \"http://insecure.test/file.srt\" }\n"
"              ] },\n"
"            { \"id\": 102, \"name\": \"\", \"status\": \"\", \"statusCode\": 4 }\n"
"          ]\n"
"        }"));
        QCOMPARE(list.size(), 2);
        const Magnet &m1 = list[0];
        QCOMPARE(m1.id, 101);
        QCOMPARE(m1.name, S("Interstellar.2014.1080p"));
        QCOMPARE(m1.status, S("Downloading"));
        QCOMPARE(m1.statusCode, 2);
        QCOMPARE(m1.size, 10000000);
        QCOMPARE(m1.downloaded, 5000000);
        QVERIFY(!m1.canRemove);
        QVERIFY(m1.favorite);
        QVERIFY(m1.mine);
        QVERIFY(!m1.ready());
        QVERIFY(m1.downloading());
        QVERIFY(!m1.failed());
        QVERIFY(qAbs(m1.progress() - 0.5f) < 0.0001f);
        QCOMPARE(m1.files.size(), 3);
        QCOMPARE(m1.files[0].index, 0);
        QCOMPARE(m1.files[0].name, S("Interstellar.mkv"));
        QCOMPARE(m1.files[0].path, S("Interstellar/Interstellar.mkv"));
        QVERIFY(!m1.files[0].isFolder);
        QCOMPARE(m1.files[0].link.value(), S("https://alldebrid.com/f/xyz"));
        QVERIFY(m1.files[1].isFolder);
        QVERIFY(!m1.files[1].link);
        QVERIFY(!m1.files[2].link); // http — не принимается
        const Magnet &m2 = list[1];
        QCOMPARE(m2.name, S("Magnet 102"));
        QVERIFY(m2.ready());
        QVERIFY(!m2.downloading());
        QCOMPARE(m2.progress(), 0.f);
        QVERIFY(m2.canRemove);
        QVERIFY(!m2.favorite);
        QVERIFY(!m2.mine);
    }

    void magnetStatesAndProgress() {
        const Magnet ready = magnet(1, S("Ready"), S("Ready"), 4, 100, 100, {});
        QVERIFY(ready.ready() && !ready.downloading() && !ready.failed());
        QCOMPARE(ready.progress(), 1.f);
        const Magnet failed = magnet(2, S("Failed"), S("Error"), 5, 100, 10, {});
        QVERIFY(!failed.ready() && !failed.downloading() && failed.failed());
        QCOMPARE(magnet(3, S("Zero"), S("Init"), 1, 0, 0, {}).progress(), 0.f);
        QCOMPARE(magnet(4, S("Over"), S("Downloading"), 2, 100, 150, {}).progress(), 1.f);
    }

    // 2. cleanTitle
    void cleanTitleStripsReleaseTagsAndYears() {
        QCOMPARE(cleanTitle(S("Inception.2010.1080p.BluRay.x264-SPARKS.mkv")), S("Inception"));
        QCOMPARE(cleanTitle(S("Breaking.Bad.S01.1080p.NF.WEB-DL.DDP5.1.H.264-NTb")), S("Breaking Bad"));
        QCOMPARE(cleanTitle(S("Dune.Part.Two.2024.2160p.UHD.Remux.HEVC.DV.HDR10+.mkv")), S("Dune Part Two"));
        QCOMPARE(cleanTitle(S("The Matrix (1999) [BDRip 720p]")), S("The Matrix"));
        QCOMPARE(cleanTitle(S("Avengers Doomsday 2026 DCPRip SDR")), S("Avengers Doomsday"));
        QCOMPARE(cleanTitle(S("Movie_Title_2021_Proper_Repack")), S("Movie Title"));
        QCOMPARE(cleanTitle(S("Severance.S01E01.480p.WEBRip.x264.mp4")), S("Severance"));
    }

    void cleanTitleEdgeCases() {
        QCOMPARE(cleanTitle(S("")), S("Untitled"));
        QCOMPARE(cleanTitle(S("   ")), S("Untitled"));
        QVERIFY(!cleanTitle(S("1080p")).isEmpty());
    }

    // 3. formatBytes и statusRu
    void formatBytesFormatting() {
        QCOMPARE(formatBytes(0), S("—"));
        QCOMPARE(formatBytes(-100), S("—"));
        QCOMPARE(formatBytes(512), S("512 B"));
        QCOMPARE(formatBytes(1024), S("1.0 KB"));
        QCOMPARE(formatBytes(1536), S("1.5 KB"));
        QCOMPARE(formatBytes(10LL * 1024 * 1024), S("10.0 MB"));
        QCOMPARE(formatBytes(qint64(4.2 * 1024 * 1024 * 1024)), S("4.2 GB"));
        QCOMPARE(formatBytes(qint64(1.5 * 1024 * 1024 * 1024 * 1024)), S("1.5 TB"));
    }

    void statusRuMapping() {
        auto m = [](int code, const QString &status) { return magnet(1, S("Test"), status, code, 0, 0, {}); };
        QCOMPARE(statusRu(m(4, S("Uploading"))), S("Готово"));
        QCOMPARE(statusRu(m(2, S("Downloading"))), S("Загрузка"));
        QCOMPARE(statusRu(m(2, S("downloading"))), S("Загрузка"));
        QCOMPARE(statusRu(m(1, S(""))), S("Обработка"));
        QCOMPARE(statusRu(m(1, S("   "))), S("Обработка"));
        QCOMPARE(statusRu(m(5, S(""))), S("Ошибка"));
        QCOMPARE(statusRu(m(5, S("Bad Torrent"))), S("Bad Torrent"));
        QCOMPARE(statusRu(m(1, S("Queued"))), S("Queued"));
    }

    // 4. mainVideo и что играть
    void mainVideoSelectsLargestAndIgnoresIso() {
        const Magnet m = magnet(1, S("Film"), S("Готово"), 4, 0, 0, {file(0, S("Film.sample.mkv"), 50), file(1, S("Film.iso"), 8000), file(2, S("Film.mkv"), 4000)});
        QCOMPARE(mainVideo(m)->name, S("Film.mkv"));
        QCOMPARE(mainVideo(magnet(2, S("Iso"), S("Готово"), 4, 0, 0, {file(0, S("Disc.iso"), 4000)}))->name, S("Disc.iso"));
        QVERIFY(!mainVideo(magnet(3, S("Doc"), S("Готово"), 4, 0, 0, {file(0, S("readme.txt"), 1)})));
    }

    void discImageByNameOrMirrorUrl() {
        QVERIFY(isDiscImage(S("Film/BD/Disc.ISO")));
        QVERIFY(isDiscImage(S("https://host/api/file/proxy/Disc.iso?link=x&exp=1&sig=y")));
        QVERIFY(!isDiscImage(S("Film.mkv")));
        QVERIFY(!isDiscImage(S("https://host/api/file/proxy/Film.mkv?link=https%3A%2F%2Fa%2FDisc.iso")));
        QVERIFY(!isDiscImage(S("Film.iso.mkv")));
    }

    void buildPlayableSingleMovie() {
        const auto p = buildPlayable(magnet(1, S("Avatar"), S("Готово"), 4, 0, 0, {file(0, S("Avatar.sample.mkv"), 30), file(1, S("Avatar.mkv"), 8000)}));
        QVERIFY(p.isMovie());
        QCOMPARE(p.file.name, S("Avatar.mkv"));
    }

    void buildPlayableSeriesByDirectoryStructure() {
        const auto p = buildPlayable(magnet(1, S("Breaking Bad"), S("Готово"), 4, 0, 0, {
            file(0, S("Breaking Bad/Season 1/ep01.mkv")), file(1, S("Breaking Bad/Season 1/ep02.mkv")),
            file(2, S("Breaking Bad/Season 1/ep10.mkv")), file(3, S("Breaking Bad/Season 2/ep01.mkv"))}));
        QVERIFY(p.isSeries());
        QCOMPARE(p.seasons.size(), 2);
        const Season &s1 = p.seasons[0];
        QCOMPARE(s1.season, 1);
        QCOMPARE(s1.items.size(), 3);
        QCOMPARE(s1.items[0].file.name, S("ep01.mkv"));
        QCOMPARE(s1.items[0].episode, 1);
        QCOMPARE(s1.items[1].file.name, S("ep02.mkv"));
        QCOMPARE(s1.items[1].episode, 2);
        QCOMPARE(s1.items[2].file.name, S("ep10.mkv"));
        QCOMPARE(s1.items[2].episode, 3);
        QCOMPARE(p.seasons[1].season, 2);
        QCOMPARE(p.seasons[1].items.size(), 1);
        QCOMPARE(p.seasons[1].items[0].file.name, S("ep01.mkv"));
    }

    void buildPlayableSeriesByRussianSeasonDirectory() {
        const auto p = buildPlayable(magnet(1, S("Чернобыль"), S("Готово"), 4, 0, 0, {file(0, S("Чернобыль/Сезон 1/01.mkv")), file(1, S("Чернобыль/Сезон 1/02.mkv"))}));
        QVERIFY(p.isSeries());
        QCOMPARE(p.seasons.size(), 1);
        QCOMPARE(p.seasons[0].season, 1);
        QCOMPARE(p.seasons[0].items.size(), 2);
    }

    void buildPlayableSeriesByFilenamePattern() {
        const auto p = buildPlayable(magnet(1, S("Sherlock"), S("Готово"), 4, 0, 0, {
            file(0, S("Sherlock.S01E01.mkv"), 1500), file(1, S("Sherlock.S01E02.mkv"), 1500), file(2, S("Sherlock.1x03.mkv"), 1500)}));
        QVERIFY(p.isSeries());
        QCOMPARE(p.seasons.size(), 1);
        QCOMPARE(p.seasons[0].items.size(), 3);
        for (int i = 0; i < 3; ++i) QCOMPARE(p.seasons[0].items[i].episode, i + 1);
    }

    void buildPlayableIgnoresSampleFiles() {
        const auto p = buildPlayable(magnet(1, S("Movie with samples"), S("Готово"), 4, 0, 0, {
            file(0, S("sample/sample.mkv"), 50), file(1, S("movie.sample.avi"), 50), file(2, S("movie.mkv"), 2000)}));
        QVERIFY(p.isMovie());
        QCOMPARE(p.file.name, S("movie.mkv"));
    }

    void buildPlayableFilmCollection() {
        const auto p = buildPlayable(magnet(1, S("Lord of the Rings Trilogy"), S("Готово"), 4, 0, 0, {
            file(0, S("1.The.Fellowship.of.the.Ring.2001.1080p.mkv"), 8000), file(1, S("2.The.Two.Towers.2002.1080p.mkv"), 8200),
            file(2, S("3.The.Return.of.the.King.2003.1080p.mkv"), 9000), file(3, S("Extras/featurette.mkv"), 500)}));
        QVERIFY(p.isSeries());
        QCOMPARE(p.seasons.size(), 1);
        const auto &films = p.seasons[0].items;
        QCOMPARE(films.size(), 3);
        QCOMPARE(films[0].title.value(), S("1 The Fellowship of the Ring"));
        QCOMPARE(films[1].title.value(), S("2 The Two Towers"));
        QCOMPARE(films[2].title.value(), S("3 The Return of the King"));
    }

    void buildPlayableBlurayDirectoriesNotTreatedAsCollection() {
        const auto p = buildPlayable(magnet(1, S("Blu-ray Disc"), S("Готово"), 4, 0, 0, {file(0, S("BDMV/STREAM/00001.m2ts"), 20000), file(1, S("BDMV/STREAM/00002.m2ts"), 15000)}));
        QVERIFY(p.isMovie());
        QCOMPARE(p.file.name, S("00001.m2ts"));
    }

    void buildPlayableNoVideosReturnsNone() {
        QVERIFY(buildPlayable(magnet(1, S("Music Album"), S("Готово"), 4, 0, 0, {file(0, S("song1.flac"), 30), file(1, S("song2.flac"), 30)})).isNone());
    }

    // 5. episodeLabel
    void episodeLabelFormatting() {
        const MFile f = file(0, S("ep.mkv"));
        const Season s1{1, {Episode{1, 2, f, std::nullopt}}};
        QCOMPARE(episodeLabel(S("Breaking Bad"), s1, s1.items[0]), S("Breaking Bad · S01E02"));
        const Season s0{0, {Episode{0, 1, f, std::nullopt}}};
        QCOMPARE(episodeLabel(S("Doctor Who"), s0, s0.items[0]), S("Doctor Who · Спец.E01"));
        const Season sc{1, {Episode{1, 1, f, S("Alien 1")}}};
        QCOMPARE(episodeLabel(S("Alien Collection"), sc, sc.items[0]), S("Alien 1"));
    }

    // 6. субтитры и озвучки
    void subtitlesMatchedByNameAndFolder() {
        const MFile vid1 = file(0, S("Series/S01/Episode.01.1080p.mkv")), vid2 = file(1, S("Series/S01/Episode.02.1080p.mkv"));
        const MFile sub1Rus = file(2, S("Series/S01/Episode.01.1080p.rus.srt")), sub1Eng = file(3, S("Series/S01/Episode.01.1080p.eng.ass"));
        const MFile sub2Rus = file(4, S("Series/S01/Subs/Episode.02.1080p.srt")), orphan = file(5, S("Series/S01/other.srt"));
        const Magnet m = magnet(1, S("Series"), S("Готово"), 4, 0, 0, {vid1, vid2, sub1Rus, sub1Eng, sub2Rus, orphan});
        QCOMPARE(subtitlesFor(m, vid1), (QList<MFile>{sub1Rus, sub1Eng}));
        QCOMPARE(subtitlesFor(m, vid2), (QList<MFile>{sub2Rus}));
    }

    void subtitlesForSingleVideoAcceptsAnyNearOrInTorrent() {
        const MFile vid = file(0, S("Movie/Movie.mkv"));
        const Magnet m = magnet(1, S("Movie"), S("Готово"), 4, 0, 0, {vid, file(1, S("Movie/Subs/rus.srt")), file(2, S("Movie/eng.vtt"))});
        QCOMPARE(subtitlesFor(m, vid).size(), 2);
    }

    void externalAudioForMatchedByName() {
        const MFile vid1 = file(0, S("Anime/Ep01.mkv")), vid2 = file(1, S("Anime/Ep02.mkv"));
        const MFile aud1 = file(2, S("Anime/Audio/Ep01.rus.mka")), aud2 = file(3, S("Anime/Audio/Ep02.rus.mka"));
        const Magnet m = magnet(1, S("Anime"), S("Готово"), 4, 0, 0, {vid1, vid2, aud1, aud2});
        QCOMPARE(externalAudioFor(m, vid1), (QList<MFile>{aud1}));
        QCOMPARE(externalAudioFor(m, vid2), (QList<MFile>{aud2}));
    }

    void episodeOneDoesNotTakeEpisodeTensFiles() {
        const MFile e1 = file(0, S("Show/Show.S01E1.mkv")), e10 = file(1, S("Show/Show.S01E10.mkv"));
        const MFile sub1 = file(2, S("Show/Show.S01E1.rus.srt")), sub10 = file(3, S("Show/Show.S01E10.rus.srt"));
        const MFile aud1 = file(4, S("Show/Show.S01E1_rus.mka")), aud10 = file(5, S("Show/Show.S01E10.mka"));
        const Magnet m = magnet(1, S("Show"), S("Готово"), 4, 0, 0, {e1, e10, sub1, sub10, aud1, aud10});
        QCOMPARE(subtitlesFor(m, e1), (QList<MFile>{sub1}));
        QCOMPARE(subtitlesFor(m, e10), (QList<MFile>{sub10}));
        QCOMPARE(externalAudioFor(m, e1), (QList<MFile>{aud1}));
        QCOMPARE(externalAudioFor(m, e10), (QList<MFile>{aud10}));
    }

    void externalAudioSingleVideoFallback() {
        const MFile vid = file(0, S("Film/Film.mkv")), dub = file(1, S("Film/Dub.ac3"));
        QCOMPARE(externalAudioFor(magnet(1, S("Film"), S("Готово"), 4, 0, 0, {vid, dub}), vid), (QList<MFile>{dub}));
    }

    // 7. WatchInfo и watchKey
    void watchKeyConstruction() { QCOMPARE(watchKey(42, file(5, S("folder/movie.mkv"))), S("42|folder/movie.mkv")); }

    void watchInfoProgressAndWatchedThreshold() {
        const WatchInfo w1{50000, 100000, 123456789};
        QVERIFY(qAbs(w1.fraction() - 0.5f) < 0.0001f);
        QVERIFY(!w1.watched());
        QVERIFY((WatchInfo{85000, 100000, 123456789}).watched());
        QVERIFY((WatchInfo{99000, 100000, 123456789}).watched());
        const WatchInfo zero{0, 0, 0};
        QCOMPARE(zero.fraction(), 0.f);
        QVERIFY(!zero.watched());
    }

    // 8. prepareItems
    void prepareItemsComputesTileData() {
        const auto items = prepareItems({magnet(10, S("Inception.2010.1080p"), S("Готово"), 4, 5000, 5000, {file(0, S("Inception.mkv"), 4000)})});
        QCOMPARE(items.size(), 1);
        const LibraryItem &item = items[0];
        QCOMPARE(item.baseTitle, S("Inception"));
        QVERIFY(item.playable.isMovie());
        QVERIFY(item.posterQueries.contains(S("Inception")));
        QVERIFY(item.searchText.contains(S("inception")));
        QVERIFY(item.searchText.contains(S("inception.mkv")));
    }

    // Название от ИИ: разбирается, для группировки — только принятое
    void parseLibraryAiTitle() {
        const QJsonObject j = aiLibrary(S("suggested"));
        const auto list = parseLibrary(j);
        QVERIFY(!list[0].aiTitle);
        QVERIFY(!list[0].canAiTitle);
        AiTitle expected;
        expected.base = S("Тачки 2"); expected.model = S("gemini-3.5-flash-lite"); expected.at = 5; expected.status = S("suggested");
        QVERIFY(list[1].aiTitle == expected);
        QVERIFY(list[1].canAiTitle);
        QVERIFY(!list[1].aiTitle->accepted());
        QCOMPARE(aiTitleReadyAt(j), 1700000000000LL);
        QCOMPARE(aiTitleReadyAt(QJsonObject()), 0LL);
        const auto season = parseLibrary(json("{\"magnets\":[{\"id\":3,\"name\":\"S\",\"aiTitle\":{\"base\":\"Тед Лассо\",\"season\":2,\"status\":\"accepted\"}}]}"));
        QCOMPARE(season[0].aiTitle->season.value(), 2);
        QVERIFY(season[0].aiTitle->accepted());
        QVERIFY(!parseLibrary(json("{\"magnets\":[{\"id\":4,\"name\":\"S\",\"aiTitle\":{\"base\":\"X\",\"status\":\"weird\"}}]}"))[0].aiTitle);
    }

    void groupVersionsUsesOnlyAcceptedAiTitle() {
        const auto accepted = prepareItems(parseLibrary(aiLibrary(S("accepted"))));
        QCOMPARE(accepted[1].baseTitle, S("Тачки 2"));
        const auto [shown, versions] = groupVersions(accepted);
        QCOMPARE(ids(shown), (QList<qint64>{1}));
        auto v = ids(versions.value(1));
        std::sort(v.begin(), v.end());
        QCOMPARE(v, (QList<qint64>{1, 2}));
        for (const QString &status : {S("suggested"), S("rejected"), S("none")}) {
            const auto items = prepareItems(parseLibrary(aiLibrary(status)));
            QCOMPARE(items[1].baseTitle, cleanTitle(items[1].m.name));
            QCOMPARE(ids(groupVersions(items).first), (QList<qint64>{1, 2}));
        }
    }

    void acceptedAiTitleNamesTheTileAndItsPoster() {
        const auto items = prepareItems(parseLibrary(aiLibrary(S("accepted"))));
        QCOMPARE(items[1].baseTitle, S("Тачки 2"));
        const QStringList queries{S("Тачки 2 (2011)"), S("Тачки 2")};
        QCOMPARE(items[1].posterQueries.mid(0, 2), queries);
        const LibraryItem suggested = prepareItems(parseLibrary(aiLibrary(S("suggested"))))[1];
        QVERIFY(suggested.baseTitle != S("Тачки 2") || suggested.m.name.contains(S("Тачки")));
        AiTitle ai = *suggested.m.aiTitle;
        ai.status = S("accepted");
        const LibraryItem accepted = suggested.withAiTitle(ai);
        QCOMPARE(accepted.baseTitle, S("Тачки 2"));
        QCOMPARE(accepted.posterQueries.mid(0, 2), queries);
        ai.status = S("rejected");
        const LibraryItem rejected = accepted.withAiTitle(ai);
        QCOMPARE(rejected.baseTitle, cleanTitle(suggested.m.name));
        QVERIFY(rejected.playable == suggested.playable);
    }

    void acceptedAiKindAndSeasonChangeWhatPlays() {
        const QList<MFile> films{aiFile(0, S("Show/Show A.mkv"), 1500), aiFile(1, S("Show/Show B.mkv"), 1500), aiFile(2, S("Show/Show C.mkv"), 1500)};
        QVERIFY(firstTitle(buildPlayable(aiMagnet(films, std::nullopt, std::nullopt, S("none")))));
        const auto series = buildPlayable(aiMagnet(films, S("series"), 3));
        QVERIFY(series.isSeries());
        QCOMPARE(series.seasons.size(), 1);
        QCOMPARE(series.seasons[0].season, 3);
        QList<int> eps;
        for (const auto &e : series.seasons[0].items) {
            eps << e.episode;
            QVERIFY(!e.title && e.season == 3);
        }
        QCOMPARE(eps, (QList<int>{1, 2, 3}));
        QVERIFY(firstTitle(buildPlayable(aiMagnet(films, S("series"), 3, S("suggested")))));

        const QList<MFile> epFiles{aiFile(0, S("S/Show.S01E01.mkv"), 500), aiFile(1, S("S/Show.S01E02.mkv"), 500)};
        const auto relabeled = buildPlayable(aiMagnet(epFiles, std::nullopt, 2));
        QCOMPARE(relabeled.seasons.size(), 1);
        for (const auto &e : relabeled.seasons[0].items) QCOMPARE(e.season, 2);
        QVERIFY(firstTitle(buildPlayable(aiMagnet(epFiles, S("collection"), std::nullopt))));

        const auto movie = buildPlayable(aiMagnet({aiFile(0, S("Film.mkv"), 4000), aiFile(1, S("Film part2.mkv"), 3900)}, S("movie"), std::nullopt));
        QVERIFY(movie.isMovie());
        QCOMPARE(movie.file.path, S("Film.mkv"));

        const auto two = buildPlayable(aiMagnet({aiFile(0, S("Season 1/a.mkv"), 500), aiFile(1, S("Season 2/b.mkv"), 500)}, S("series"), 5));
        QCOMPARE(two.seasons.size(), 2);
        QCOMPARE(two.seasons[0].season, 1);
        QCOMPARE(two.seasons[1].season, 2);

        const LibraryItem item = prepareItems({aiMagnet(films, S("series"), 3, S("suggested"))}).first();
        QVERIFY(firstTitle(item.playable));
        AiTitle ai = *item.m.aiTitle;
        ai.status = S("accepted");
        const LibraryItem acc = item.withAiTitle(ai);
        QCOMPARE(acc.playable.seasons.size(), 1);
        QCOMPARE(acc.playable.seasons[0].season, 3);
        QVERIFY(!firstTitle(acc.playable));
    }

    void parseAiTitleKindAndStale() {
        const QJsonObject a = json("{\"base\":\"X\",\"season\":null,\"kind\":\"collection\",\"status\":\"suggested\",\"stale\":true}");
        const auto t = parseAiTitle(&a);
        QCOMPARE(t->kind.value(), S("collection"));
        QVERIFY(t->stale);
        const QJsonObject b = json("{\"base\":\"X\",\"kind\":\"trilogy\",\"status\":\"suggested\"}");
        QVERIFY(!parseAiTitle(&b)->kind);
    }

    void parsesCollectionFilmSuggestionsAndKeepsReleaseMetadata() {
        const auto accepted = json(R"json({"base":"Дюна","kind":"collection","status":"accepted"})json");
        const auto pending = json(R"json({
            "base":"Дюна","kind":"collection","status":"accepted","filmsPending":true,
            "films":[{"base":"Дюна","year":1984},{"base":"Дюна: Часть вторая"},{"base":""}]
        })json");
        Magnet collection = magnet(1, S("Dune Collection"), S("Ready"), 4, 0, 0, {});
        collection.aiTitle = parseAiTitle(&accepted);
        collection.meta.title = S("Дюна");
        collection.meta.kind = S("collection");
        collection.meta.source = S("ai");
        const auto item = prepareItems({collection}).first();
        const auto proposal = parseAiTitle(&pending);
        QVERIFY(proposal);
        QVERIFY(proposal->filmsPending);
        QCOMPARE(proposal->filmLabels, (QStringList{S("Дюна (1984)"), S("Дюна: Часть вторая")}));
        const auto updated = item.withAiTitle(proposal);
        QVERIFY(updated.m.meta == item.m.meta);
        QVERIFY(updated.m.aiTitle->filmsPending);
        auto renamed = *proposal;
        renamed.base = S("Новое название");
        QVERIFY(!item.withAiTitle(renamed).m.meta.authoritative());
    }


    void releaseNameParserMatchesServerFixtures() {
        for (const QString &tag : {S("TSRip"), S("HDCam"), S("HD-CAM"), S("NORDiC"), S("V2"), S("AI Upscaled"),
                                  S("MULTI VFF"), S("MULTi VFQ NORDiC V3 AI Upscaled HDCam")}) {
            const QString dotted = QString(tag).replace(QLatin1Char(' '), QLatin1Char('.'));
            const QList<QPair<QString, QString>> cases{
                {S("Example 2024 %1").arg(tag), S("Example")},
                {S("Example.2024.%1.1080p.mkv").arg(dotted), S("Example")},
                {S("Example (2024) [%1]").arg(tag), S("Example")},
                {S("Пример / Example (2024) %1 WEB-DL").arg(tag), S("Пример")}
            };
            for (const auto &[name, title] : cases) {
                QCOMPARE(cleanTitle(name), title);
                QCOMPARE(extractYear(name).value_or(0), 2024);
            }
        }
        struct Case { QString name, title; int year; };
        const QList<Case> cases{
            {S("Солдат (1998. Soldier).mkv"), S("Солдат"), 1998},
            {S("Убить пересмешника (1962. To Kill a Mockingbird).mkv"), S("Убить пересмешника"), 1962},
            {S("Гражданин Кейн (1941. Citizen Kane).mkv"), S("Гражданин Кейн"), 1941},
            {S("Проект X. Дорвались (2012. Project X) [Extended Cut] 1080p.mkv"), S("Проект X Дорвались Project X"), 2012},
            {S("Хроники (1917 год).mkv"), S("Хроники 1917 год"), 0},
            {S("Example.S01E02.2020-2024.MULTi.VFQ.NORDiC.V3.AI.Upscaled.HDCam"), S("Example"), 2020},
            {S("Пример / Example / 2024 / MULTI VFF / NORDiC / HDCam"), S("Пример"), 2024},
            {S("Example (1999) Returns (2024) V2"), S("Example 1999 Returns"), 2024},
            {S("Nordic Stories V2 (2024)"), S("Nordic Stories V2"), 2024},
            {S("Example V2.1080p.mkv"), S("Example V2"), 0},
            {S("Example (2024) Nordic Stories"), S("Example Nordic Stories"), 2024},
            {S("Example 2024 V2 Stories"), S("Example 2024 V2 Stories"), 0},
            {S("Example 2090 NORDiC"), S("Example 2090 NORDiC"), 0},
            {S("[REC].2007.x264.BDRip.mkv"), S("REC"), 2007},
            {S("[REC] (2007).mkv"), S("REC"), 2007},
            {S("[Group] [REC] [2007] [1080p].mkv"), S("REC"), 2007},
            {S("The.Mule.2018.Lic.BDREMUX.2160p.HDR.seleZen.mkv"), S("The Mule"), 2018},
            {S("Scream.2022.Lic.BDRip.1080p.seleZen.mkv"), S("Scream"), 2022},
            {S("The.Housemaid.2025.D.BDRip.1080p.seleZen.mkv"), S("The Housemaid"), 2025},
            {S("Spider-Man.Into.the.Spider-Verse.2018.Local.BDRip.1080p.seleZen.mkv"), S("Spider-Man Into the Spider-Verse"), 2018},
            {S("The Great Dictator.1940.CC. BDRemux. rutracker.mkv"), S("The Great Dictator"), 1940},
            {S("Once.Upon.a.Time.in.America.1984.Extended.Cut.Jaskier.mkv"), S("Once Upon a Time in America"), 1984},
            {S("City Lights.1931.Criterion Collection.BD-Rip.1080p-WiKi.mkv"), S("City Lights"), 1931},
            {S("Requiem for a Dream.2000.BD.Rip.1080p.mkv"), S("Requiem for a Dream"), 2000},
            {S("American Beauty.1999.BD.Rip.1080p.mkv"), S("American Beauty"), 1999},
            {S("Resident.Evil.The.Final.Chapter.2017.Lic.BDRip.1080.ExKinoRay.mkv"), S("Resident Evil The Final Chapter"), 2017},
            {S("The.Worst.Person.in.the.World.2021.UK.MUBI.BDRemux.1080p-rutracker.mkv"), S("The Worst Person in the World"), 2021},
            {S("Eternal.Sunshine.of.the.Spotless.Mind.2004.Kino.Lorber.UHD.BDRemux.2160p"), S("Eternal Sunshine of the Spotless Mind"), 2004},
            {S("When.Harry.Met.Sally.1989.Shout.Factory.BDRemux.1080p"), S("When Harry Met Sally"), 1989},
            {S("Страх.и.ненависть.в.Лас-Вегасе.Fear.and.Loathing.in.Las.Vegas.1998.Arrow.Films.BDRip-HEVC.1080p"), S("Страх и ненависть в Лас-Вегасе"), 1998},
            {S("Славные.парни.Goodfellas.1990.25th.Anniversary.BDRip-HEVC.1080p"), S("Славные парни Goodfellas"), 1990},
            {S("Leon Director's cut - Леон 1994 4К.mkv"), S("Леон"), 1994},
            {S("Апгрейд. 2018. 1080р. HEVC. 10bit. (1).mkv"), S("Апгрейд"), 2018},
            {S("LOTR Return of the King Open Matte Hybrid 1080p.mkv"), S("LOTR Return of the King"), 0},
            {S("LOTR Two Towers Open Matte Hybrid 1080p.mkv"), S("LOTR Two Towers"), 0},
            {S("LOTR the Fellowship of the Ring (2001) custom Open Matte Hybrid 1080p.mkv"), S("LOTR the Fellowship of the Ring"), 2001},
            {S("The Local Hero.1983.BD-Rip.mkv"), S("The Local Hero"), 1983},
            {S("Open Matte.2024.1080p.mkv"), S("Open Matte"), 2024},
            {S("Ayda!.S01.2026.WEB-DL.2160p.SDR"), S("Ayda!"), 2026},
            {S("[Deadmau- RAWS] Cyberpunk.Edgerunners.S01.x264.2022.BDRip.1080p.Deadmauvlad"), S("Cyberpunk Edgerunners"), 2022},
            {S("U.kraya.bezdny.S01.2024.WEB-DL.1080p"), S("U kraya bezdny"), 2024},
            {S("Blade.Runner.2099.S01.1080p"), S("Blade Runner 2099"), 0},
            {S("Blade.Runner.2099.S01.2026.1080p"), S("Blade Runner 2099"), 2026},
            {S("Миссия невыполнима: Последствия / Mission: Impossible - Fallout (2018) DVD5 | IMAX Edition | Custom"), S("Миссия невыполнима: Последствия"), 2018},
            {S("Миссия невыполнима: Последствия / Mission: Impossible - Fallout (2018) DVD9+DVD5 | IMAX Edition | Custom"), S("Миссия невыполнима: Последствия"), 2018},
            {S("Дюна: Часть вторая / Dune: Part Two (2024) WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio"), S("Дюна: Часть вторая"), 2024},
            {S("Дюна: Часть вторая / Dune: Part Two (2024) | WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio"), S("Дюна: Часть вторая"), 2024},
            {S("Дюна: Часть вторая / Dune: Part Two (2024) / WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio"), S("Дюна: Часть вторая"), 2024}
        };
        for (const auto &[name, title, year] : cases) {
            QVERIFY2(cleanTitle(name) == title, qPrintable(name + S(" -> ") + cleanTitle(name)));
            QVERIFY2(extractYear(name).value_or(0) == year, qPrintable(name));
        }
    }

    void releasePostersUseCleanAliasesAndCollectionFileDates() {
        checkReleaseQueries(S("Пример / Example / 2024 / MULTI VFF / NORDiC / HDCam"),
            {S("Example"), S("Пример")});
        checkReleaseQueries(S("Страх.и.ненависть.в.Лас-Вегасе.Fear.and.Loathing.in.Las.Vegas.1998.Arrow.Films.BDRip-HEVC.1080p"),
            {S("Fear and Loathing in Las Vegas"), S("Страх и ненависть в Лас-Вегасе"), S("Страх и ненависть в Лас-Вегасе Fear and Loathing in Las Vegas")});
        checkReleaseQueries(S("Славные.парни.Goodfellas.1990.25th.Anniversary.BDRip-HEVC.1080p"),
            {S("Славные парни Goodfellas"), S("Goodfellas"), S("Славные парни")});
        checkReleaseQueries(S("Leon Director's cut - Леон 1994 4К.mkv"),
            {S("Leon"), S("Леон"), S("Leon - Леон")});
        checkReleaseQueries(S("Миссия невыполнима: Последствия / Mission: Impossible - Fallout (2018) DVD5 | IMAX Edition | Custom"),
            {S("Mission: Impossible - Fallout"), S("Миссия невыполнима: Последствия")});
        checkReleaseQueries(S("Миссия невыполнима: Последствия / Mission: Impossible - Fallout (2018) DVD9+DVD5 | IMAX Edition | Custom"),
            {S("Mission: Impossible - Fallout"), S("Миссия невыполнима: Последствия")});
        checkReleaseQueries(S("Дюна: Часть вторая / Dune: Part Two (2024) WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio"),
            {S("Dune: Part Two"), S("Дюна: Часть вторая")});
        checkReleaseQueries(S("Дюна: Часть вторая / Dune: Part Two (2024) | WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio"),
            {S("Dune: Part Two"), S("Дюна: Часть вторая")});
        checkReleaseQueries(S("Дюна: Часть вторая / Dune: Part Two (2024) / WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio"),
            {S("Dune: Part Two"), S("Дюна: Часть вторая")});
        const QString name = S("[REC].2007.x264.BDRip.mkv");
        const auto file = aiFile(1, name, 4000);
        const auto collection = magnet(1, S("Horror Collection"), S("Ready"), 4, 4000, 4000, {file});
        QCOMPARE(cleanCollectionFilmTitle(name), S("REC"));
        QCOMPARE(collectionFilePosterQueries(collection, file).first(), S("REC (2007)"));
    }

    void numbersInTitlesArePreservedForPosterSearch() {
        const QString movie = S("Blade.Runner.2049.2017.2160p.mkv");
        const QString series = S("Blade.Runner.2099");
        QCOMPARE(cleanTitle(movie), S("Blade Runner 2049"));
        QCOMPARE(extractYear(movie).value_or(0), 2017);
        QCOMPARE(cleanTitle(series), S("Blade Runner 2099"));
        QVERIFY(!extractYear(series));
        QCOMPARE(cleanTitle(S("2012 (2009)")), S("2012"));
        QVERIFY(!extractYear(S("2012.mkv")));
        const auto item = prepareItems({magnet(1, movie, S("Ready"), 4, 0, 0, {aiFile(0, movie, 4000)})}).first();
        QCOMPARE(item.posterQueries.first(), S("Blade Runner 2049 (2017)"));
    }

    void abbreviatedCollectionYearIsShownSeparately() {
        const QString file = S("2 Двойной форсаж 2003г.BDRip 1080p.mkv");
        QCOMPARE(cleanCollectionFilmTitle(file), S("Двойной форсаж"));
        QCOMPARE(extractYear(file).value_or(0), 2003);
        QCOMPARE(extractYear(S("28 дней спустя 2002 г. BDRip.mkv")).value_or(0), 2002);
    }

    void movieYearBetweenUnderscoresIsUsedForPostersAndGrouping() {
        const QString name = S("Zavod_2018_WEB-DL 1080p.mkv");
        const auto release = magnet(1, name, S("Ready"), 4, 0, 0, {aiFile(0, name, 4000)});
        auto same = release, other = release, fileYear = release;
        same.id = 2;
        same.name = S("Zavod (2018) BDRip");
        other.id = 3;
        other.name = S("Zavod_2019_WEB-DL 1080p.mkv");
        fileYear.id = 4;
        fileYear.name = S("Zavod");
        const auto items = prepareItems({release, same, other, fileYear});
        QCOMPARE(extractYear(name).value_or(0), 2018);
        const QStringList queries{S("Zavod (2018)"), S("Zavod")};
        QCOMPARE(items[0].posterQueries, queries);
        QCOMPARE(items[3].posterQueries, queries);
        const auto [shown, versions] = groupVersions(items);
        QCOMPARE(ids(shown), (QList<qint64>{1, 3, 4}));
        QCOMPARE(ids(versions.value(1)), (QList<qint64>{1, 2}));
    }

    void movieCardCombinesCutsButPlaybackGroupsKeepThemSeparate() {
        const QString plain = S("Blade Runner (1982).mkv");
        const QString finalCut = S("Blade.Runner.1982.The.Final.Cut.2160p.mkv");
        auto release = [](qint64 id, const QString &name) {
            return magnet(id, name, S("Ready"), 4, 0, 0, {aiFile(0, name, 4000)});
        };
        auto cut = release(1, finalCut);
        AiTitle ai;
        ai.status = S("accepted");
        ai.base = S("Бегущий по лезвию");
        ai.year = 1982;
        ai.edition = S("directors_cut");
        cut.aiTitle = ai;
        auto hdr = release(2, plain);
        ai.edition = S("default");
        hdr.aiTitle = ai;
        const auto items = prepareItems({cut, hdr, release(3, S("Blade.Runner.2049.2017.2160p.mkv"))});
        const PosterOf poster = [](const LibraryItem &item) -> std::optional<QString> {
            return item.m.id == 3 ? S("/blade-runner-2049.jpg") : S("/blade-runner.jpg");
        };

        const auto [shown, versions] = groupVersions(items, poster, VersionGrouping::AllMovieEditions);
        QCOMPARE(ids(shown), (QList<qint64>{1, 3}));
        auto versionIds = ids(versions.value(1));
        std::sort(versionIds.begin(), versionIds.end());
        QCOMPARE(versionIds, (QList<qint64>{1, 2}));
        QCOMPARE(ids(groupVersions(items, poster).first), (QList<qint64>{1, 2, 3}));
        QCOMPARE(ids(groupVersions(items, {}, VersionGrouping::AllMovieEditions).first), (QList<qint64>{1, 3}));
    }

    void matchesLibrarySearchSupportsTranslitAndSeparators() {
        const QString name = S("Zavod_2018_WEB-DL 1080p.mkv");
        const auto zavod = prepareItems({magnet(1, name, S("Ready"), 4, 0, 0, {aiFile(0, name, 4000)})}).first();
        QVERIFY(matchesLibrarySearch(zavod, S("Комендантский час"), S("завод")));
        QVERIFY(matchesLibrarySearch(zavod, S("Комендантский час"), S("Завод 2018")));
        QVERIFY(matchesLibrarySearch(zavod, S("Комендантский час"), S("zavod 2018")));
        QVERIFY(!matchesLibrarySearch(zavod, S("Комендантский час"), S("интерстеллар")));

        const auto kholop = prepareItems({magnet(2, S("Kholop.2019.1080p.mkv"), S("Ready"), 4, 0, 0, {aiFile(0, S("Kholop.2019.1080p.mkv"), 4000)})}).first();
        QVERIFY(matchesLibrarySearch(kholop, S("Kholop"), S("холоп 2019")));

        const auto ruFile = prepareItems({magnet(3, S("Завод (2018) 1080p"), S("Ready"), 4, 0, 0, {aiFile(0, S("Завод.mkv"), 4000)})}).first();
        QVERIFY(matchesLibrarySearch(ruFile, S("Завод"), S("zavod 2018")));
        QVERIFY(matchesLibrarySearch(ruFile, S("Завод"), S("")));
    }

    void acceptedAiOriginalTitleWithYearIsTheFirstPosterQuery() {
        const auto item = prepareItems(parseLibrary(json("{\"magnets\":[{\"id\":1,\"name\":\"Дюна (2021) BDRip\",\"statusCode\":4,\n"
"            \"files\":[{\"name\":\"Dune.2021.mkv\",\"path\":\"Dune.2021.mkv\",\"type\":\"file\",\"size\":4000,\"sourceLink\":\"https://host/1\"}],\n"
"            \"aiTitle\":{\"base\":\"Дюна\",\"season\":null,\"kind\":\"movie\",\"original\":\"Dune\",\"year\":2021,\"status\":\"suggested\"}}]}"))).first();
        QCOMPARE(item.m.aiTitle->original.value(), S("Dune"));
        QCOMPARE(item.m.aiTitle->year.value(), 2021);
        QVERIFY(!item.posterQueries.contains(S("Dune (2021)")));
        AiTitle ai = *item.m.aiTitle;
        ai.status = S("accepted");
        QCOMPARE(item.withAiTitle(ai).posterQueries, (QStringList{S("Dune (2021)"), S("Дюна (2021)")}));
        AiTitle localized = ai;
        localized.original.reset();
        QCOMPARE(item.withAiTitle(localized).posterQueries, QStringList{S("Дюна (2021)")});
        ai.year.reset();
        QCOMPARE(item.withAiTitle(ai).posterQueries.mid(0, 2), (QStringList{S("Dune (2021)"), S("Дюна")}));
        const QJsonObject n = json("{\"base\":\"X\",\"original\":null,\"year\":null,\"status\":\"accepted\"}");
        const auto none = parseAiTitle(&n);
        QVERIFY(!none->original);
        QVERIFY(!none->posterQuery());
    }

    void seriesHeroQueriesKeepReleaseYear() {
        const MFile e1 = aiFile(1, S("Harry.Potter.2026.S01E01.mkv"), 500);
        const MFile e2 = aiFile(2, S("Harry.Potter.2026.S01E02.mkv"), 500);
        const auto item = prepareItems({magnet(1, S("Harry Potter (2026)"), S("Ready"), 4, 0, 0, {e1, e2})}).first();
        QVERIFY(item.playable.isSeries());
        QCOMPARE(seriesHeroQueries(item).first(), S("Harry Potter (2026)"));
        QVERIFY(seriesHeroQueries(item).contains(S("Harry Potter")));

        const QJsonObject data = json("{\"base\":\"Гарри Поттер\",\"original\":\"Harry Potter\",\"year\":2026,\"kind\":\"series\",\"status\":\"accepted\"}");
        const auto accepted = item.withAiTitle(parseAiTitle(&data));
        QCOMPARE(seriesHeroQueries(accepted).mid(0, 2), (QStringList{S("Harry Potter (2026)"), S("Гарри Поттер (2026)")}));
    }

    void collectionDetectionAndPosterQueries() {
        auto mf = [](int i, const QString &name, std::optional<QString> link) { return MFile{i, name, name, false, 2000000000LL, link}; };
        const MFile f1 = mf(1, S("Harry Potter and the Sorcerers Stone (2001).mkv"), S("http://link1"));
        const MFile f2 = mf(2, S("Harry Potter and the Chamber of Secrets (2002).mkv"), S("http://link2"));
        const MFile f3 = mf(3, S("Harry Potter and the Prisoner of Azkaban (2004).mkv"), S("http://link3"));
        const Magnet hp = magnet(10, S("Гарри Поттер: Трилогия / Harry Potter: Trilogy (2001-2004) BDRip"), S(""), 4, 6000000000LL, 6000000000LL, {f1, f2, f3}, false);
        const LibraryItem item = prepareItems({hp}).first();
        QVERIFY(isCollection(item.playable, &hp));
        QVERIFY(collectionKind(3, hp.name) == CollectionKind::Trilogy);
        QCOMPARE(filmCountRu(3), S("3 фильма"));
        const auto q1 = collectionFilePosterQueries(hp, f1, item.baseTitle);
        QVERIFY(q1.contains(S("Harry Potter and the Sorcerers Stone (2001)")));
        QVERIFY(q1.contains(S("Harry Potter and the Sorcerers Stone")));
        QCOMPARE(continueItemPosterQueries(item, f1), q1);

        const MFile lotrFile = mf(1, S("01. Братство кольца (2001).mkv"), S("http://link"));
        const Magnet lotr = magnet(11, S("Властелин колец: Трилогия (2001-2003)"), S(""), 4, 6000000000LL, 6000000000LL, {lotrFile}, false);
        const auto lq = collectionFilePosterQueries(lotr, lotrFile, S("Властелин колец"));
        QVERIFY(lq.contains(S("Братство кольца (2001)")));
        QVERIFY(lq.contains(S("Властелин колец: Братство кольца (2001)")));
        QCOMPARE(collectionFileTitle(lotr, lotrFile, S("Властелин колец")), S("Властелин колец: Братство кольца"));

        const MFile hp2 = mf(1, S("2 Гарри Поттер и Тайная комната.mkv"), S("http://link"));
        const Magnet hpm = magnet(12, S("Гарри Поттер: Коллекция 8 фильмов / Harry Potter (2001-2011)"), S(""), 4, 16000000000LL, 16000000000LL, {hp2}, false);
        QCOMPARE(collectionFileTitle(hpm, hp2, hpm.name), S("Гарри Поттер и Тайная комната"));
        const auto hq = collectionFilePosterQueries(hpm, hp2, hpm.name);
        QVERIFY(hq.contains(S("Гарри Поттер и Тайная комната")));
        QVERIFY(hq.contains(S("Harry Potter")));

        QCOMPARE(cleanCollectionFilmTitle(S("1 Гарри Поттер и философский камень (2001).mkv")), S("Гарри Поттер и философский камень"));
        QCOMPARE(cleanCollectionFilmTitle(S("1. 1 Гарри Поттер и философский камень")), S("Гарри Поттер и философский камень"));
        QCOMPARE(cleanCollectionFilmTitle(S("Фильм 2 - Гарри Поттер и Тайная комната")), S("Гарри Поттер и Тайная комната"));
        QCOMPARE(cleanCollectionFilmTitle(S("300.mkv")), S("300"));
    }

    void tileTitleIsAiThenTmdbRussianThenRelease() {
        for (const QString &status : {S("suggested"), S("rejected"), S("none")}) {
            const LibraryItem item = prepareItems(parseLibrary(aiLibrary(status)))[1];
            const QString q = item.posterQueries.first().toLower();
            const auto russian = [&](const QString &x) -> std::optional<QString> {
                if (x == q) return S("Русское");
                return std::nullopt;
            };
            const auto missing = [](const QString &) -> std::optional<QString> { return std::nullopt; };
            QCOMPARE(tileTitle(item, russian, S("Original")), S("Русское"));
            QCOMPARE(tileTitle(item, missing, S("Original")), S("Original"));
            QCOMPARE(tileTitle(item, missing, S("   ")), item.baseTitle);
            QCOMPARE(tileTitle(item, missing, S(" Original ")), S("Original"));
            QCOMPARE(tileTitle(item, [](const QString &) -> std::optional<QString> { return S(""); }), item.baseTitle);
        }
        const LibraryItem accepted = prepareItems(parseLibrary(aiLibrary(S("accepted"))))[1];
        QCOMPARE(tileTitle(accepted, [](const QString &x) -> std::optional<QString> { return x == S("тачки 2") ? S("Тачки 2 (TMDB)") : S("Другое"); }), S("Тачки 2"));
    }

    void tileTitleRespectsMetaSource() {
        auto itemWithSource = [](const QString &source) {
            Magnet m = magnet(1, S("Dune.2021.2160p"), S("Ready"), 4, 0, 0, {aiFile(0, S("Dune.2021.mkv"), 4000)});
            m.meta.title = S("Dune");
            m.meta.source = source;
            m.meta.kind = S("movie");
            m.meta.posterQueries = {S("Dune (2021)"), S("Dune")};
            return prepareItems({m}).first();
        };
        const auto ru = [](const QString &) -> std::optional<QString> { return S("Дюна"); };
        const auto none = [](const QString &) -> std::optional<QString> { return std::nullopt; };
        QCOMPARE(tileTitle(itemWithSource(S("parser")), ru), S("Дюна"));
        QCOMPARE(tileTitle(itemWithSource(S("parser")), none), S("Dune"));
        QCOMPARE(tileTitle(itemWithSource(S("ai")), ru), S("Dune"));
        QCOMPARE(tileTitle(itemWithSource(S("tmdb")), ru), S("Dune"));
    }

    void applyAiTitleDoesNotCollapseSeriesForParserMeta() {
        auto seriesWithMeta = [](const QString &source) {
            Magnet m = magnet(2, S("Show.S01.1080p"), S("Ready"), 4, 0, 0, {
                aiFile(0, S("Show/Show.S01E01.mkv"), 500),
                aiFile(1, S("Show/Show.S01E02.mkv"), 500)
            });
            m.meta.title = S("Show");
            m.meta.kind = S("movie");
            m.meta.source = source;
            return m;
        };
        const Playable parserPlayable = buildPlayable(seriesWithMeta(S("parser")));
        QVERIFY(parserPlayable.isSeries());
        QCOMPARE(parserPlayable.seasons.first().items.size(), 2);

        QVERIFY(buildPlayable(seriesWithMeta(S("ai"))).isMovie());
        QVERIFY(buildPlayable(seriesWithMeta(S("tmdb"))).isMovie());
    }

    void parserMetaKindAndFileMetaDoNotOverrideClassificationOrCollectionFallbacks() {
        Magnet bluray = magnet(10, S("Movie (2020) BDMV"), S("Ready"), 4, 0, 0, {
            aiFile(0, S("BDMV/STREAM/00000.m2ts"), 30000000000LL),
            aiFile(1, S("BDMV/STREAM/00001.m2ts"), 1000000000LL)
        });
        bluray.meta.kind = S("collection");
        bluray.meta.source = S("parser");
        const Playable blurayPlayable = buildPlayable(bluray);
        QVERIFY(blurayPlayable.isMovie());
        QVERIFY(!isCollection(blurayPlayable, &bluray));

        Magnet bonus = magnet(11, S("Film (2021)"), S("Ready"), 4, 0, 0, {
            aiFile(0, S("Film.mkv"), 5000000000LL),
            aiFile(1, S("Доп. материалы/Интервью.mkv"), 1000000000LL)
        });
        bonus.meta.kind = S("collection");
        bonus.meta.source = S("parser");
        const Playable bonusPlayable = buildPlayable(bonus);
        QVERIFY(bonusPlayable.isMovie());
        QVERIFY(!isCollection(bonusPlayable, &bonus));

        MFile lotrFile{1, S("01. Братство кольца (2001).mkv"), S("01. Братство кольца (2001).mkv"), false, 2000000000LL, S("https://link")};
        lotrFile.meta.title = S("Братство кольца");
        lotrFile.meta.year = 2001;
        lotrFile.meta.source = S("parser");
        const Magnet lotr = magnet(12, S("Властелин колец: Трилогия (2001-2003)"), S("Ready"), 4, 6000000000LL, 6000000000LL, {lotrFile}, false);
        QCOMPARE(collectionFileTitle(lotr, lotrFile, S("Властелин колец")), S("Властелин колец: Братство кольца"));
        QVERIFY(collectionFilePosterQueries(lotr, lotrFile, S("Властелин колец")).contains(S("Властелин колец: Братство кольца (2001)")));

        MFile lotrTmdb = lotrFile;
        lotrTmdb.meta.title = S("Властелин колец: Братство Кольца");
        lotrTmdb.meta.source = S("tmdb");
        QCOMPARE(collectionFileTitle(lotr, lotrTmdb, S("Властелин колец")), S("Властелин колец: Братство Кольца"));
        QCOMPARE(collectionFilePosterQueries(lotr, lotrTmdb, S("Властелин колец")),
                 (QStringList{S("Властелин колец: Братство Кольца (2001)"), S("Властелин колец: Братство Кольца")}));

        MFile lotrAi = lotrTmdb;
        lotrAi.meta.source = S("ai");
        lotrAi.meta.posterQueries = QStringList{S("The Fellowship of the Ring (2001)"), S("Братство Кольца (2001)")};
        QCOMPARE(collectionFilePosterQueries(lotr, lotrAi, S("Властелин колец")), lotrAi.meta.posterQueries);

        MFile lotr2{2, S("02. Две крепости (2002).mkv"), S("02. Две крепости (2002).mkv"), false, 2000000000LL, S("https://link2")};
        const Playable collPlayable = buildPlayable(magnet(13, S("Властелин колец: Трилогия"), S("Ready"), 4, 0, 0, {lotrTmdb, lotr2}));
        QVERIFY(collPlayable.isSeries());
        QCOMPARE(collPlayable.seasons.first().items.first().title.value(), S("Властелин колец: Братство Кольца"));
    }

    void smartQualityScoreAndQualityScore() {
        QCOMPARE(qualityScore(S("Movie.2160p.mkv")), 4);
        QCOMPARE(qualityScore(S("Movie.1080p.mkv")), 3);
        QCOMPARE(qualityScore(S("Movie.720p.mkv")), 2);
        QCOMPARE(qualityScore(S("Movie.480p.mkv")), 1);
        QCOMPARE(qualityScore(S("Movie.DVDRip.mkv")), 1);
        QCOMPARE(qualityScore(S("Movie.Unknown.mkv")), 0);

        QCOMPARE(smartQualityScore(S("Dune.2021.2160p.UHD.Remux.DV.TrueHD.Atmos.mkv")), 505);
        QCOMPARE(smartQualityScore(S("Movie.1080p.BDRemux.10-bit.DTS-HD.MA.mkv")), 365);
        QCOMPARE(smartQualityScore(S("Film.1080p.BDRip.AC3.5.1.mkv")), 325);
        QCOMPARE(smartQualityScore(S("Series.S01E01.720p.WEB-DL.DDP5.1.mkv")), 230);
        QCOMPARE(smartQualityScore(S("Movie.2160p.HDR10+.DTS:X.BDRip.mkv")), 485);
        QCOMPARE(smartQualityScore(S("Old.Show.480p.mkv")), 100);
        QCOMPARE(smartQualityScore(S("network.webcam.4kilo.dtswiss.mkv")), 100);
        QCOMPARE(smartQualityScore(S("Movie_1080p_x264_DTS5.1.mkv")), 320);
        QCOMPARE(smartQualityScore(S("Film.1080p.BluRay.dts.x264.mkv")), 335);
        QCOMPARE(smartQualityScore(S("Atmosphere.2020.720p.WEB.mkv")), 210);
        QCOMPARE(smartQualityScore(S("Film.1920x1080.HDRip.mkv")), 300);
    }

    void itemPartEdgeCases() {
        auto itemWithBase = [](const QString &name, const QString &base) {
            LibraryItem it = prepareItems({magnet(1, name, S("Ready"), 4, 1000, 1000, {MFile{0, name + S(".mkv"), name + S(".mkv"), false, 1000, S("https://host/1")}})}).first();
            it.baseTitle = base;
            return it;
        };
        QCOMPARE(itemPart(itemWithBase(S("Rocky IV (1985) 1080p"), S("Rocky"))), std::optional<int>(4));
        QCOMPARE(itemPart(itemWithBase(S("Тачки 2 / Cars 2 (2011) BDRip"), S("Тачки"))), std::optional<int>(2));
        QCOMPARE(itemPart(itemWithBase(S("Тачки 2 / Cars 2 (2011) BDRip"), S("Cars"))), std::optional<int>(2));
        QCOMPARE(itemPart(itemWithBase(S("X-Men Days of Future Past (2014)"), S("X-Men"))), std::nullopt);
        QCOMPARE(itemPart(itemWithBase(S("X-Men 3 (2006)"), S("X-Men"))), std::optional<int>(3));
        QCOMPARE(itemPart(itemWithBase(S("Dune Part 2 (2024)"), S("Dune"))), std::optional<int>(2));
        QCOMPARE(itemPart(itemWithBase(S("Фильм Часть 3 (2020)"), S("Фильм"))), std::optional<int>(3));
        QCOMPARE(itemPart(itemWithBase(S("Фильм 2-я часть (2020)"), S("Фильм"))), std::optional<int>(2));
        // Parentheses & regex special chars in baseTitle
        QCOMPARE(itemPart(itemWithBase(S("Foo (Bar) 2 1080p"), S("Foo (Bar)"))), std::optional<int>(2));
        QCOMPARE(itemPart(itemWithBase(S("A+B [C] IV 1080p"), S("A+B [C]"))), std::optional<int>(4));
        QCOMPARE(itemPart(itemWithBase(S("Test.Title 2 WEB-DL"), S("Test.Title"))), std::optional<int>(2));
        // Boundary checks
        QCOMPARE(itemPart(itemWithBase(S("MyRocky IV (1985)"), S("Rocky"))), std::nullopt);
        QCOMPARE(itemPart(itemWithBase(S("Rocky 123 (1985)"), S("Rocky"))), std::nullopt);
        QCOMPARE(itemPart(itemWithBase(S("Rocky IVX (1985)"), S("Rocky"))), std::nullopt);
        QCOMPARE(itemPart(itemWithBase(S("Rocky IIa (1985)"), S("Rocky"))), std::nullopt);
        QCOMPARE(itemPart(itemWithBase(S("MyRocky Rocky 2 (1979)"), S("Rocky"))), std::optional<int>(2));
        QCOMPARE(itemPart(itemWithBase(S("rocky iv 1080p"), S("Rocky"))), std::optional<int>(4));
        QCOMPARE(itemPart(itemWithBase(S("Rocky"), S("Rocky"))), std::nullopt);
    }

    void parseLibraryCachedMetaFields() {
        QJsonObject meta;
        meta.insert(S("title"), S("Унесённые призраками"));
        meta.insert(S("title_ru"), S("Унесённые призраками"));
        meta.insert(S("original"), S("Spirited Away"));
        meta.insert(S("year"), 2001);
        meta.insert(S("kind"), S("movie"));
        meta.insert(S("source"), S("tmdb"));
        meta.insert(S("poster"), S("/api/poster/img/w500/spirited.jpg"));
        meta.insert(S("animation"), true);
        meta.insert(S("lang"), S("ja"));
        QJsonObject m;
        m.insert(S("id"), 42);
        m.insert(S("name"), S("Spirited.Away.2001.1080p"));
        m.insert(S("status"), S("Ready"));
        m.insert(S("statusCode"), 4);
        m.insert(S("meta"), meta);
        QJsonObject root;
        root.insert(S("magnets"), QJsonArray{m});
        const QList<Magnet> parsed = parseLibrary(root);
        QCOMPARE(parsed.size(), 1);
        QCOMPARE(parsed[0].meta.poster, S("/api/poster/img/w500/spirited.jpg"));
        QCOMPARE(parsed[0].meta.titleRu, S("Унесённые призраками"));
        QCOMPARE(parsed[0].meta.animation, std::optional<bool>(true));
        QCOMPARE(parsed[0].meta.lang, S("ja"));
    }

    void benchmark500Releases() {
        QList<Magnet> list;
        list.reserve(500);
        for (int i = 1; i <= 500; ++i) {
            const int film = i % 100;
            const int year = 2000 + (film % 25);
            const char *res = (i % 5 == 0) ? "2160p REMUX" : (i % 5 == 1) ? "1080p BluRay" : (i % 5 == 2) ? "1080p WEB-DL" : (i % 5 == 3) ? "720p" : "480p";
            const QString name = QStringLiteral("Film %1 (%2) %3").arg(film).arg(year).arg(QLatin1String(res));
            const qint64 sz = qint64(i % 5 + 1) * 5000000000LL;
            list << magnet(i, name, S("Ready"), 4, sz, sz, {MFile{0, name + S(".mkv"), name + S(".mkv"), false, sz, S("https://host/%1").arg(i)}});
        }
        QElapsedTimer timer;
        timer.start();
        const QList<LibraryItem> prepared = prepareItems(list);
        const qint64 t1 = timer.nsecsElapsed();
        const auto [shown, versions] = groupVersions(prepared, {}, VersionGrouping::AllMovieEditions);
        const qint64 t2 = timer.nsecsElapsed();
        int sortedCount = 0;
        for (auto it = versions.constBegin(); it != versions.constEnd(); ++it)
            sortedCount += int(sortVersions(it.value()).size());
        const qint64 t3 = timer.nsecsElapsed();
        qInfo("Desktop Core 500 releases: prepare=%.2fms group=%.2fms sort=%.2fms total=%.2fms (shown=%lld groups=%lld sorted=%d)",
              t1 / 1e6, (t2 - t1) / 1e6, (t3 - t2) / 1e6, t3 / 1e6,
              qlonglong(shown.size()), qlonglong(versions.size()), sortedCount);
        QCOMPARE(shown.size(), 100);
        // Verify single-pass category grouping equivalence with per-category grouping
        auto catOf = [](const LibraryItem &it) { return it.playable.isMovie() ? 1 : 2; };
        QList<LibraryItem> byCat[3];
        for (const auto &it : prepared) byCat[catOf(it)] << it;
        int oldCounts[3] = {};
        for (int k = 1; k < 3; ++k) oldCounts[k] = int(groupVersions(byCat[k], {}, VersionGrouping::AllMovieEditions).first.size());
        QHash<qint64, qint64> roots;
        for (auto it = versions.constBegin(); it != versions.constEnd(); ++it)
            for (const auto &ver : it.value()) roots.insert(ver.m.id, it.key());
        QSet<qint64> seen[3];
        int newCounts[3] = {};
        for (const auto &it : prepared) {
            const int c = catOf(it);
            const qint64 r = roots.value(it.m.id, it.m.id);
            if (!seen[c].contains(r)) { seen[c].insert(r); ++newCounts[c]; }
        }
        QCOMPARE(newCounts[1], oldCounts[1]);
        QCOMPARE(newCounts[2], oldCounts[2]);
    }

    void collectionParityAndEnglishTileTitle() {
        const Magnet col = magnet(101, S("Jumanji: Кинотрилогия"), S("Ready"), 4, 4000000000LL, 4000000000LL, {
            aiFile(0, S("Jumanji (1995)/01.mkv"), 2000000000LL),
            aiFile(1, S("Jumanji - Welcome to the Jungle (2017)/02.mkv"), 2000000000LL)
        });
        const LibraryItem colItem = prepareItems({col}).first();
        QVERIFY(isCollection(colItem.playable, &colItem.m));
        QCOMPARE(collectionKind(3, S("Джуманджи: Кинотрилогия")), CollectionKind::Trilogy);

        Magnet enCol = col;
        enCol.name = S("Jumanji: Trilogy");
        const LibraryItem enItem = prepareItems({enCol}).first();
        QCOMPARE(tileTitle(enItem, [](const QString &) -> std::optional<QString> { return S("Джуманджи"); }), S("Джуманджи"));

        Magnet ruCol = col;
        ruCol.id = 102;
        ruCol.name = S("Джуманджи: Кинотрилогия");
        const LibraryItem ruItem = prepareItems({ruCol}).first();
        QCOMPARE(tileTitle(ruItem, [](const QString &) -> std::optional<QString> { return S("Джуманджи: Зов джунглей"); }), ruItem.baseTitle);
    }

    void collectionFallbackCandidatesSkipsBonusesDuplicatesAndLimitsToThree() {
        const Magnet col = magnet(500, S("Marvel Cinematic Universe Collection (2008-2025)"), S("Ready"), 4, 50000000000LL, 50000000000LL, {
            aiFile(0, S("00. Bonus - Making Of.mkv"), 1500),
            aiFile(1, S("00. Удалённые сцены.mkv"), 1500),
            aiFile(2, S("Extras/Featurette.mkv"), 1500),
            aiFile(3, S("01. Iron Man (2008) 1080p.mkv"), 4000),
            aiFile(4, S("Iron.Man.2008.2160p.HDR.mkv"), 4500),
            aiFile(5, S("02. The Incredible Hulk (2008).mkv"), 4000),
            aiFile(6, S("03. Iron Man 2 (2010).mkv"), 4000),
            aiFile(7, S("04. Thor (2011).mkv"), 4000)
        });
        const LibraryItem item = prepareItems({col}).first();
        QVERIFY(isCollection(item.playable, &item.m));
        const auto candidates = collectionFallbackCandidates(item);
        QCOMPARE(candidates.size(), 3);
        QCOMPARE(candidates[0].path, S("01. Iron Man (2008) 1080p.mkv"));
        QCOMPARE(candidates[1].path, S("02. The Incredible Hulk (2008).mkv"));
        QCOMPARE(candidates[2].path, S("03. Iron Man 2 (2010).mkv"));

        // Same title with different years stays distinct (remake).
        const Magnet remakes = magnet(501, S("Dune Collection"), S("Ready"), 4, 10000000000LL, 10000000000LL, {
            aiFile(0, S("01. Dune (1984).mkv"), 4000),
            aiFile(1, S("02. Dune (2021).mkv"), 4000)
        });
        const auto remakeCandidates = collectionFallbackCandidates(prepareItems({remakes}).first());
        QCOMPARE(remakeCandidates.size(), 2);
        QCOMPARE(remakeCandidates[0].path, S("01. Dune (1984).mkv"));
        QCOMPARE(remakeCandidates[1].path, S("02. Dune (2021).mkv"));

        // Non-collection returns empty list.
        const Magnet movie = magnet(502, S("Inception (2010)"), S("Ready"), 4, 4000000000LL, 4000000000LL, {
            aiFile(0, S("Inception.2010.mkv"), 4000)
        });
        QVERIFY(collectionFallbackCandidates(prepareItems({movie}).first()).isEmpty());
        const Magnet series = magnet(503, S("Show S01"), S("Ready"), 4, 4000000000LL, 4000000000LL, {
            aiFile(0, S("Show/Show.S01E01.mkv"), 500),
            aiFile(1, S("Show/Show.S01E02.mkv"), 500)
        });
        QVERIFY(collectionFallbackCandidates(prepareItems({series}).first()).isEmpty());
    }

    void librarySortingTitleCollationNumbersYoAndUnicode() {
        // Порядок: цифры → кириллица → латиница, Е → Ё → Ж, естественный порядок чисел.
        const QStringList shuffled = {
            S("Avatar"),
            S("Жук"),
            S("Фильм 10"),
            S("Ёж"),
            S("Еда"),
            S("Фильм 2"),
            S("101 далматинец"),
            S("аватар"),
            S("12 обезьян"),
            S("alpha")
        };
        QStringList sorted = shuffled;
        std::sort(sorted.begin(), sorted.end(), [](const QString &a, const QString &b) {
            return compareLibraryTitles(a, b) < 0;
        });
        const QStringList expected = {
            S("12 обезьян"),
            S("101 далматинец"),
            S("аватар"),
            S("Еда"),
            S("Ёж"),
            S("Жук"),
            S("Фильм 2"),
            S("Фильм 10"),
            S("alpha"),
            S("Avatar")
        };
        QCOMPARE(sorted, expected);

        // Эквивалентные формы Unicode (NFC vs NFD) и регистр должны сравниваться одинаково.
        QCOMPARE(compareLibraryTitles(S("Ёж"), QString::fromUtf8("\xD0\x95\xCC\x88\xD0\xB6")), 0);
        QCOMPARE(compareLibraryTitles(S("ёж"), QString::fromUtf8("\xD0\xB5\xCC\x88\xD0\xB6")), 0);
        QCOMPARE(compareLibraryTitles(S("Йод"), QString::fromUtf8("\xD0\x98\xCC\x86\xD0\xBE\xD0\xB4")), 0);
        QCOMPARE(compareLibraryTitles(S("Café"), QString::fromUtf8("Cafe\xCC\x81")), 0);
        QCOMPARE(compareLibraryTitles(S("Фильм 02"), S("Фильм 2")), 0);
        QVERIFY(compareLibraryTitles(S("Е"), S("Ё")) < 0);
        QVERIFY(compareLibraryTitles(S("Ё"), S("Ж")) < 0);
    }

    void librarySortingAllModesPartialDatesShuffleAndLegacyServer() {
        auto makeMovie = [](qint64 id, const QString &name, qint64 size, bool fav, std::optional<qint64> addedAt,
                            bool mine = false, const QString &edition = {}) {
            Magnet m = magnet(id, name, S("Ready"), 4, size, size, {
                MFile{0, name + S(".mkv"), name + S(".mkv"), false, size, S("https://host/%1").arg(id)}
            });
            m.favorite = fav;
            m.mine = mine;
            m.addedAt = addedAt;
            if (!edition.isEmpty()) m.meta.edition = edition;
            return m;
        };

        // Проверка разбора опционального addedAt (старый сервер без поля и невалидные значения).
        const auto parsed = parseLibrary(json("{\n"
            "\"magnets\": [\n"
            "  { \"id\": 1, \"name\": \"Old Server Movie\", \"statusCode\": 4 },\n"
            "  { \"id\": 2, \"name\": \"Valid Date Movie\", \"statusCode\": 4, \"addedAt\": 1700000000000 },\n"
            "  { \"id\": 3, \"name\": \"Zero Date Movie\", \"statusCode\": 4, \"addedAt\": 0 },\n"
            "  { \"id\": 4, \"name\": \"Negative Date Movie\", \"statusCode\": 4, \"addedAt\": -5 },\n"
            "  { \"id\": 5, \"name\": \"String Date Movie\", \"statusCode\": 4, \"addedAt\": \"1700000000000\" }\n"
            "] }"));
        QCOMPARE(parsed.size(), 5);
        QVERIFY(!parsed[0].addedAt.has_value());
        QCOMPARE(parsed[1].addedAt.value(), 1700000000000LL);
        QVERIFY(!parsed[2].addedAt.has_value());
        QVERIFY(!parsed[3].addedAt.has_value());
        QVERIFY(!parsed[4].addedAt.has_value());

        // Старый сервер (без addedAt у всей выдачи): hasAddedAt == false, сортировка Newest идёт по max ID версии desc.
        const QList<LibraryItem> legacyItems = prepareItems({
            makeMovie(10, S("Film A"), 1000, false, std::nullopt),
            makeMovie(50, S("Film A"), 2000, false, std::nullopt),
            makeMovie(30, S("Film B"), 5000, false, std::nullopt)
        });
        const auto legacyRes = groupAndSortLibrary(
            legacyItems, LibrarySort::Newest,
            [](const LibraryItem &it) { return it.baseTitle; }, {}, VersionGrouping::AllMovieEditions);
        QVERIFY(!legacyRes.hasAddedAt);
        QCOMPARE(legacyRes.shown.size(), 2);
        QCOMPARE(legacyRes.shown[0].m.id, 10LL); // группа {10, 50}: стабильный ID=10, maxVersionId=50 > 30
        QCOMPARE(legacyRes.shown[1].m.id, 30LL);

        // Смешанные даты, равные ключи, две версии фильма с разными edition (AllMovieEditions объединяет в каталоге, SameEdition разделяет).
        const QList<Magnet> base = {
            makeMovie(20, S("Ёж 2020"), 500, false, 1000LL, true),
            makeMovie(10, S("Ёж 2020"), 9000, true, 3000LL, false, S("extended")), // избранная и новейшая, но не mine
            makeMovie(40, S("Еда 2020"), 3000, false, 2000LL, true),
            makeMovie(30, S("Alpha 2020"), 9000, false, std::nullopt, true),     // без даты, равный maxSize=9000 с группой {10,20}
            makeMovie(60, S("Film 10 2020"), 1000, false, std::nullopt, true),  // без даты, id 60 > 30
            makeMovie(50, S("Film 2 2020"), 1000, true, 2000LL, true)           // дата 2000 равна Еда(40) → tie-break stableId: 40 < 50
        };
        const QList<LibraryItem> ordered = prepareItems(base);
        const QList<LibraryItem> permuted = prepareItems({base[4], base[1], base[5], base[0], base[3], base[2]});
        auto titleFn = [](const LibraryItem &it) { return it.baseTitle; };
        auto idsOf = [](const QList<LibraryItem> &l) {
            QList<qint64> ids;
            for (const auto &it : l) ids << it.m.id;
            return ids;
        };

        // 1. Title: избранное НЕ влияет; порядок: Еда(40) → Ёж(10) → Alpha(30) → Film 2(50) → Film 10(60)
        const auto rTitle1 = groupAndSortLibrary(ordered, LibrarySort::Title, titleFn);
        const auto rTitle2 = groupAndSortLibrary(permuted, LibrarySort::Title, titleFn);
        QVERIFY(rTitle1.hasAddedAt);
        QCOMPARE(idsOf(rTitle1.shown), (QList<qint64>{40, 10, 30, 50, 60}));
        QCOMPARE(idsOf(rTitle2.shown), idsOf(rTitle1.shown));
        QCOMPARE(idsOf(rTitle1.versions.value(10)), idsOf(rTitle2.versions.value(10)));

        // SameEdition сохраняет разбиение версий для воспроизведения.
        const auto sameEd = groupVersions(canonicalLibraryOrder(ordered), {}, VersionGrouping::SameEdition);
        QCOMPARE(sameEd.first.size(), 6);

        // 2. Newest: с датой первыми (3000 → 2000 tie 40<50), затем без даты по maxVersionId desc (60 → 30)
        const auto rNew1 = groupAndSortLibrary(ordered, LibrarySort::Newest, titleFn);
        const auto rNew2 = groupAndSortLibrary(permuted, LibrarySort::Newest, titleFn);
        QCOMPARE(idsOf(rNew1.shown), (QList<qint64>{10, 40, 50, 60, 30}));
        QCOMPARE(idsOf(rNew2.shown), idsOf(rNew1.shown));

        // 3. Size: maxSize desc (9000 tie 10<30 → 3000 → 1000 tie 50<60 → 500? у 10,20 maxSize=9000)
        const auto rSize1 = groupAndSortLibrary(ordered, LibrarySort::Size, titleFn);
        const auto rSize2 = groupAndSortLibrary(permuted, LibrarySort::Size, titleFn);
        QCOMPARE(idsOf(rSize1.shown), (QList<qint64>{10, 30, 40, 50, 60}));
        QCOMPARE(idsOf(rSize2.shown), idsOf(rSize1.shown));

        // 4. Favorites: сначала группы с хотя бы одной избранной версией ({10,20} и 50), затем остальные, внутри — по названию
        const auto rFav1 = groupAndSortLibrary(ordered, LibrarySort::Favorites, titleFn);
        const auto rFav2 = groupAndSortLibrary(permuted, LibrarySort::Favorites, titleFn);
        QCOMPARE(idsOf(rFav1.shown), (QList<qint64>{10, 50, 40, 30, 60}));
        QCOMPARE(idsOf(rFav2.shown), idsOf(rFav1.shown));

        // Смена режима НЕ меняет состав группы и её представителя.
        QCOMPARE(rTitle1.shown[1].m.id, 10LL);
        QCOMPARE(idsOf(rNew1.versions.value(10)), idsOf(rTitle1.versions.value(10)));
        QCOMPARE(idsOf(rSize1.versions.value(10)), idsOf(rTitle1.versions.value(10)));
        QCOMPARE(idsOf(rFav1.versions.value(10)), idsOf(rTitle1.versions.value(10)));

        // После фильтра «Мои фильмы» (mine) версия 10 отсеивается — группа «Ёж» считается только по версии 20 (date=1000, size=500, not fav).
        QList<LibraryItem> mineFiltered;
        for (const auto &it : ordered) if (it.m.mine) mineFiltered << it;
        const auto rMineNew = groupAndSortLibrary(mineFiltered, LibrarySort::Newest, titleFn);
        QCOMPARE(idsOf(rMineNew.shown), (QList<qint64>{40, 50, 20, 60, 30}));
        const auto rMineFav = groupAndSortLibrary(mineFiltered, LibrarySort::Favorites, titleFn);
        QCOMPARE(idsOf(rMineFav.shown), (QList<qint64>{50, 40, 20, 30, 60}));

        // Поиск продолжает находить отфильтрованную группу.
        QList<LibraryItem> searchFiltered;
        for (const auto &it : ordered) if (matchesLibrarySearch(it, it.baseTitle, S("еж"))) searchFiltered << it;
        const auto rSearch = groupAndSortLibrary(searchFiltered, LibrarySort::Title, titleFn);
        QCOMPARE(idsOf(rSearch.shown), (QList<qint64>{10}));
        QCOMPARE(rSearch.versions.value(10).size(), 2);
    }

    void filmSourcesBidirectionalAcrossCollectionsAndStandalone() {
        Magnet solo;
        solo.id = 1; solo.name = S("Dune.2021.2160p.Remux.mkv"); solo.status = S("Ready"); solo.statusCode = 4;
        solo.size = solo.downloaded = 40'000'000'000LL; solo.tid = S("tmdb:movie:438631");
        solo.files = {MFile{0, S("Dune.2021.2160p.Remux.mkv"), S("Dune.2021.2160p.Remux.mkv"), false, 40'000'000'000LL, S("https://ad/1")}};

        Magnet colA;
        colA.id = 2; colA.name = S("Dune Trilogy"); colA.status = S("Ready"); colA.statusCode = 4;
        colA.size = colA.downloaded = 30'000'000'000LL; colA.tid = S("tmdb:movie:999999");
        colA.aiTitle = AiTitle{S("Dune Trilogy"), std::nullopt, S("m"), 1, S("accepted"), S("collection"), false, std::nullopt, std::nullopt, std::nullopt, S("m:dune_trilogy")};
        colA.files = {
            MFile{0, S("01. Dune (2021) 1080p.BDRip.mkv"), S("ColA/01. Dune (2021) 1080p.BDRip.mkv"), false, 8'000'000'000LL, S("https://ad/2a"), S("tmdb:movie:438631")},
            MFile{1, S("02. Dune Part Two (2024) 1080p.mkv"), S("ColA/02. Dune Part Two (2024) 1080p.mkv"), false, 9'000'000'000LL, S("https://ad/2b"), S("tmdb:movie:693134")}
        };

        Magnet colB;
        colB.id = 3; colB.name = S("SciFi Anthology Collection"); colB.status = S("Ready"); colB.statusCode = 4;
        colB.size = colB.downloaded = 40'000'000'000LL;
        colB.aiTitle = AiTitle{S("SciFi Anthology Collection"), std::nullopt, S("m"), 1, S("accepted"), S("collection"), false, std::nullopt, std::nullopt, std::nullopt, S("m:scifi_col")};
        colB.files = {
            MFile{0, S("01. Arrival (2016) 720p.mkv"), S("ColB/01. Arrival (2016) 720p.mkv"), false, 4'000'000'000LL, S("https://ad/3a"), S("tmdb:movie:329865")},
            MFile{1, S("02. Interstellar (2014) 720p.mkv"), S("ColB/02. Interstellar (2014) 720p.mkv"), false, 5'000'000'000LL, S("https://ad/3b"), S("tmdb:movie:157336")},
            MFile{2, S("03. Dune (2021) 720p.WEB-DL.mkv"), S("ColB/03. Dune (2021) 720p.WEB-DL.mkv"), false, 3'500'000'000LL, S("https://ad/3c"), S("tmdb:movie:438631")}
        };

        const QList<LibraryItem> items = prepareItems({solo, colA, colB});
        auto keysOf = [](const QList<FilmSource> &list) {
            QSet<QString> s;
            for (const auto &src : list) s.insert(watchKey(src.item.m.id, src.file));
            return s;
        };
        const QSet<QString> expected{
            watchKey(1, items[0].m.files[0]),
            watchKey(2, items[1].m.files[0]),
            watchKey(3, items[2].m.files[2])
        };
        const auto fromSolo = findFilmSources(items, items[0], items[0].m.files[0]);
        QCOMPARE(keysOf(fromSolo), expected);
        QCOMPARE(fromSolo.size(), 3);
        const auto fromColA = findFilmSources(items, items[1], items[1].m.files[0]);
        QCOMPARE(keysOf(fromColA), expected);
        QCOMPARE(fromColA.size(), 3);
        const auto fromColB = findFilmSources(items, items[2], items[2].m.files[2]);
        QCOMPARE(keysOf(fromColB), expected);
        QCOMPARE(fromColB.size(), 3);
        // Tiles stay separate between standalone movie and collections
        QCOMPARE(groupVersions(items).first.size(), 3);
    }

    void filmSourcesIdsTmdbConflictSeriesAndCollectionIds() {
        Magnet soloCid;
        soloCid.id = 10; soloCid.name = S("Secret Film"); soloCid.status = S("Ready"); soloCid.statusCode = 4;
        soloCid.size = soloCid.downloaded = 5'000'000'000LL;
        soloCid.aiTitle = AiTitle{S("Secret Film"), std::nullopt, S("m"), 1, S("accepted"), S("movie"), false, std::nullopt, std::nullopt, std::nullopt, S("m:secret")};
        soloCid.files = {MFile{0, S("Secret.mkv"), S("Secret.mkv"), false, 5'000'000'000LL, S("https://ad/10")}};

        Magnet colCid;
        colCid.id = 11; colCid.name = S("Mystery Pack"); colCid.status = S("Ready"); colCid.statusCode = 4;
        colCid.size = colCid.downloaded = 12'000'000'000LL; colCid.tid = S("tmdb:movie:111111");
        colCid.aiTitle = AiTitle{S("Mystery Pack"), std::nullopt, S("m"), 1, S("accepted"), S("collection"), false, std::nullopt, std::nullopt, std::nullopt, S("m:pack")};
        colCid.files = {
            MFile{0, S("Part A.mkv"), S("Pack/Part A.mkv"), false, 5'000'000'000LL, S("https://ad/11a"), S("cid:m:secret")},
            MFile{1, S("Part B.mkv"), S("Pack/Part B.mkv"), false, 5'000'000'000LL, S("https://ad/11b")}
        };

        Magnet conflictMovie;
        conflictMovie.id = 12; conflictMovie.name = S("Secret Film 2020"); conflictMovie.status = S("Ready"); conflictMovie.statusCode = 4;
        conflictMovie.size = conflictMovie.downloaded = 5'000'000'000LL; conflictMovie.tid = S("tmdb:movie:222222");
        conflictMovie.aiTitle = AiTitle{S("Secret Film"), std::nullopt, S("m"), 1, S("accepted"), S("movie"), false, std::nullopt, 2020, std::nullopt, S("m:secret")};
        conflictMovie.files = {MFile{0, S("Secret.2020.mkv"), S("Secret.2020.mkv"), false, 5'000'000'000LL, S("https://ad/12")}};

        Magnet baseMovie;
        baseMovie.id = 13; baseMovie.name = S("Secret Film 2020"); baseMovie.status = S("Ready"); baseMovie.statusCode = 4;
        baseMovie.size = baseMovie.downloaded = 6'000'000'000LL; baseMovie.tid = S("tmdb:movie:333333");
        baseMovie.aiTitle = AiTitle{S("Secret Film"), std::nullopt, S("m"), 1, S("accepted"), S("movie"), false, std::nullopt, 2020, std::nullopt, S("m:secret")};
        baseMovie.files = {MFile{0, S("Secret.2020.4K.mkv"), S("Secret.2020.4K.mkv"), false, 6'000'000'000LL, S("https://ad/13")}};

        Magnet tvItem;
        tvItem.id = 14; tvItem.name = S("Secret Film 2020"); tvItem.status = S("Ready"); tvItem.statusCode = 4;
        tvItem.size = tvItem.downloaded = 6'000'000'000LL; tvItem.tid = S("tmdb:tv:444444");
        tvItem.files = {MFile{0, S("Secret.2020.mkv"), S("Secret.2020.mkv"), false, 6'000'000'000LL, S("https://ad/14")}};

        Magnet colSeriesPart;
        colSeriesPart.id = 15; colSeriesPart.name = S("Mixed Pack"); colSeriesPart.status = S("Ready"); colSeriesPart.statusCode = 4;
        colSeriesPart.size = colSeriesPart.downloaded = 12'000'000'000LL;
        colSeriesPart.aiTitle = AiTitle{S("Mixed Pack"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        colSeriesPart.files = {
            MFile{0, S("Part X.mkv"), S("Mix/Part X.mkv"), false, 5'000'000'000LL, S("https://ad/15a"), S("cid:s:show")},
            MFile{1, S("Part Y.mkv"), S("Mix/Part Y.mkv"), false, 5'000'000'000LL, S("https://ad/15b"), S("tmdb:movie:333333")}
        };

        const auto items = prepareItems({soloCid, colCid, conflictMovie, baseMovie, tvItem, colSeriesPart});
        auto keysOf = [](const QList<FilmSource> &list) {
            QSet<QString> s;
            for (const auto &src : list) s.insert(watchKey(src.item.m.id, src.file));
            return s;
        };
        const auto fromSoloCid = keysOf(findFilmSources(items, items[0], items[0].m.files[0]));
        QVERIFY(fromSoloCid.contains(watchKey(11, items[1].m.files[0])));
        QVERIFY(!fromSoloCid.contains(watchKey(11, items[1].m.files[1])));

        const auto fromBase = keysOf(findFilmSources(items, items[3], items[3].m.files[0]));
        QVERIFY(!fromBase.contains(watchKey(12, items[2].m.files[0])));
        QVERIFY(!fromBase.contains(watchKey(14, items[4].m.files[0])));
        QVERIFY(!fromBase.contains(watchKey(15, items[5].m.files[0])));
        QVERIFY(fromBase.contains(watchKey(15, items[5].m.files[1])));
        QVERIFY(findFilmSources(items, items[4], items[4].m.files[0]).isEmpty());
    }

    void filmSourcesFallbackTitleYearAmbiguityAndLegacyStandalone() {
        Magnet solo;
        solo.id = 20; solo.name = S("Начало 2010"); solo.status = S("Ready"); solo.statusCode = 4;
        solo.size = solo.downloaded = 10'000'000'000LL;
        solo.meta.title = S("Начало"); solo.meta.original = S("Inception"); solo.meta.year = 2010;
        solo.meta.kind = S("movie"); solo.meta.edition = S("default"); solo.meta.source = S("tmdb");
        solo.files = {MFile{0, S("Inception.2010.mkv"), S("Inception.2010.mkv"), false, 10'000'000'000LL, S("https://ad/20")}};

        Magnet colNoTid;
        colNoTid.id = 21; colNoTid.name = S("Nolan Collection"); colNoTid.status = S("Ready"); colNoTid.statusCode = 4;
        colNoTid.size = colNoTid.downloaded = 30'000'000'000LL;
        colNoTid.aiTitle = AiTitle{S("Nolan Collection"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        colNoTid.files = {
            MFile{0, S("01. Inception (2010) 1080p.mkv"), S("Nolan/01. Inception (2010) 1080p.mkv"), false, 8'000'000'000LL, S("https://ad/21a")},
            MFile{1, S("02. Inception (2012) 1080p.mkv"), S("Nolan/02. Inception (2012) 1080p.mkv"), false, 8'000'000'000LL, S("https://ad/21b")},
            MFile{2, S("03. Inception 1080p.mkv"), S("Nolan/03. Inception 1080p.mkv"), false, 8'000'000'000LL, S("https://ad/21c")}
        };

        auto keysOf = [](const QList<FilmSource> &list) {
            QSet<QString> s;
            for (const auto &src : list) s.insert(watchKey(src.item.m.id, src.file));
            return s;
        };
        const auto items = prepareItems({solo, colNoTid});
        QCOMPARE(keysOf(findFilmSources(items, items[0], items[0].m.files[0])),
                 (QSet<QString>{S("20|Inception.2010.mkv"), S("21|Nolan/01. Inception (2010) 1080p.mkv")}));

        // Ambiguous title+year blocks fallback
        Magnet ambA; ambA.id = 22; ambA.name = S("Crash 2004"); ambA.statusCode = 4; ambA.tid = S("tmdb:movie:1001");
        ambA.files = {MFile{0, S("Crash.2004.mkv"), S("Crash.2004.mkv"), false, 5'000'000'000LL, S("https://ad/22")}};
        Magnet ambB; ambB.id = 23; ambB.name = S("Crash 2004"); ambB.statusCode = 4; ambB.tid = S("tmdb:movie:1002");
        ambB.files = {MFile{0, S("Crash.2004.mkv"), S("Crash.2004.mkv"), false, 5'000'000'000LL, S("https://ad/23")}};
        Magnet ambCol; ambCol.id = 25; ambCol.name = S("Drama Pack"); ambCol.statusCode = 4;
        ambCol.aiTitle = AiTitle{S("Drama Pack"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        ambCol.files = {
            MFile{0, S("01. Crash (2004).mkv"), S("Pack/01. Crash (2004).mkv"), false, 4'000'000'000LL, S("https://ad/25a")},
            MFile{1, S("02. Other (2004).mkv"), S("Pack/02. Other (2004).mkv"), false, 4'000'000'000LL, S("https://ad/25b")}
        };
        const auto ambItems = prepareItems({ambA, ambB, ambCol});
        QCOMPARE(keysOf(findFilmSources(ambItems, ambItems[2], ambItems[2].m.files[0])),
                 (QSet<QString>{S("25|Pack/01. Crash (2004).mkv")}));

        // Legacy standalone group without year remains available; collection part without year does not join
        Magnet leg1; leg1.id = 26; leg1.name = S("Rare Film 1080p"); leg1.statusCode = 4;
        leg1.files = {MFile{0, S("Rare.1080p.mkv"), S("Rare.1080p.mkv"), false, 4'000'000'000LL, S("https://ad/26")}};
        Magnet leg2; leg2.id = 27; leg2.name = S("Rare Film 720p"); leg2.statusCode = 4;
        leg2.files = {MFile{0, S("Rare.720p.mkv"), S("Rare.720p.mkv"), false, 2'000'000'000LL, S("https://ad/27")}};
        Magnet legCol; legCol.id = 28; legCol.name = S("Rare Pack"); legCol.statusCode = 4;
        legCol.aiTitle = AiTitle{S("Rare Pack"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        legCol.files = {
            MFile{0, S("01. Rare Film.mkv"), S("RarePack/01. Rare Film.mkv"), false, 4'000'000'000LL, S("https://ad/28a")},
            MFile{1, S("02. Other Film.mkv"), S("RarePack/02. Other Film.mkv"), false, 4'000'000'000LL, S("https://ad/28b")}
        };
        const auto legItems = prepareItems({leg1, leg2, legCol});
        QCOMPARE(keysOf(findFilmSources(legItems, legItems[0], legItems[0].m.files[0])),
                 (QSet<QString>{S("26|Rare.1080p.mkv"), S("27|Rare.720p.mkv")}));
    }

    void filmSourcesEditionsAndBonuses() {
        Magnet theatrical; theatrical.id = 30; theatrical.name = S("Blade Runner 1982 Theatrical"); theatrical.statusCode = 4; theatrical.tid = S("tmdb:movie:78");
        theatrical.meta.title = S("Blade Runner"); theatrical.meta.year = 1982; theatrical.meta.edition = S("theatrical"); theatrical.meta.source = S("tmdb");
        theatrical.files = {MFile{0, S("BR.mkv"), S("BR.mkv"), false, 10'000'000'000LL, S("https://ad/30")}};

        Magnet extended; extended.id = 31; extended.name = S("Blade Runner 1982 Extended"); extended.statusCode = 4; extended.tid = S("tmdb:movie:78");
        extended.meta.title = S("Blade Runner"); extended.meta.year = 1982; extended.meta.edition = S("extended"); extended.meta.source = S("tmdb");
        extended.files = {MFile{0, S("BR.Ext.mkv"), S("BR.Ext.mkv"), false, 12'000'000'000LL, S("https://ad/31")}};

        Magnet colWithBonus; colWithBonus.id = 32; colWithBonus.name = S("SciFi Pack"); colWithBonus.statusCode = 4;
        colWithBonus.aiTitle = AiTitle{S("SciFi Pack"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        colWithBonus.files = {
            MFile{0, S("Blade.Runner.1982.Extended.1080p.mkv"), S("SciFi/Blade.Runner.1982.Extended.1080p.mkv"), false, 10'000'000'000LL, S("https://ad/32a"), S("tmdb:movie:78")},
            MFile{1, S("Blade.Runner.1982.Trailer.mkv"), S("SciFi/Extras/Blade.Runner.1982.Trailer.mkv"), false, 500'000'000LL, S("https://ad/32b"), S("tmdb:movie:78")},
            MFile{2, S("Other.1982.mkv"), S("SciFi/Other.1982.mkv"), false, 10'000'000'000LL, S("https://ad/32c"), S("tmdb:movie:79")}
        };
        const auto items = prepareItems({theatrical, extended, colWithBonus});
        auto keysOf = [](const QList<FilmSource> &list) {
            QSet<QString> s;
            for (const auto &src : list) s.insert(watchKey(src.item.m.id, src.file));
            return s;
        };
        QCOMPARE(keysOf(findFilmSources(items, items[0], items[0].m.files[0], VersionGrouping::SameEdition)),
                 (QSet<QString>{S("30|BR.mkv")}));
        QCOMPARE(keysOf(findFilmSources(items, items[1], items[1].m.files[0], VersionGrouping::SameEdition)),
                 (QSet<QString>{S("31|BR.Ext.mkv"), S("32|SciFi/Blade.Runner.1982.Extended.1080p.mkv")}));
        QCOMPARE(keysOf(findFilmSources(items, items[0], items[0].m.files[0], VersionGrouping::AllMovieEditions)),
                 (QSet<QString>{S("30|BR.mkv"), S("31|BR.Ext.mkv"), S("32|SciFi/Blade.Runner.1982.Extended.1080p.mkv")}));
        QVERIFY(findFilmSources(items, items[2], items[2].m.files[1]).isEmpty());
    }

    void filmSourcesExcludeParentFolderYearForCollectionParts() {
        Magnet solo;
        solo.id = 50; solo.name = S("The Gift 2021"); solo.status = S("Ready"); solo.statusCode = 4;
        solo.size = solo.downloaded = 6'000'000'000LL;
        solo.meta.title = S("The Gift"); solo.meta.original = S("The Gift"); solo.meta.year = 2021;
        solo.meta.kind = S("movie"); solo.meta.edition = S("default"); solo.meta.source = S("tmdb");
        solo.files = {MFile{0, S("The.Gift.2021.1080p.mkv"), S("The.Gift.2021.1080p.mkv"), false, 6'000'000'000LL, S("https://ad/50")}};

        // Only parent folder has 2021; file itself has no tid and no year
        Magnet colFolderYearOnly;
        colFolderYearOnly.id = 51; colFolderYearOnly.name = S("Bundle 2021 [1080p]"); colFolderYearOnly.status = S("Ready"); colFolderYearOnly.statusCode = 4;
        colFolderYearOnly.size = colFolderYearOnly.downloaded = 12'000'000'000LL;
        colFolderYearOnly.aiTitle = AiTitle{S("Bundle 2021"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        colFolderYearOnly.files = {
            MFile{0, S("The Gift.mkv"), S("Bundle 2021/The Gift.mkv"), false, 6'000'000'000LL, S("https://ad/51a")},
            MFile{1, S("Other.mkv"), S("Bundle 2021/Other.mkv"), false, 6'000'000'000LL, S("https://ad/51b")}
        };

        // Year in file.meta.year
        Magnet colMetaYear;
        colMetaYear.id = 52; colMetaYear.name = S("Bundle No Year"); colMetaYear.status = S("Ready"); colMetaYear.statusCode = 4;
        colMetaYear.size = colMetaYear.downloaded = 12'000'000'000LL;
        colMetaYear.aiTitle = AiTitle{S("Bundle No Year"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        MFile metaPart{0, S("The Gift.mkv"), S("Bundle/The Gift.mkv"), false, 6'000'000'000LL, S("https://ad/52a")};
        metaPart.meta = MediaMeta{};
        metaPart.meta.title = S("The Gift"); metaPart.meta.original = S("The Gift"); metaPart.meta.year = 2021;
        metaPart.meta.kind = S("movie"); metaPart.meta.edition = S("default"); metaPart.meta.source = S("tmdb");
        colMetaYear.files = {metaPart, MFile{1, S("Other.mkv"), S("Bundle/Other.mkv"), false, 6'000'000'000LL, S("https://ad/52b")}};

        // Year in file's own name
        Magnet colFileYear;
        colFileYear.id = 53; colFileYear.name = S("Anthology"); colFileYear.status = S("Ready"); colFileYear.statusCode = 4;
        colFileYear.size = colFileYear.downloaded = 12'000'000'000LL;
        colFileYear.aiTitle = AiTitle{S("Anthology"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        colFileYear.files = {
            MFile{0, S("The Gift (2021).mkv"), S("Anthology/The Gift (2021).mkv"), false, 6'000'000'000LL, S("https://ad/53a")},
            MFile{1, S("Other.mkv"), S("Anthology/Other.mkv"), false, 6'000'000'000LL, S("https://ad/53b")}
        };

        const auto items = prepareItems({solo, colFolderYearOnly, colMetaYear, colFileYear});
        auto keysOf = [](const QList<FilmSource> &list) {
            QSet<QString> s;
            for (const auto &src : list) s.insert(watchKey(src.item.m.id, src.file));
            return s;
        };
        const auto fromSolo = keysOf(findFilmSources(items, items[0], items[0].m.files[0]));
        QVERIFY(!fromSolo.contains(S("51|Bundle 2021/The Gift.mkv")));
        QVERIFY(fromSolo.contains(S("52|Bundle/The Gift.mkv")));
        QVERIFY(fromSolo.contains(S("53|Anthology/The Gift (2021).mkv")));
        QCOMPARE(keysOf(findFilmSources(items, items[1], items[1].m.files[0])), (QSet<QString>{S("51|Bundle 2021/The Gift.mkv")}));
        QVERIFY(keysOf(findFilmSources(items, items[2], items[2].m.files[0])).contains(S("50|The.Gift.2021.1080p.mkv")));
        QVERIFY(keysOf(findFilmSources(items, items[3], items[3].m.files[0])).contains(S("50|The.Gift.2021.1080p.mkv")));

        // Exact reliable ID still matches without year
        Magnet soloNoYear;
        soloNoYear.id = 54; soloNoYear.name = S("Timeless"); soloNoYear.status = S("Ready"); soloNoYear.statusCode = 4;
        soloNoYear.size = soloNoYear.downloaded = 5'000'000'000LL; soloNoYear.tid = S("tmdb:movie:555001");
        soloNoYear.files = {MFile{0, S("Timeless.mkv"), S("Timeless.mkv"), false, 5'000'000'000LL, S("https://ad/54")}};
        Magnet colNoYearWithId;
        colNoYearWithId.id = 55; colNoYearWithId.name = S("Pack"); colNoYearWithId.status = S("Ready"); colNoYearWithId.statusCode = 4;
        colNoYearWithId.size = colNoYearWithId.downloaded = 10'000'000'000LL;
        colNoYearWithId.aiTitle = AiTitle{S("Pack"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        colNoYearWithId.files = {
            MFile{0, S("Timeless.mkv"), S("Pack/Timeless.mkv"), false, 5'000'000'000LL, S("https://ad/55a"), S("tmdb:movie:555001")},
            MFile{1, S("Other.mkv"), S("Pack/Other.mkv"), false, 5'000'000'000LL, S("https://ad/55b")}
        };
        const auto idItems = prepareItems({soloNoYear, colNoYearWithId});
        QCOMPARE(keysOf(findFilmSources(idItems, idItems[0], idItems[0].m.files[0])),
                 (QSet<QString>{S("54|Timeless.mkv"), S("55|Pack/Timeless.mkv")}));
    }
};

QTEST_APPLESS_MAIN(ModelTest)
#include "ModelTest.moc"
