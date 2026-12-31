#include "AppDir.h"
#include "FakeServer.h"
#include "Library.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"

#include <QDateTime>
#include <QFile>
#include <QScopeGuard>
#include <QSemaphore>
#include <QTemporaryDir>
#include <QThreadPool>
#include <QUrlQuery>

using namespace suslik::app;
using namespace suslik::core;
using testutil::FakeServer;

class LibraryPosterTest : public QObject {
    Q_OBJECT

    QTemporaryDir m_appDir;

private slots:
    void initTestCase() {
        QVERIFY(m_appDir.isValid());
        qputenv("SUSLIK_APPDIR", m_appDir.path().toUtf8());
    }

    void fillsInYearForCachedPoster() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());

        const QString path = QStringLiteral("/api/poster/img/w500/blade-runner.jpg");
        const QString title = QStringLiteral("Blade Runner 2049");
        LibraryItem item;
        item.m.id = 42;
        item.m.name = title;
        item.posterQueries = {title};
        Store::of(QStringLiteral("posters")).put(posterCacheKey(title, item.m.id),
            QString::number(QDateTime::currentMSecsSinceEpoch()) + QLatin1Char('|') + path);

        FakeServer server;
        server.response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                          "{\"poster\":\"/api/poster/img/w500/blade-runner.jpg\",\"year\":\"2017\"}";
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            QCOMPARE(library.posterPath(item.posterQueries, item.m.id), path);
            QVERIFY(library.yearOf(item).isEmpty());
            QTRY_COMPARE(library.yearOf(item), QStringLiteral("2017"));
        }

        Store::resetForTests();
        {
            Library library(api, sync);
            QCOMPARE(library.posterPath(item.posterQueries, item.m.id), path);
            QCOMPARE(library.yearOf(item), QStringLiteral("2017"));
        }
        Store::resetForTests();
    }
    void refreshesPartialRoomMetadataWithoutLosingArtwork() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        LibraryItem movie;
        movie.m.tid = QStringLiteral("tmdb:movie:42");
        Store::of(QStringLiteral("hero_cache")).put(QStringLiteral("id:tmdb:movie:42|s0"),
            QString::number(QDateTime::currentMSecsSinceEpoch()) +
            QStringLiteral(R"(|{"title":"Film","title_ru":"  ","original":" Film OV ","backdrop":"/api/poster/img/w1280/a.jpg","details":{"cast":"Old Actor","country":"France","genres":["Drama"],"details_version":4}})"));
        FakeServer server;
        server.response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                          R"({"tid":"tmdb:movie:42","title":"Film","title_ru":"Film RU","original":"Film OV","cast":"Actor","country":"France","directors":"Director","genres":["Drama"],"details_version":4})";
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            const auto cachedHero = library.heroFor(movie);
            QVERIFY(cachedHero);
            QCOMPARE(cachedHero->backdrop, QStringLiteral("/api/poster/img/w1280/a.jpg"));
            QVERIFY(cachedHero->russianTitle.isEmpty());
            QCOMPARE(cachedHero->originalTitle, QStringLiteral("Film OV"));
            QTRY_COMPARE(library.heroFor(movie)->details.value("cast").toString(), QStringLiteral("Actor"));
            QCOMPARE(library.heroFor(movie)->details.value("country").toString(), QStringLiteral("France"));
            QCOMPARE(library.heroFor(movie)->details.value("directors").toString(), QStringLiteral("Director"));
            QCOMPARE(library.heroFor(movie)->details.value("genres").toStringList(), QStringList{"Drama"});
            QCOMPARE(server.requests.size(), 1);
        }
        Store::resetForTests();
        {
            Library library(api, sync);
            QCOMPARE(library.heroFor(movie)->details.value("cast").toString(), QStringLiteral("Actor"));
            QCOMPARE(library.heroFor(movie)->russianTitle, QStringLiteral("Film RU"));
            QCOMPARE(library.heroFor(movie)->originalTitle, QStringLiteral("Film OV"));
            QTest::qWait(50);
            QCOMPARE(server.requests.size(), 1);
        }
        Store::resetForTests();
    }

    void canonicalHeroBypassesCachedRemakeAndPreservesSeason() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const QString copy = QStringLiteral("Resident Evil");
        Store::of(QStringLiteral("hero_cache")).put(QStringLiteral("0|0|resident evil"),
            QString::number(QDateTime::currentMSecsSinceEpoch()) + QStringLiteral("|{\"year\":\"2026\",\"title\":\"Remake\"}"));

        FakeServer server;
        server.respond = [](const FakeServer::Request &request) {
            const QUrlQuery query(QUrl::fromEncoded(request.path));
            const bool season = query.queryItemValue(QStringLiteral("season")) == QStringLiteral("2");
            const QByteArray header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n";
            return FakeServer::Response{header + (season
                ? "{\"tid\":\"tmdb:tv:871\",\"type\":\"tv\",\"title\":\"Series\",\"year\":\"2024\"}"
                : "{\"tid\":\"tmdb:movie:871\",\"type\":\"movie\",\"title\":\"Original\",\"year\":\"2002\",\"poster\":\"/api/poster/img/w500/original.jpg\"}")};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        LibraryItem movie;
        movie.m.name = copy;
        movie.m.tid = QStringLiteral("tmdb:movie:871");
        movie.posterQueries = {copy};
        LibraryItem series = movie;
        series.m.tid = QStringLiteral("tmdb:tv:871");
        {
            Library library(api, sync);
            QVERIFY(!library.heroFor(movie));
            QTRY_COMPARE(library.heroFor(movie).value_or(Library::Hero{}).year, QStringLiteral("2002"));
            QCOMPARE(library.heroFor(movie)->poster, QStringLiteral("/api/poster/img/w500/original.jpg"));
            QVERIFY(!library.heroFor(series, 2));
            QTRY_COMPARE(library.heroFor(series, 2).value_or(Library::Hero{}).year, QStringLiteral("2024"));
        }

        QCOMPARE(server.requests.size(), 2);
        for (const auto &request : server.requests) {
            const QUrlQuery query(QUrl::fromEncoded(request.path));
            QVERIFY(query.hasQueryItem(QStringLiteral("tid")));
            QVERIFY(!query.hasQueryItem(QStringLiteral("q")));
        }
        Store::resetForTests();
        {
            Library library(api, sync);
            QCOMPARE(library.heroFor(movie).value_or(Library::Hero{}).year, QStringLiteral("2002"));
            QCOMPARE(library.heroFor(series, 2).value_or(Library::Hero{}).year, QStringLiteral("2024"));
            QCOMPARE(server.requests.size(), 2);
        }
        Store::resetForTests();
    }

    void collectionPartHeroKeepsCachedArtworkAndRequestsEachMagnet() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const QString fileName = QStringLiteral("Dune.1984.mkv");
        MFile file;
        file.name = file.path = fileName;
        LibraryItem first;
        first.m.id = 42;
        first.m.name = QStringLiteral("Dune Collection");
        first.m.meta.source = QStringLiteral("tmdb");
        first.m.meta.kind = QStringLiteral("collection");
        LibraryItem second = first;
        second.m.id = 43;
        const QString stamp = QString::number(QDateTime::currentMSecsSinceEpoch()) + QLatin1Char('|');
        Store::of(QStringLiteral("hero_cache")).put(QStringLiteral("part|0|dune.1984.mkv"),
            stamp + QStringLiteral(R"({"poster":"/api/poster/img/w500/cached.jpg","title_ru":"Cached","original":"Dune",
                "details":{"cast":"","country":"","directors":"","details_version":4}})"));

        FakeServer server;
        server.response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                          R"({"poster":"/api/poster/img/w500/fresh.jpg","title_ru":"Fresh"})";
        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        QCOMPARE(library.heroFor(first, 0, &file).value_or(Library::Hero{}).russianTitle, QStringLiteral("Cached"));
        QCOMPARE(library.heroFor(second, 0, &file).value_or(Library::Hero{}).russianTitle, QStringLiteral("Cached"));
        QTRY_COMPARE(library.heroFor(first, 0, &file).value_or(Library::Hero{}).russianTitle, QStringLiteral("Fresh"));
        QTRY_COMPARE(library.heroFor(second, 0, &file).value_or(Library::Hero{}).russianTitle, QStringLiteral("Fresh"));
        QSet<QString> magnets;
        for (const auto &request : server.requests) {
            const QUrl url(QString::fromUtf8(request.path));
            QCOMPARE(url.path(), QStringLiteral("/api/poster"));
            const QUrlQuery query(url);
            QCOMPARE(query.queryItemValue(QStringLiteral("part")), QStringLiteral("1"));
            QCOMPARE(query.queryItemValue(QStringLiteral("q")), fileName);
            magnets.insert(query.queryItemValue(QStringLiteral("magnetId")));
        }
        QCOMPARE(server.requests.size(), 2);
        QCOMPARE(magnets, (QSet<QString>{QStringLiteral("42"), QStringLiteral("43")}));
    }

    void roomFilmUsesTheSeasonOfTheFile() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        QFile snapshot(AppDir::file(QStringLiteral("library.json")));
        QVERIFY(snapshot.open(QIODevice::WriteOnly));
        const QByteArray libraryJson = R"({"magnets":[{
            "id":42,"name":"Series","statusCode":4,"tid":"tmdb:tv:871",
            "aiTitle":{"base":"Series","status":"accepted","canonical_id":"s:series:default"},"files":[
                {"name":"Series.S01E01.mkv","path":"Series/Series.S01E01.mkv"},
                {"name":"Series.S02E01.mkv","path":"Series/Series.S02E01.mkv"}
            ]
        }]})";
        QCOMPARE(snapshot.write(libraryJson), libraryJson.size());
        snapshot.close();

        const QString stamp = QString::number(QDateTime::currentMSecsSinceEpoch()) + QLatin1Char('|');
        auto &heroes = Store::of(QStringLiteral("hero_cache"));
        for (int season = 0; season <= 2; ++season) {
            heroes.put(QStringLiteral("id:tmdb:tv:871|s%1").arg(season), stamp +
                QStringLiteral(R"({"title":"Series","year":"%1","details":{"cast":"","country":"","directors":"","details_version":4}})")
                    .arg(2020 + season));
        }
        const QString poster = QStringLiteral("/api/poster/img/w500/series.jpg");
        Store::of(QStringLiteral("posters")).put(posterCacheKey(QStringLiteral("Series"), 42),
            stamp + poster + QStringLiteral("|2020"));
        Store::of(QStringLiteral("library_etag")).put(QStringLiteral("etag"), QStringLiteral("\"series\""));
        FakeServer server;
        server.respond = [](const FakeServer::Request &request) {
            if (request.path == "/api/library") return FakeServer::Response{"HTTP/1.1 304 Not Modified\r\n\r\n"};
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            library.start();
            QTRY_VERIFY(!library.loading() && library.authenticated());
            QCOMPARE(library.count(), 1);
            QCOMPARE(library.roomFilm(QStringLiteral("42|Series/Series.S01E01.mkv")).value("year").toString(), QStringLiteral("2021"));
            QCOMPARE(library.roomFilm(QStringLiteral("42|Series/Series.S02E01.mkv")).value("year").toString(), QStringLiteral("2022"));
            QCOMPARE(library.roomFilm(QStringLiteral("42|missing.mkv")).value("year").toString(), QStringLiteral("2020"));

            const auto choices = library.roomChoices();
            QCOMPARE(choices.size(), 2);
            const auto first = choices.at(0).toMap();
            QCOMPARE(first.value("key").toString(), QStringLiteral("42|Series/Series.S01E01.mkv"));
            QCOMPARE(first.value("canonical_id").toString(), QStringLiteral("s:series:default"));
            QCOMPARE(first.value("poster").toString(), poster);
            QCOMPARE(first.value("year").toInt(), 2020);
            const auto second = choices.at(1).toMap();
            QCOMPARE(second.value("key").toString(), QStringLiteral("42|Series/Series.S02E01.mkv"));
            QCOMPARE(second.value("canonical_id").toString(), QStringLiteral("s:series:default"));
        }
        Store::resetForTests();
    }

    void roomChoicesUseCollectionPartArtworkAndYears() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const QByteArray libraryJson = R"({"magnets":[{
            "id":51,"name":"Dune Collection","statusCode":4,
            "meta":{"source":"tmdb","kind":"collection"},
            "aiTitle":{"base":"Dune Collection","kind":"collection","status":"accepted","canonical_id":"m:collection"},
            "files":[
                {"name":"Dune.mkv","path":"Dune.mkv","size":600000000},
                {"name":"Dune.Part.Two.mkv","path":"Dune.Part.Two.mkv","size":600000000,
                 "meta":{"source":"tmdb","title":"Dune Part Two","year":2024}}
            ]
        }]})";

        const QString poster = QStringLiteral("/api/poster/img/w500/dune.jpg");
        Store::of(QStringLiteral("hero_cache")).put(QStringLiteral("magnet:51|part|0|dune.mkv"),
            QString::number(QDateTime::currentMSecsSinceEpoch()) +
                QStringLiteral(R"(|{"poster":"%1","year":"2021","details":{"cast":"","country":"","directors":"","details_version":4}})")
                    .arg(poster));
        FakeServer server;
        server.respond = [libraryJson](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            const QByteArray body = req.path == "/api/library" ? libraryJson : QByteArray("{}");
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + body};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            library.refresh();
            QTRY_VERIFY(library.item(51));
            const auto *entry = library.item(51);
            QVERIFY(entry->m.acceptedAi());
            QVERIFY(library.heroFor(*entry, 0, &entry->m.files.first()));

            QHash<QString, QVariantMap> choices;
            for (const auto &value : library.roomChoices()) {
                const auto choice = value.toMap();
                choices.insert(choice.value("key").toString(), choice);
            }
            QCOMPARE(choices.size(), 2);
            const auto first = choices.value(QStringLiteral("51|Dune.mkv"));
            QCOMPARE(first.value("poster").toString(), poster);
            QCOMPARE(first.value("year").toInt(), 2021);
            QVERIFY(!first.contains("canonical_id"));
            const auto second = choices.value(QStringLiteral("51|Dune.Part.Two.mkv"));
            QCOMPARE(second.value("year").toInt(), 2024);
            QVERIFY(!second.contains("canonical_id"));
        }
        Store::resetForTests();
    }

    void waitsForSnapshotAndPublishesBeforeRefreshCallback_data() {
        QTest::addColumn<bool>("validSnapshot");
        QTest::newRow("valid") << true;
        QTest::newRow("invalid") << false;
    }

    void waitsForSnapshotAndPublishesBeforeRefreshCallback() {
        QFETCH(bool, validSnapshot);
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });
        const QString snapshotPath = AppDir::file(QStringLiteral("library.json"));
        QFile snapshot(snapshotPath);
        QVERIFY(snapshot.open(QIODevice::WriteOnly | QIODevice::Truncate));
        const QByteArray cached = validSnapshot ? R"({"magnets":[{"id":42,"name":"Cached","statusCode":4}]})" : "{";
        QCOMPARE(snapshot.write(cached), cached.size());
        snapshot.close();
        const auto removeSnapshot = qScopeGuard([&] { QFile::remove(snapshotPath); });
        const QString tag = QStringLiteral("\"cached\"");
        Store::of(QStringLiteral("library_etag")).put(QStringLiteral("etag"), tag);

        QList<QByteArray> validators;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &request) {
            if (request.path == "/api/library") {
                validators.append(request.headers.value("if-none-match"));
                if (validators.size() == 1) return FakeServer::Response{"HTTP/1.1 304 Not Modified\r\n\r\n"};
                if (validators.size() == 2) return FakeServer::Response{
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nETag: \"fresh\"\r\n\r\n"
                    R"({"magnets":[{"id":43,"name":"Fresh","statusCode":4,"tid":"tmdb:movie:43",
                        "meta":{"source":"tmdb","title":"Localized","animation":false,"poster":"/api/poster/img/w500/fresh.jpg"}}]})"};
                return FakeServer::Response{"HTTP/1.1 304 Not Modified\r\n\r\n"};
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);

        auto *pool = QThreadPool::globalInstance();
        const int threads = pool->maxThreadCount();
        pool->setMaxThreadCount(1);
        const auto restoreThreads = qScopeGuard([&] { pool->setMaxThreadCount(threads); });
        auto resume = std::make_shared<QSemaphore>();
        pool->start([resume] { resume->acquire(); });
        auto release = qScopeGuard([&] { resume->release(); });

        library.start();
        std::optional<bool> callbackSawNewItem;
        library.refreshThen([&] { callbackSawNewItem = library.item(43) && !library.item(42); });
        QTRY_COMPARE(validators.size(), 1);
        QCOMPARE(validators.first(), tag.toUtf8());
        QTest::qWait(100);
        QVERIFY(library.loading());
        QCOMPARE(validators.size(), 1);
        QVERIFY(!callbackSawNewItem.has_value());

        release.dismiss();
        resume->release();
        QTRY_VERIFY(callbackSawNewItem.has_value());
        QVERIFY(*callbackSawNewItem);
        QCOMPARE(validators.size(), validSnapshot ? 2 : 3);
        QCOMPARE(validators.at(1), validSnapshot ? tag.toUtf8() : QByteArray());
        if (!validSnapshot) QCOMPARE(validators.last(), QByteArray("\"fresh\""));
        QVERIFY(!library.loading());
        const auto *fresh = library.item(43);
        QVERIFY(fresh && !fresh->posterQueries.isEmpty());
        const auto key = posterCacheKey(fresh->posterQueries.first(), 43);
        QVERIFY(Store::of(QStringLiteral("poster_title")).get(key).value_or(QString()).endsWith(QStringLiteral("|Localized")));
    }

    void retriesProvisionalCollectionHeroWithoutRestart_data() {
        QTest::addColumn<QByteArray>("firstBody");
        QTest::newRow("empty") << QByteArray(R"({"poster":null,"provisional":true})");
        QTest::newRow("with-art") << QByteArray(R"({"poster":"/api/poster/img/w500/tentative.jpg","provisional":true})");
    }

    void retriesProvisionalCollectionHeroWithoutRestart() {
        QFETCH(QByteArray, firstBody);
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        LibraryItem collection;
        collection.m.id = 313;
        collection.posterQueries = {QStringLiteral("Sample"), QStringLiteral("Sample (2001)")};
        int calls = 0;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &) {
            ++calls;
            const QByteArray body = calls == 1
                ? firstBody
                : QByteArray(R"({"poster":"/api/poster/img/w500/confirmed.jpg","title":"Sample","year":"2001","cast":"","country":"","directors":"","details_version":4,"matcher_version":3})");
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + body};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        const QString confirmed = QStringLiteral("/api/poster/img/w500/confirmed.jpg");
        {
            Library library(api, sync);
            QVERIFY(!library.heroFor(collection));
            QTRY_COMPARE(calls, 1);
            QVERIFY(!library.heroFor(collection));
            QTRY_COMPARE(library.heroFor(collection).value_or(Library::Hero{}).poster, confirmed);
            QCOMPARE(calls, 2);
        }
        Store::resetForTests();
        Library restarted(api, sync);
        QCOMPARE(restarted.heroFor(collection).value_or(Library::Hero{}).poster, confirmed);
        QCOMPARE(calls, 2);
    }

    void refreshesStaleCollectionHeroAndPosterWithoutSavingProvisional() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        LibraryItem collection;
        collection.m.id = 949921844;
        collection.m.name = QStringLiteral("Sample Collection");
        collection.m.meta.source = QStringLiteral("tmdb");
        collection.m.meta.kind = QStringLiteral("collection");
        collection.posterQueries = {QStringLiteral("Sample (2001)")};
        const QString stamp = QString::number(QDateTime::currentMSecsSinceEpoch()) + QLatin1Char('|');
        const QString heroKey = QStringLiteral("0|0|sample (2001)");
        const QString stalePoster = QStringLiteral("/api/poster/img/w500/old-doc.jpg");
        const QString fixedPoster = QStringLiteral("/api/poster/img/w500/fixed-feature.jpg");
        Store::of(QStringLiteral("hero_cache")).put(heroKey,
            stamp + QStringLiteral(R"({"poster":"%1","title":"Sample","year":"2001","details":{"cast":"","country":"RU","directors":"Doc Dir","runtime":51,"details_version":3}})")
                .arg(stalePoster));
        Store::of(QStringLiteral("posters")).put(posterCacheKey(collection.posterQueries.first(), collection.m.id),
            stamp + stalePoster + QStringLiteral("|2001"));

        int calls = 0;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &) {
            ++calls;
            const QByteArray body = calls == 1
                ? R"({"poster":null,"lookupUnavailable":true,"provisional":true})"
                : R"({"poster":"/api/poster/img/w500/fixed-feature.jpg","title":"Sample","title_ru":"Sample","year":"2001","cast":"Actor","country":"US","directors":"Dir","runtime":106,"details_version":4,"matcher_version":3})";
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + body};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            const auto initial = library.heroFor(collection);
            QVERIFY(initial.has_value());
            QCOMPARE(initial->poster, stalePoster);
            QCOMPARE(initial->details.value("runtime").toInt(), 51);
            // First response is provisional: must not replace cached hero with empty/finalized v4 data.
            QTRY_COMPARE(calls, 1);
            QTest::qWait(50);
            QCOMPARE(library.heroFor(collection)->poster, stalePoster);
            QVERIFY(!Store::of(QStringLiteral("hero_cache")).get(heroKey).value_or(QString()).contains(QStringLiteral("\"details_version\":4")));
            QTRY_COMPARE(library.heroFor(collection).value_or(Library::Hero{}).poster, fixedPoster);
        }
        Store::resetForTests();
        Store::setDirectory(directory.path());
        {
            Library library(api, sync);
            const auto refreshed = library.heroFor(collection);
            QVERIFY(refreshed.has_value());
            QCOMPARE(refreshed->poster, fixedPoster);
            // Second response is confirmed v4/matcher v3: replaces both hero cache and tile poster cache.
            QTRY_COMPARE(library.heroFor(collection)->poster, fixedPoster);
            QCOMPARE(library.heroFor(collection)->details.value("runtime").toInt(), 106);
            QCOMPARE(library.heroFor(collection)->details.value("details_version").toInt(), 4);
            QCOMPARE(library.posterPath(collection.posterQueries, collection.m.id), fixedPoster);
        }
    }
};

QTEST_GUILESS_MAIN(LibraryPosterTest)
#include "LibraryPosterTest.moc"
