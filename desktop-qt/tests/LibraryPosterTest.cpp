#include "AppDir.h"
#include "FakeServer.h"
#include "Library.h"
#include "LibraryPage.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"
#include "suslik/core/UrlCoding.h"

#include <QDateTime>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QScopeGuard>
#include <QSemaphore>
#include <QSignalSpy>
#include <QTemporaryDir>
#include <QThreadPool>
#include <QUrlQuery>

using namespace suslik::app;
using namespace suslik::core;
using testutil::FakeServer;

namespace {
void serveLibrary(FakeServer &server, const QByteArray &libraryJson) {
    server.respond = [libraryJson](const FakeServer::Request &req) {
        if (req.path == "/api/session")
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
        const QByteArray body = req.path == "/api/library" ? libraryJson : QByteArray("{}");
        return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + body};
    };
}
} // namespace

class LibraryPosterTest : public QObject {
    Q_OBJECT

    QTemporaryDir m_appDir;

private slots:
    void initTestCase() {
        QVERIFY(m_appDir.isValid());
        qputenv("SUSLIK_APPDIR", m_appDir.path().toUtf8());
    }

    void posterImagePrecedesQueuedLookups() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        const QString path = QStringLiteral("/api/poster/img/w500/startup-priority.jpg");
        FakeServer server;
        server.respond = [&path, &server](const FakeServer::Request &req) {
            if (req.path == path.toUtf8()) return FakeServer::Response{"HTTP/1.1 200 OK\r\n\r\nimage"};
            return FakeServer::Response{"HTTP/1.1 200 OK\r\n\r\n{}", server.requests.size() <= 6 ? 30'000 : 0};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        QByteArray image;
        Library library(api, sync);

        // Fill Qt's six HTTP/1.1 connections and queue another lookup ahead of the image.
        const QStringList queries{QStringLiteral("Film")};
        for (int id = 1; id <= 6; ++id) library.posterPath(queries, id);
        QTRY_COMPARE(server.requests.size(), 6);
        library.posterPath(queries, 7);
        library.image(path, [&image](const QByteArray &bytes) { image = bytes; }, false);

        // Release one connection so that only one queued request can run next.
        const auto finishLookup = [](QTcpSocket *socket) {
            socket->write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
            socket->disconnectFromHost();
        };
        const auto sockets = server.server.findChildren<QTcpSocket *>();
        QCOMPARE(sockets.size(), 6);
        finishLookup(sockets.first());
        QTRY_VERIFY(server.requests.size() >= 7);
        QCOMPARE(server.requests.at(6).path, path.toUtf8());
        QTRY_COMPARE(image, QByteArray("image"));
        for (auto *socket : sockets.sliced(1)) finishLookup(socket);
        QTRY_VERIFY(library.m_posterInflight.isEmpty());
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

    void roomChoicesExposeResolvedCollectionPartTidWithoutLeakingCollectionId() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const QByteArray libraryJson = R"({"magnets":[{
            "id":52,"name":"Dune Collection","statusCode":4,
            "meta":{"source":"tmdb","kind":"collection"},
            "aiTitle":{"base":"Dune Collection","kind":"collection","status":"accepted","canonical_id":"m:collection"},
            "files":[
                {"name":"Dune.mkv","path":"Dune.mkv","size":600000000,"tid":"tmdb:movie:438631"},
                {"name":"Dune.Part.Two.mkv","path":"Dune.Part.Two.mkv","size":600000000}
            ]
        }]})";
        Store::of(QStringLiteral("hero_cache")).put(QStringLiteral("magnet:52|part|0|dune.part.two.mkv"),
            QString::number(QDateTime::currentMSecsSinceEpoch()) +
                QStringLiteral(R"(|{"poster":"/api/poster/img/w500/dune2.jpg","year":"2024","tid":"tmdb:movie:693134","details":{"cast":"","country":"","directors":"","details_version":4}})"));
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
            QTRY_VERIFY(library.item(52));
            QHash<QString, QVariantMap> choices;
            for (const auto &value : library.roomChoices()) {
                const auto choice = value.toMap();
                choices.insert(choice.value("key").toString(), choice);
            }
            const auto first = choices.value(QStringLiteral("52|Dune.mkv"));
            QCOMPARE(first.value("canonical_id").toString(), QStringLiteral("tmdb:movie:438631"));
            QCOMPARE(first.value("tid").toString(), QStringLiteral("tmdb:movie:438631"));
            const auto second = choices.value(QStringLiteral("52|Dune.Part.Two.mkv"));
            QCOMPARE(second.value("canonical_id").toString(), QStringLiteral("tmdb:movie:693134"));
            QCOMPARE(second.value("tid").toString(), QStringLiteral("tmdb:movie:693134"));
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
                : QByteArray(R"({"poster":"/api/poster/img/w500/confirmed.jpg","title":"Sample","year":"2001","cast":"","country":"","directors":"","details_version":4,"matcher_version":4})");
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
                : R"({"poster":"/api/poster/img/w500/fixed-feature.jpg","title":"Sample","title_ru":"Sample","year":"2001","cast":"Actor","country":"US","directors":"Dir","runtime":106,"details_version":4,"matcher_version":4})";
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

    void watchProgressAndResetUseGroupedPlayableSeasons() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const QByteArray libraryJson = R"({"magnets":[
            {"id":1,"name":"Cyberpunk Edgerunners 2 [2160p WEB-DL DV HDR10]","statusCode":4,"size":26200000000,
             "meta":{"source":"tmdb","title":"Киберпанк: Бегущие по краю","original":"Cyberpunk: Edgerunners","kind":"series"},
             "files":[
                {"name":"Cyberpunk Edgerunners 2 - 01.mkv","path":"CP2/Cyberpunk Edgerunners 2 - 01.mkv","size":2620000000},
                {"name":"Cyberpunk Edgerunners 2 - 02.mkv","path":"CP2/Cyberpunk Edgerunners 2 - 02.mkv","size":2620000000},
                {"name":"Cyberpunk Edgerunners 2 - 03.mkv","path":"CP2/Cyberpunk Edgerunners 2 - 03.mkv","size":2620000000},
                {"name":"Cyberpunk Edgerunners 2 - 04.mkv","path":"CP2/Cyberpunk Edgerunners 2 - 04.mkv","size":2620000000},
                {"name":"Cyberpunk Edgerunners 2 - 05.mkv","path":"CP2/Cyberpunk Edgerunners 2 - 05.mkv","size":2620000000}
             ]},
            {"id":2,"name":"Cyberpunk Edgerunners 2 [WEB-DL 1080p]","statusCode":4,"size":12300000000,
             "meta":{"source":"tmdb","title":"Киберпанк: Бегущие по краю","original":"Cyberpunk: Edgerunners","kind":"series"},
             "files":[
                {"name":"Cyberpunk Edgerunners 2 - 01.mkv","path":"CP2HD/Cyberpunk Edgerunners 2 - 01.mkv","size":1230000000},
                {"name":"Cyberpunk Edgerunners 2 - 02.mkv","path":"CP2HD/Cyberpunk Edgerunners 2 - 02.mkv","size":1230000000},
                {"name":"Cyberpunk Edgerunners 2 - 03.mkv","path":"CP2HD/Cyberpunk Edgerunners 2 - 03.mkv","size":1230000000},
                {"name":"Cyberpunk Edgerunners 2 - 04.mkv","path":"CP2HD/Cyberpunk Edgerunners 2 - 04.mkv","size":1230000000},
                {"name":"Cyberpunk Edgerunners 2 - 05.mkv","path":"CP2HD/Cyberpunk Edgerunners 2 - 05.mkv","size":1230000000}
             ]},
            {"id":3,"name":"[Deadmau- RAWS] Cyberpunk.Edgerunners.S01.x264.2022.BDRip.1080p.Deadmauvlad","statusCode":4,"size":10500000000,
             "meta":{"source":"tmdb","title":"Киберпанк: Бегущие по краю","original":"Cyberpunk: Edgerunners","kind":"series"},
             "files":[
                {"name":"Cyberpunk.Edgerunners.S01E01.mkv","path":"CP1/Cyberpunk.Edgerunners.S01E01.mkv","size":1050000000},
                {"name":"Cyberpunk.Edgerunners.S01E02.mkv","path":"CP1/Cyberpunk.Edgerunners.S01E02.mkv","size":1050000000}
             ]},
            {"id":9,"name":"Solo Movie (2024) 1080p","statusCode":4,"size":4000000000,
             "files":[{"name":"Solo.mkv","path":"Solo.mkv","size":4000000000}]}
        ]})";

        FakeServer server;
        serveLibrary(server, libraryJson);
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            library.refresh();
            QTRY_VERIFY(library.item(1));
            QVERIFY(!library.item(999999));
            QVERIFY(library.versionsOf(999999).isEmpty());
            QCOMPARE(library.versionsOf(9).size(), 1);
            QCOMPARE(library.versionsOf(1, VersionGrouping::AllMovieEditions).size(), 3);

            const auto *s2a = library.item(1);
            const auto *s2b = library.item(2);
            const auto *s1 = library.item(3);
            QVERIFY(s2a && s2b && s1);
            QCOMPARE(s2a->playable.seasons.first().season, 2);
            QCOMPARE(s2b->playable.seasons.first().season, 2);
            QCOMPARE(s1->playable.seasons.first().season, 1);

            const QString keyS2a = QStringLiteral("1|CP2/Cyberpunk Edgerunners 2 - 01.mkv");
            const QString keyS2b = QStringLiteral("2|CP2HD/Cyberpunk Edgerunners 2 - 01.mkv");
            const QString keyS1 = QStringLiteral("3|CP1/Cyberpunk.Edgerunners.S01E01.mkv");

            library.noteWatch(keyS2a, 600000, 1440000);
            library.noteWatch(keyS1, 120000, 1440000);

            // Прогресс S02E01 переносится между версиями 2-го сезона, но не затрагивает S01E01
            const auto fromOtherS2 = library.watchInfoWithFallback(keyS2b);
            QVERIFY(fromOtherS2.has_value());
            QCOMPARE(fromOtherS2->pos, 600000);
            const auto exactS1 = library.watchInfoWithFallback(keyS1);
            QVERIFY(exactS1.has_value());
            QCOMPARE(exactS1->pos, 120000);

            // Сброс S02E01 сбрасывает обе версии 2-го сезона, а S01E01 остаётся нетронутым
            library.resetWatchProgress(QString(), 1, keyS2a, QString(), 2, 1, QDateTime::currentMSecsSinceEpoch());
            QCOMPARE(library.watchInfo(keyS2a)->pos, 0);
            QCOMPARE(library.watchInfo(keyS1)->pos, 120000);
        }
        Store::resetForTests();
    }

    static QByteArray conflictTmdbLibraryJson() {
        return R"({"magnets":[
            {"id":101,"name":"Shared Show S02 1080p","statusCode":4,"tid":"tmdb:tv:11","size":10000000000,
             "aiTitle":{"base":"Shared Show","status":"accepted","kind":"series","canonical_id":"s:shared_show:default"},
             "files":[
                {"name":"Shared.Show.S01E01.mkv","path":"A/Shared.Show.S01E01.mkv","size":1000000000},
                {"name":"Shared.Show.S02E01.mkv","path":"A/Shared.Show.S02E01.mkv","size":1000000000},
                {"name":"Shared.Show.S02E02.mkv","path":"A/Shared.Show.S02E02.mkv","size":1000000000}
             ]},
            {"id":102,"name":"Shared Show S02 720p","statusCode":4,"tid":"tmdb:tv:22","size":8000000000,
             "aiTitle":{"base":"Shared Show","status":"accepted","kind":"series","canonical_id":"s:shared_show:default"},
             "files":[
                {"name":"Shared.Show.S02E01.mkv","path":"B/Shared.Show.S02E01.mkv","size":800000000},
                {"name":"Shared.Show.S02E02.mkv","path":"B/Shared.Show.S02E02.mkv","size":800000000}
             ]},
            {"id":103,"name":"Shared Show S02 4K","statusCode":4,"tid":"tmdb:tv:11","size":20000000000,
             "aiTitle":{"base":"Shared Show","status":"accepted","kind":"series","canonical_id":"s:shared_show:default"},
             "files":[
                {"name":"Shared.Show.S02E01.mkv","path":"C/Shared.Show.S02E01.mkv","size":2000000000},
                {"name":"Shared.Show.S02E02.mkv","path":"C/Shared.Show.S02E02.mkv","size":2000000000}
             ]},
            {"id":104,"name":"Shared Show S02 WEB-DL","statusCode":4,"tid":"raw:abc123def456","size":9000000000,
             "files":[
                {"name":"Shared.Show.S02E01.mkv","path":"D/Shared.Show.S02E01.mkv","size":900000000},
                {"name":"Shared.Show.S02E02.mkv","path":"D/Shared.Show.S02E02.mkv","size":900000000}
             ]},
            {"id":201,"name":"Other Title 1080p","statusCode":4,"tid":"tmdb:tv:33","size":10000000000,
             "aiTitle":{"base":"Other Title","status":"accepted","kind":"series","canonical_id":"s:cid_only:default"},
             "files":[
                {"name":"Other.S02E01.mkv","path":"E/Other.S02E01.mkv","size":1000000000},
                {"name":"Other.S02E02.mkv","path":"E/Other.S02E02.mkv","size":1000000000}
             ]},
            {"id":202,"name":"Another Title 1080p","statusCode":4,"tid":"tmdb:tv:44","size":9000000000,
             "aiTitle":{"base":"Another Title","status":"accepted","kind":"series","canonical_id":"s:cid_only:default"},
             "files":[
                {"name":"Another.S02E01.mkv","path":"F/Another.S02E01.mkv","size":900000000},
                {"name":"Another.S02E02.mkv","path":"F/Another.S02E02.mkv","size":900000000}
             ]},
            {"id":203,"name":"Same Other Title 720p","statusCode":4,"tid":"tmdb:tv:33","size":7000000000,
             "aiTitle":{"base":"Different Label","status":"accepted","kind":"series","canonical_id":"s:cid_only:default"},
             "files":[
                {"name":"SameOther.S02E01.mkv","path":"G/SameOther.S02E01.mkv","size":700000000},
                {"name":"SameOther.S02E02.mkv","path":"G/SameOther.S02E02.mkv","size":700000000}
             ]},
            {"id":301,"name":"Cross Kind Movie","statusCode":4,"tid":"tmdb:movie:11","size":5000000000,
             "files":[
                {"name":"CrossKind.S02E01.mkv","path":"H/CrossKind.S02E01.mkv","size":5000000000},
                {"name":"CrossKind.S02E02.mkv","path":"H/CrossKind.S02E02.mkv","size":5000000000}
             ]}
        ]})";
    }

    void watchProgressIsolatesConflictingTmdbIdsFallback() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());

        FakeServer server;
        serveLibrary(server, conflictTmdbLibraryJson());
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            library.refresh();
            QTRY_VERIFY(library.item(101));

            QSet<qint64> groupIds;
            for (const auto &v : library.versionsOf(101)) groupIds.insert(v.m.id);
            QVERIFY(groupIds.contains(101));
            QVERIFY(groupIds.contains(102));
            QVERIFY(groupIds.contains(103));
            QVERIFY(groupIds.contains(104));
            QCOMPARE(library.item(101)->m.tid, QStringLiteral("tmdb:tv:11"));
            QCOMPARE(library.item(102)->m.tid, QStringLiteral("tmdb:tv:22"));
            QCOMPARE(library.item(103)->m.tid, QStringLiteral("tmdb:tv:11"));
            QCOMPARE(library.item(104)->m.tid, QStringLiteral("raw:abc123def456"));
            QCOMPARE(library.item(301)->m.tid, QStringLiteral("tmdb:movie:11"));

            QSet<qint64> cidGroupIds;
            for (const auto &v : library.versionsOf(201)) cidGroupIds.insert(v.m.id);
            QVERIFY(!cidGroupIds.contains(202));
            QVERIFY(!cidGroupIds.contains(203));

            const QString k101S1 = QStringLiteral("101|A/Shared.Show.S01E01.mkv");
            const QString k101S2 = QStringLiteral("101|A/Shared.Show.S02E01.mkv");
            const QString k102S2 = QStringLiteral("102|B/Shared.Show.S02E01.mkv");
            const QString k103S2 = QStringLiteral("103|C/Shared.Show.S02E01.mkv");
            const QString k104S2 = QStringLiteral("104|D/Shared.Show.S02E01.mkv");
            const QString k201 = QStringLiteral("201|E/Other.S02E01.mkv");
            const QString k202 = QStringLiteral("202|F/Another.S02E01.mkv");
            const QString k203 = QStringLiteral("203|G/SameOther.S02E01.mkv");
            const QString k301 = QStringLiteral("301|H/CrossKind.S02E01.mkv");

            library.noteWatch(k101S2, 600000, 1440000);
            library.noteWatch(k101S1, 120000, 1440000);
            QVERIFY(!library.watchInfo(k102S2).has_value());
            QVERIFY(!library.watchInfo(k103S2).has_value());
            QVERIFY(!library.watchInfo(k104S2).has_value());

            const auto fbConflict = library.watchInfoWithFallback(k102S2);
            const auto fbSame = library.watchInfoWithFallback(k103S2);
            const auto fbNoTmdb = library.watchInfoWithFallback(k104S2);
            QVERIFY2(!fbConflict.has_value(), "tmdb:tv:22 не должен получать fallback от tmdb:tv:11");
            QVERIFY(fbSame.has_value());
            QCOMPARE(fbSame->pos, 600000);
            QVERIFY(fbNoTmdb.has_value());
            QCOMPARE(fbNoTmdb->pos, 600000);

            // Прямое чтение точного ключа возвращает собственную позицию
            library.noteWatch(k102S2, 440000, 1440000);
            QCOMPARE(library.watchInfoWithFallback(k102S2)->pos, 440000);

            // CID-ветка вне versionsOf()
            library.noteWatch(k201, 510000, 1440000);
            QVERIFY(!library.watchInfo(k202).has_value());
            QVERIFY(!library.watchInfo(k203).has_value());
            QVERIFY2(!library.watchInfoWithFallback(k202).has_value(), "разные tmdb:tv ID не должны переносить прогресс по CID");
            const auto fbCidSame = library.watchInfoWithFallback(k203);
            QVERIFY(fbCidSame.has_value());
            QCOMPARE(fbCidSame->pos, 510000);

            // tmdb:movie:11 не должен получать fallback от tmdb:tv:11
            QVERIFY(!library.watchInfo(k301).has_value());
            QVERIFY(!library.watchInfoWithFallback(k301).has_value());
            library.noteWatch(k301, 333000, 1440000);
            QCOMPARE(library.watchInfoWithFallback(k301)->pos, 333000);
        }
        Store::resetForTests();
    }

    void watchProgressIsolatesConflictingTmdbIdsReset() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());

        FakeServer server;
        serveLibrary(server, conflictTmdbLibraryJson());
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            library.refresh();
            QTRY_VERIFY(library.item(101));

            QSet<qint64> groupIds;
            for (const auto &v : library.versionsOf(101)) groupIds.insert(v.m.id);
            QVERIFY(groupIds.contains(101) && groupIds.contains(102) && groupIds.contains(103) && groupIds.contains(104));

            const QString k101S1 = QStringLiteral("101|A/Shared.Show.S01E01.mkv");
            const QString k101S2 = QStringLiteral("101|A/Shared.Show.S02E01.mkv");
            const QString k102S2 = QStringLiteral("102|B/Shared.Show.S02E01.mkv");
            const QString k103S2 = QStringLiteral("103|C/Shared.Show.S02E01.mkv");
            const QString k104S2 = QStringLiteral("104|D/Shared.Show.S02E01.mkv");
            const QString k201 = QStringLiteral("201|E/Other.S02E01.mkv");
            const QString k202 = QStringLiteral("202|F/Another.S02E01.mkv");
            const QString k203 = QStringLiteral("203|G/SameOther.S02E01.mkv");
            const QString k301 = QStringLiteral("301|H/CrossKind.S02E01.mkv");

            library.noteWatch(k101S1, 120000, 1440000);
            library.noteWatch(k101S2, 600000, 1440000);
            library.noteWatch(k102S2, 440000, 1440000);
            library.noteWatch(k103S2, 550000, 1440000);
            library.noteWatch(k104S2, 300000, 1440000);
            library.noteWatch(k201, 510000, 1440000);
            library.noteWatch(k202, 470000, 1440000);
            library.noteWatch(k203, 490000, 1440000);
            library.noteWatch(k301, 333000, 1440000);

            const qint64 nowMs = QDateTime::currentMSecsSinceEpoch();
            // Передаём конфликтующий 102 как lastFileKey — его позиция должна остаться 440000
            library.resetWatchProgress(QStringLiteral("tmdb:tv:11"), 101, k101S2, k102S2, 2, 1, nowMs);
            QCOMPARE(library.watchInfo(k101S2)->pos, 0);
            QCOMPARE(library.watchInfo(k103S2)->pos, 0);
            QCOMPARE(library.watchInfo(k104S2)->pos, 0);
            QCOMPARE(library.watchInfo(k101S1)->pos, 120000);
            QCOMPARE(library.watchInfo(k102S2)->pos, 440000);
            QCOMPARE(library.watchInfo(k301)->pos, 333000);

            // Сброс по CID вне versionsOf(): 203 (tmdb:tv:33) сбрасывается, 202 (tmdb:tv:44) остаётся 470000
            library.resetWatchProgress(QStringLiteral("tmdb:tv:33"), 201, k201, QString(), 2, 1, nowMs + 1);
            QCOMPARE(library.watchInfo(k201)->pos, 0);
            QCOMPARE(library.watchInfo(k203)->pos, 0);
            QCOMPARE(library.watchInfo(k202)->pos, 470000);

            // Явный tid несовпадающий с элементом magnetId: приоритет у элемента (101 -> tmdb:tv:11)
            library.noteWatch(k101S2, 600000, 1440000);
            library.noteWatch(k102S2, 440000, 1440000);
            library.resetWatchProgress(QStringLiteral("tmdb:tv:22"), 101, k101S2, QString(), 2, 1, nowMs + 2);
            QCOMPARE(library.watchInfo(k101S2)->pos, 0);
            QCOMPARE(library.watchInfo(k102S2)->pos, 440000);
        }
        Store::resetForTests();
    }

    void collectionFallbackReusesSingleFlightRespectsLimitAndStaysDisplayOnly() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        const QByteArray libraryJson = R"json({"magnets":[
            {"id":701,"name":"MCU Collection (2008-2025)","statusCode":4,
             "meta":{"source":"tmdb","kind":"collection"},
             "files":[
                {"name":"00. Bonus - Making Of.mkv","path":"00. Bonus - Making Of.mkv","size":1000000000},
                {"name":"01. Iron Man (2008).mkv","path":"01. Iron Man (2008).mkv","size":4000000000},
                {"name":"Iron.Man.2008.2160p.mkv","path":"Iron.Man.2008.2160p.mkv","size":4500000000},
                {"name":"02. The Incredible Hulk (2008).mkv","path":"02. The Incredible Hulk (2008).mkv","size":4000000000},
                {"name":"03. Iron Man 2 (2010).mkv","path":"03. Iron Man 2 (2010).mkv","size":4000000000},
                {"name":"04. Thor (2011).mkv","path":"04. Thor (2011).mkv","size":4000000000}
             ]},
            {"id":702,"name":"Different Franchise Collection","statusCode":4,
             "meta":{"source":"tmdb","kind":"collection"},
             "files":[
                {"name":"03. Iron Man 2 (2010).mkv","path":"03. Iron Man 2 (2010).mkv","size":4000000000},
                {"name":"04. Thor (2011).mkv","path":"04. Thor (2011).mkv","size":4000000000}
             ]}
        ]})json";

        QStringList partRequests;
        int ownCalls = 0;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            if (req.path == "/api/library")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + libraryJson};
            if (req.path.startsWith("/api/poster")) {
                const QUrlQuery query(QUrl::fromEncoded(req.path));
                if (query.queryItemValue(QStringLiteral("part")) == QStringLiteral("1")) {
                    const QString q = query.queryItemValue(QStringLiteral("q"), QUrl::FullyDecoded).replace(QLatin1Char('+'), QLatin1Char(' '));
                    const QString mag = query.queryItemValue(QStringLiteral("magnetId"));
                    partRequests << (mag + QLatin1Char('|') + q);
                    if (q.contains(QStringLiteral("Iron Man 2"))) {
                        return FakeServer::Response{
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                            R"({"poster":"/api/poster/img/w500/im2.jpg","title_ru":"Железный человек 2"})",
                            20
                        };
                    }
                    return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"poster\":null}", 20};
                }
                ++ownCalls;
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"poster\":null}"};
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}"};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        library.refresh();
        QTRY_VERIFY(library.item(701) && library.item(702));

        const LibraryItem *first = library.item(701);
        const LibraryItem *second = library.item(702);
        // Simulate tile + PlayDialog calling displayPosterPath concurrently.
        QVERIFY(library.displayPosterPath(*first).isEmpty());
        QVERIFY(library.displayPosterPath(*first).isEmpty());
        QTRY_COMPARE(library.displayPosterPath(*first), QStringLiteral("/api/poster/img/w500/im2.jpg"));
        QCOMPARE(ownCalls, int(first->posterQueries.size()));
        QCOMPARE(partRequests, (QStringList{
            QStringLiteral("701|01. Iron Man (2008).mkv"),
            QStringLiteral("701|02. The Incredible Hulk (2008).mkv"),
            QStringLiteral("701|03. Iron Man 2 (2010).mkv")
        }));

        // Fallback poster is display-only: never saved to m_posters or used for grouping.
        QVERIFY(library.posterPathOf(*first).value_or(QString()).isEmpty());
        QVERIFY(library.ownPosterPath(*first).isEmpty());

        // Second collection with different name gets the same fallback poster image but stays separate in groupVersions.
        QVERIFY(library.displayPosterPath(*second).isEmpty());
        QTRY_COMPARE(library.displayPosterPath(*second), QStringLiteral("/api/poster/img/w500/im2.jpg"));
        const auto [shown, groups] = groupVersions(library.items(), [&](const LibraryItem &it) { return library.posterPathOf(it); },
                                                   VersionGrouping::AllMovieEditions);
        QCOMPARE(shown.size(), 2);
        QVERIFY(groups.isEmpty());
    }

    void collectionFallbackReplacesWithOwnCoverAndSurvivesTransientError() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        const QString filmPoster = QStringLiteral("/api/poster/img/w500/ironman.jpg");
        const QString ownCover = QStringLiteral("/api/poster/img/w500/mcu-collection.jpg");
        const QByteArray libraryJson = R"json({"magnets":[
            {"id":710,"name":"Marvel Cinematic Universe Collection","statusCode":4,
             "meta":{"source":"tmdb","kind":"collection"},
             "files":[
                {"name":"01. Iron Man (2008).mkv","path":"01. Iron Man (2008).mkv","size":4000000000,
                 "meta":{"source":"tmdb","title":"Iron Man","poster":"/api/poster/img/w500/ironman.jpg"}},
                {"name":"02. The Incredible Hulk (2008).mkv","path":"02. The Incredible Hulk (2008).mkv","size":4000000000}
             ]}
        ]})json";

        int ownCalls = 0;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            if (req.path == "/api/library")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + libraryJson};
            if (req.path.startsWith("/api/poster")) {
                ++ownCalls;
                if (ownCalls == 1)
                    return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"poster\":null,\"provisional\":true}"};
                if (ownCalls == 2)
                    return FakeServer::Response{"HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n\r\n{\"error\":\"busy\"}"};
                return FakeServer::Response{
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                    R"({"poster":"/api/poster/img/w500/mcu-collection.jpg","matcher_version":4})"
                };
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}"};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        library.refresh();
        QTRY_VERIFY(library.item(710));
        const LibraryItem *col = library.item(710);

        // Cached film fallback shows immediately even while own cover lookup is pending/provisional.
        QCOMPARE(library.displayPosterPath(*col), filmPoster);
        QTRY_COMPARE(ownCalls, 1);
        QCOMPARE(library.displayPosterPath(*col), filmPoster);

        // Transient failure (503) must not wipe the usable fallback poster.
        QTRY_VERIFY(ownCalls >= 2);
        QCOMPARE(library.displayPosterPath(*col), filmPoster);

        // Confirmed own cover replaces the fallback poster.
        QTRY_COMPARE(library.displayPosterPath(*col), ownCover);
    }

    void collectionFallbackUsesCachedFilmPosterWithoutNetwork() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        const QString cachedPoster = QStringLiteral("/api/poster/img/w500/cached-im.jpg");
        const QString stamp = QString::number(QDateTime::currentMSecsSinceEpoch()) + QLatin1Char('|');
        const QByteArray libraryJson = R"json({"magnets":[
            {"id":720,"name":"MCU Collection","statusCode":4,
             "meta":{"source":"tmdb","kind":"collection"},
             "files":[
                {"name":"01. Iron Man (2008).mkv","path":"01. Iron Man (2008).mkv","size":4000000000},
                {"name":"02. The Incredible Hulk (2008).mkv","path":"02. The Incredible Hulk (2008).mkv","size":4000000000}
             ]}
        ]})json";
        Store::of(QStringLiteral("hero_cache")).put(QStringLiteral("magnet:720|part|0|01. iron man (2008).mkv"),
            stamp + QStringLiteral(R"({"poster":"%1","title_ru":"Железный человек","details":{"cast":"","country":"","directors":"","details_version":4}})")
                .arg(cachedPoster));

        int posterCalls = 0;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            if (req.path == "/api/library")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + libraryJson};
            if (req.path.startsWith("/api/poster")) ++posterCalls;
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}"};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        library.refresh();
        QTRY_VERIFY(library.item(720));
        for (const QString &q : library.item(720)->posterQueries)
            Store::of(QStringLiteral("posters")).put(posterCacheKey(q, 720), stamp + QStringLiteral("||v4"));
        QCOMPARE(library.displayPosterPath(*library.item(720)), cachedPoster);
        QTest::qWait(50);
        QCOMPARE(posterCalls, 0);
    }

    void collectionFallbackIgnoresStaleResponseAfterLogout() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        const QByteArray libraryJson = R"json({"magnets":[
            {"id":730,"name":"Stale Test Collection","statusCode":4,
             "meta":{"source":"tmdb","kind":"collection"},
             "files":[
                {"name":"01. Iron Man (2008).mkv","path":"01. Iron Man (2008).mkv","size":4000000000},
                {"name":"02. The Incredible Hulk (2008).mkv","path":"02. The Incredible Hulk (2008).mkv","size":4000000000}
             ]}
        ]})json";

        int partCalls = 0;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            if (req.path == "/api/library")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + libraryJson};
            if (req.path.startsWith("/api/poster")) {
                const QUrlQuery query(QUrl::fromEncoded(req.path));
                if (query.queryItemValue(QStringLiteral("part")) == QStringLiteral("1")) {
                    ++partCalls;
                    return FakeServer::Response{
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                        R"({"poster":"/api/poster/img/w500/late.jpg"})",
                        150
                    };
                }
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"poster\":null}"};
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}"};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        library.refresh();
        QTRY_VERIFY(library.item(730));
        const LibraryItem snapshot = *library.item(730);
        QVERIFY(library.displayPosterPath(snapshot).isEmpty());
        QTRY_VERIFY_WITH_TIMEOUT(([&] {
            library.displayPosterPath(snapshot);
            return partCalls == 1;
        })(), 5000);
        library.logout();
        QTest::qWait(250);
        // Late response after logout must not populate hero_cache.
        QVERIFY(!Store::of(QStringLiteral("hero_cache")).get(QStringLiteral("magnet:730|part|0|01. iron man (2008).mkv")).has_value());
    }

    void migratesOldV3CollectionNegativeCacheViaScopeCollection() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        const QByteArray libraryJson = R"json({"magnets":[
            {"id":740,"name":"Marvel Cinematic Universe Collection","statusCode":4,
             "meta":{"source":"tmdb","kind":"collection"},
             "files":[
                {"name":"01. Iron Man (2008).mkv","path":"01. Iron Man (2008).mkv","size":4000000000},
                {"name":"02. The Incredible Hulk (2008).mkv","path":"02. The Incredible Hulk (2008).mkv","size":4000000000}
             ]}
        ]})json";

        const QString stamp = QString::number(QDateTime::currentMSecsSinceEpoch()) + QLatin1Char('|');
        const QString cover = QStringLiteral("/api/poster/img/w500/mcu-v4.jpg");
        bool sawScopeCollection = false;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            if (req.path == "/api/library")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + libraryJson};
            if (req.path.startsWith("/api/poster")) {
                const QUrlQuery query(QUrl::fromEncoded(req.path));
                if (query.queryItemValue(QStringLiteral("scope")) == QStringLiteral("collection")) {
                    sawScopeCollection = true;
                    return FakeServer::Response{
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                        R"({"poster":"/api/poster/img/w500/mcu-v4.jpg","type":"collection","scope":"collection","tmdb_collection_id":86311,"tid":null,"matcher_version":4})"
                    };
                }
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"poster\":null}"};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        library.refresh();
        QTRY_VERIFY(library.item(740));
        // Seed stale v3 negative entry for the collection's queries.
        for (const QString &q : library.item(740)->posterQueries)
            Store::of(QStringLiteral("posters")).put(posterCacheKey(q, 740), stamp + QStringLiteral("||v3"));

        QVERIFY(library.displayPosterPath(*library.item(740)).isEmpty());
        QTRY_COMPARE(library.displayPosterPath(*library.item(740)), cover);
        QVERIFY(sawScopeCollection);
        // Display-only isolation: grouping posterPathOf stays empty for collections.
        QVERIFY(!library.posterPathOf(*library.item(740)).has_value());
    }

    void heroReadyUpdatesContinueBannerWithoutReordering() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        const qint64 nowMs = QDateTime::currentMSecsSinceEpoch();
        QJsonArray magnets;
        for (int i = 1; i <= 10; ++i) {
            magnets.append(QJsonObject{
                {QStringLiteral("id"), i},
                {QStringLiteral("name"), QStringLiteral("Film %1 (2020)").arg(char('A' + i - 1))},
                {QStringLiteral("statusCode"), 4},
                {QStringLiteral("size"), 2000000000LL + i * 1000000LL},
                {QStringLiteral("files"), QJsonArray{QJsonObject{
                    {QStringLiteral("name"), QStringLiteral("film%1.mkv").arg(i)},
                    {QStringLiteral("path"), QStringLiteral("film%1.mkv").arg(i)},
                    {QStringLiteral("size"), 2000000000LL + i * 1000000LL}
                }}}
            });
        }
        const QByteArray libraryJson = QJsonDocument(QJsonObject{{QStringLiteral("magnets"), magnets}}).toJson(QJsonDocument::Compact);

        FakeServer server;
        int heroCalls = 0;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            if (req.path == "/api/library")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + libraryJson};
            if (req.path.startsWith("/api/poster")) {
                const QUrlQuery q(QUrl::fromEncoded(req.path));
                if (q.queryItemValue(QStringLiteral("hero")) == QStringLiteral("1")) {
                    ++heroCalls;
                    const qint64 mag = q.queryItemValue(QStringLiteral("magnetId")).toLongLong();
                    const QByteArray body = QStringLiteral(
                        R"({"poster":"/api/poster/img/w500/p%1.jpg","backdrop":"/api/poster/img/w1280/bg%1.jpg","logo":"/api/poster/img/w500/logo%1.png","overview":"Overview %1","rating":8.4,"year":"2021","details_version":4,"matcher_version":4})"
                    ).arg(mag).toUtf8();
                    return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + body, 180};
                }
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"poster\":null}"};
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}"};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        library.noteWatch(QStringLiteral("2|film2.mkv"), 300000, 1200000, std::nullopt, nowMs - 1000);
        library.noteWatch(QStringLiteral("1|film1.mkv"), 600000, 1200000, std::nullopt, nowMs - 5000);
        library.refresh();
        QTRY_VERIFY(library.item(10));

        LibraryPage page;
        page.setColumns(2); // pageSize = 6 -> 2 pages for 10 items
        page.setLibrary(&library);
        library.markCatalogInteracted();
        QTRY_COMPARE(page.continueEntries().size(), 2);

        const auto tileIds = [&page] {
            QList<qint64> ids;
            const auto *model = page.tiles();
            for (int r = 0; r < model->rowCount(); ++r)
                ids << model->data(model->index(r, 0), Qt::UserRole + 1).toMap().value(QStringLiteral("id")).toLongLong();
            return ids;
        };
        const auto initialTiles = tileIds();
        const int initialPage = page.page();
        const int initialTotal = page.total();
        const int initialPageCount = page.pageCount();
        const auto initialFirst = page.continueEntries().at(0).toMap();
        const auto initialSecond = page.continueEntries().at(1).toMap();
        QCOMPARE(initialFirst.value(QStringLiteral("id")).toLongLong(), 2);
        QCOMPARE(initialSecond.value(QStringLiteral("id")).toLongLong(), 1);
        QVERIFY(initialFirst.value(QStringLiteral("backdrop")).toString().isEmpty());
        QVERIFY(initialFirst.value(QStringLiteral("logo")).toString().isEmpty());
        QVERIFY(initialFirst.value(QStringLiteral("overview")).toString().isEmpty());
        QVERIFY(initialFirst.value(QStringLiteral("rating")).toString().isEmpty());

        QSignalSpy heroSpy(&library, &Library::heroReady);
        QTRY_VERIFY_WITH_TIMEOUT(heroSpy.count() >= 2, 3000);

        const auto updated = page.continueEntries();
        QCOMPARE(updated.size(), 2);
        const auto first = updated.at(0).toMap();
        const auto second = updated.at(1).toMap();
        // Order, progress, and playback target preserved
        QCOMPARE(first.value(QStringLiteral("id")).toLongLong(), 2);
        QCOMPARE(first.value(QStringLiteral("path")).toString(), QStringLiteral("film2.mkv"));
        QCOMPARE(first.value(QStringLiteral("fraction")).toDouble(), initialFirst.value(QStringLiteral("fraction")).toDouble());
        QCOMPARE(first.value(QStringLiteral("left")).toString(), initialFirst.value(QStringLiteral("left")).toString());
        QCOMPARE(second.value(QStringLiteral("id")).toLongLong(), 1);
        // Visual hero fields populated live on open screen
        QCOMPARE(first.value(QStringLiteral("backdrop")).toString(), QStringLiteral("/api/poster/img/w1280/bg2.jpg"));
        QCOMPARE(first.value(QStringLiteral("logo")).toString(), QStringLiteral("/api/poster/img/w500/logo2.png"));
        QCOMPARE(first.value(QStringLiteral("overview")).toString(), QStringLiteral("Overview 2"));
        QCOMPARE(first.value(QStringLiteral("rating")).toString(), QStringLiteral("8.4"));
        // Visible page and tile order untouched
        QCOMPARE(page.page(), initialPage);
        QCOMPARE(page.total(), initialTotal);
        QCOMPARE(page.pageCount(), initialPageCount);
        QCOMPARE(tileIds(), initialTiles);
        QCOMPARE(heroCalls, 2);
    }

    void provisionalPosterNeverBecomesGroupingKeyAndConfirmedMergesOnRefresh() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        const QByteArray libraryJson = R"json({"magnets":[
            {"id":801,"name":"Alpha Story (2022) 1080p","statusCode":4,"size":4000000000,
             "files":[{"name":"Alpha.2022.mkv","path":"Alpha.2022.mkv","size":4000000000}]},
            {"id":802,"name":"Beta Odyssey (2023) 1080p","statusCode":4,"size":4500000000,
             "files":[{"name":"Beta.2023.mkv","path":"Beta.2023.mkv","size":4500000000}]},
            {"id":803,"name":"Confirmed Film (2021) 1080p","statusCode":4,"size":3000000000,
             "files":[{"name":"Confirmed.1080p.mkv","path":"Confirmed.1080p.mkv","size":3000000000}]},
            {"id":804,"name":"Alternate Name (2021) 2160p","statusCode":4,"size":8000000000,
             "files":[{"name":"Alternate.2160p.mkv","path":"Alternate.2160p.mkv","size":8000000000}]},
            {"id":805,"name":"Protected Film (2020) 1080p","statusCode":4,"size":3500000000,
             "meta":{"source":"tmdb","title":"Protected Film","poster":"/api/poster/img/w500/confirmed-keep.jpg","year":2020},
             "files":[{"name":"Protected.mkv","path":"Protected.mkv","size":3500000000}]},
            {"id":806,"name":"Some Collection","statusCode":4,
             "meta":{"source":"tmdb","kind":"collection","poster":"/api/poster/img/w500/coll-cover.jpg"},
             "files":[
                {"name":"Part.1.2010.mkv","path":"Part.1.2010.mkv","size":3000000000},
                {"name":"Part.2.2012.mkv","path":"Part.2.2012.mkv","size":3000000000}
             ]}
        ]})json";

        FakeServer server;
        serveLibrary(server, libraryJson);
        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        library.refresh();
        QTRY_VERIFY(library.item(806));
        library.setAuth(1);

        LibraryPage page;
        page.setColumns(2); // pageSize = 6
        page.setLibrary(&library);
        QTRY_COMPARE(page.total(), 6);

        // Verify collection cover never entered structural snapshot posters
        for (const QString &q : library.item(806)->posterQueries) {
            QVERIFY(!library.m_catalogSnapshot.posters.contains(posterCacheKey(q, 806)));
        }

        const QString k801 = posterCacheKey(library.item(801)->posterQueries.first(), 801);
        const QString k802 = posterCacheKey(library.item(802)->posterQueries.first(), 802);
        const QString k803 = posterCacheKey(library.item(803)->posterQueries.first(), 803);
        const QString k804 = posterCacheKey(library.item(804)->posterQueries.first(), 804);
        const QString k805 = posterCacheKey(library.item(805)->posterQueries.first(), 805);
        const QString sharedProv = QStringLiteral("/api/poster/img/w500/shared-temp.jpg");
        const QString sharedConfirmed = QStringLiteral("/api/poster/img/w500/same-work.jpg");

        // 1) Provisional & lookupUnavailable with same image for two distinct works
        const quint64 r1 = ++library.m_nextPosterRequestId;
        library.m_posterInflight.insert(QStringLiteral("m|") + k801, r1);
        ApiResult provRes;
        provRes.code = 200;
        provRes.json = QJsonObject{{QStringLiteral("poster"), sharedProv}, {QStringLiteral("provisional"), true}};
        library.handlePosterResponse(k801, QStringLiteral("m|") + k801, library.item(801)->posterQueries.first(),
                                     801, library.m_posterRevision.value(801), library.m_sessionGeneration, r1, false, provRes);

        const quint64 r2 = ++library.m_nextPosterRequestId;
        library.m_posterInflight.insert(QStringLiteral("m|") + k802, r2);
        ApiResult unavailRes;
        unavailRes.code = 200;
        unavailRes.json = QJsonObject{{QStringLiteral("poster"), sharedProv}, {QStringLiteral("lookupUnavailable"), true}};
        library.handlePosterResponse(k802, QStringLiteral("m|") + k802, library.item(802)->posterQueries.first(),
                                     802, library.m_posterRevision.value(802), library.m_sessionGeneration, r2, false, unavailRes);

        // Provisional must NOT overwrite previously confirmed poster
        const quint64 r5 = ++library.m_nextPosterRequestId;
        library.m_posterInflight.insert(QStringLiteral("m|") + k805, r5);
        library.handlePosterResponse(k805, QStringLiteral("m|") + k805, library.item(805)->posterQueries.first(),
                                     805, library.m_posterRevision.value(805), library.m_sessionGeneration, r5, false, provRes);

        // Force snapshot publication
        library.commitStructuralSnapshot(false);
        QVERIFY(!library.posterPathOf(*library.item(801)).has_value());
        QVERIFY(!library.posterPathOf(*library.item(802)).has_value());
        QCOMPARE(library.posterPathOf(*library.item(805)).value_or(QString()), QStringLiteral("/api/poster/img/w500/confirmed-keep.jpg"));
        // Provisional artwork can still be displayed visually
        QCOMPARE(library.posterPath(library.item(801)->posterQueries, 801), sharedProv);
        QTRY_COMPARE(page.total(), 6);
        QCOMPARE(library.versionsOf(801, VersionGrouping::AllMovieEditions).size(), 1);
        QCOMPARE(library.versionsOf(802, VersionGrouping::AllMovieEditions).size(), 1);

        // 2) Confirmed matching poster for two versions of the same work -> merges on explicit refresh/apply
        page.setColumns(1); // pageSize = 3 -> 2 pages for 6 items
        QTRY_COMPARE(page.pageCount(), 2);

        const quint64 r3 = ++library.m_nextPosterRequestId;
        library.m_posterInflight.insert(QStringLiteral("m|") + k803, r3);
        ApiResult confRes;
        confRes.code = 200;
        confRes.json = QJsonObject{{QStringLiteral("poster"), sharedConfirmed}, {QStringLiteral("year"), 2021}, {QStringLiteral("matcher_version"), 4}};
        library.handlePosterResponse(k803, QStringLiteral("m|") + k803, library.item(803)->posterQueries.first(),
                                     803, library.m_posterRevision.value(803), library.m_sessionGeneration, r3, false, confRes);

        const quint64 r4 = ++library.m_nextPosterRequestId;
        library.m_posterInflight.insert(QStringLiteral("m|") + k804, r4);
        library.handlePosterResponse(k804, QStringLiteral("m|") + k804, library.item(804)->posterQueries.first(),
                                     804, library.m_posterRevision.value(804), library.m_sessionGeneration, r4, false, confRes);

        library.applyPendingRefinements();
        QTRY_COMPARE(page.total(), 5);
        QCOMPARE(page.pageCount(), 2); // ceil(5 / 3) = 2
        QCOMPARE(library.versionsOf(803, VersionGrouping::AllMovieEditions).size(), 2);
        QCOMPARE(library.posterPathOf(*library.item(803)).value_or(QString()), sharedConfirmed);
        QCOMPARE(library.posterPathOf(*library.item(804)).value_or(QString()), sharedConfirmed);
    }

    void staleSessionPosterResponseDoesNotCorruptInflightAccounting() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        QJsonArray magnets;
        for (int i = 1; i <= 6; ++i) {
            magnets.append(QJsonObject{
                {QStringLiteral("id"), 900 + i},
                {QStringLiteral("name"), QStringLiteral("Queue Film %1 (2020)").arg(i)},
                {QStringLiteral("statusCode"), 4},
                {QStringLiteral("files"), QJsonArray{QJsonObject{
                    {QStringLiteral("name"), QStringLiteral("qf%1.mkv").arg(i)},
                    {QStringLiteral("path"), QStringLiteral("qf%1.mkv").arg(i)},
                    {QStringLiteral("size"), 2000000000LL}
                }}}
            });
        }
        const QByteArray libraryJson = QJsonDocument(QJsonObject{{QStringLiteral("magnets"), magnets}}).toJson(QJsonDocument::Compact);

        FakeServer server;
        int posterReqNum = 0;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            if (req.path == "/api/library")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + libraryJson};
            if (req.path.startsWith("/api/poster")) {
                ++posterReqNum;
                return FakeServer::Response{
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                    R"({"poster":"/api/poster/img/w500/new-ok.jpg","title_ru":"Новый","animation":false,"matcher_version":4})",
                    250
                };
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}"};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        library.refresh();
        QTRY_VERIFY(library.item(906));
        library.setAuth(1);

        const QString q = library.item(901)->posterQueries.first();
        const QString key = posterCacheKey(q, 901);
        const QString reqKey = QStringLiteral("m|") + key;

        // Session 1: simulate an active background request
        const quint64 session1Gen = library.m_sessionGeneration;
        const quint64 oldRev = library.m_posterRevision.value(901);
        const quint64 oldReqId = ++library.m_nextPosterRequestId;
        library.m_posterInflight.insert(reqKey, oldReqId);
        library.m_classifyInflightIds.insert(oldReqId);

        // Logout -> invalidates session 1 and clears active request state
        library.logout();
        QCOMPARE(library.m_classifyInflightIds.size(), 0);
        QVERIFY(library.m_posterInflight.isEmpty());

        // Re-login (Session 2) and launch a new request with the SAME reqKey + queued items
        library.setAuth(1);
        library.refresh();
        QTRY_VERIFY(library.item(906));
        const quint64 session2Gen = library.m_sessionGeneration;
        const quint64 newRev = library.m_posterRevision.value(901);
        const quint64 newReqId = ++library.m_nextPosterRequestId;
        library.m_posterInflight.insert(reqKey, newReqId);
        library.m_classifyInflightIds.insert(newReqId);
        library.m_classifyTodo = {{902, library.item(902)->posterQueries.first()},
                                  {903, library.item(903)->posterQueries.first()},
                                  {904, library.item(904)->posterQueries.first()},
                                  {905, library.item(905)->posterQueries.first()},
                                  {906, library.item(906)->posterQueries.first()}};
        library.m_classifyWindowStart = QDateTime::currentMSecsSinceEpoch();
        library.m_classifyBudgetUsed = 1;

        // Deliver OLD session 1 response FIRST (retryable 503 + stale poster payload)
        ApiResult staleRes;
        staleRes.code = 503;
        staleRes.error.kind = ApiError::Kind::Http;
        staleRes.error.code = 503;
        staleRes.json = QJsonObject{{QStringLiteral("poster"), QStringLiteral("/api/poster/img/w500/stale.jpg")},
                                    {QStringLiteral("title_ru"), QStringLiteral("Старый")}};
        library.handlePosterResponse(key, reqKey, q, 901, oldRev, session1Gen, oldReqId, false, staleRes);

        // New request must stay active, counter must stay 1 (never negative!), no cache/retry polluted
        QCOMPARE(library.m_posterInflight.value(reqKey), newReqId);
        QCOMPARE(library.m_classifyInflightIds.size(), 1);
        QVERIFY(!library.m_posters.contains(key));
        QVERIFY(!library.m_provisionalPosters.contains(key));
        QVERIFY(!library.m_ruTitles.contains(key));
        QVERIFY(!library.m_posterAttempts.contains(reqKey));
        QVERIFY(!library.m_posterRetryAfter.contains(reqKey));
        QCOMPARE(library.m_classifyTodo.size(), 5);

        // Complete the new session's request and verify the background queue resumes within its limit.
        library.m_classifyInflightIds.remove(newReqId);
        ApiResult okRes;
        okRes.code = 200;
        okRes.json = QJsonObject{{QStringLiteral("poster"), QStringLiteral("/api/poster/img/w500/fresh.jpg")},
                                 {QStringLiteral("title_ru"), QStringLiteral("Свежий")},
                                 {QStringLiteral("animation"), false},
                                 {QStringLiteral("matcher_version"), 4}};
        library.handlePosterResponse(key, reqKey, q, 901, newRev, session2Gen, newReqId, false, okRes);
        QCOMPARE(library.m_posters.value(key).path, QStringLiteral("/api/poster/img/w500/fresh.jpg"));
        QCOMPARE(library.m_ruTitles.value(key), QStringLiteral("Свежий"));
        library.drainClassifyQueue();
        QCOMPARE(library.m_classifyInflightIds.size(), 2);
        QCOMPARE(library.m_classifyTodo.size(), 3);
        QTRY_VERIFY_WITH_TIMEOUT(library.m_classifyTodo.isEmpty() && library.m_classifyInflightIds.isEmpty(), 3000);
        QVERIFY(posterReqNum >= 5);
    }

    void warmupReachesBeyond80ItemsAndRespectsColdStartSnapshotLimit() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        QJsonArray magnets;
        for (int i = 1; i <= 85; ++i) {
            magnets.append(QJsonObject{
                {QStringLiteral("id"), 1000 + i},
                {QStringLiteral("name"), QStringLiteral("Old Server Movie %1 (2019)").arg(i, 2, 10, QLatin1Char('0'))},
                {QStringLiteral("statusCode"), 4},
                {QStringLiteral("size"), 1000000000LL + i * 10000000LL},
                {QStringLiteral("files"), QJsonArray{QJsonObject{
                    {QStringLiteral("name"), QStringLiteral("m%1.mkv").arg(i)},
                    {QStringLiteral("path"), QStringLiteral("m%1.mkv").arg(i)},
                    {QStringLiteral("size"), 1000000000LL + i * 10000000LL}
                }}}
            });
        }
        const QByteArray libraryJson = QJsonDocument(QJsonObject{{QStringLiteral("magnets"), magnets}}).toJson(QJsonDocument::Compact);

        FakeServer server;
        QSet<qint64> requestedIds;
        int maxClassifyInflight = 0;
        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            if (req.path == "/api/library")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + libraryJson};
            if (req.path.startsWith("/api/poster")) {
                const QUrlQuery q(QUrl::fromEncoded(req.path));
                const qint64 id = q.queryItemValue(QStringLiteral("magnetId")).toLongLong();
                requestedIds.insert(id);
                maxClassifyInflight = std::max(maxClassifyInflight, int(library.m_classifyInflightIds.size()));
                return FakeServer::Response{
                    QStringLiteral("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                                   R"({"poster":"/api/poster/img/w500/w%1.jpg","title_ru":"Фильм %1","animation":false,"matcher_version":4})")
                        .arg(id).toUtf8()
                };
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}"};
        };

        QSignalSpy snapSpy(&library, &Library::structuralSnapshotPublished);
        library.setAuth(1);
        library.refresh();
        QTRY_VERIFY(library.item(1085));

        // Opens immediately on /api/library data without waiting for /api/poster
        LibraryPage page;
        page.setColumns(4); // pageSize = 12
        page.setLibrary(&library);
        QTRY_COMPARE(page.total(), 85);
        QCOMPARE(page.pageCount(), 8);
        QVERIFY(requestedIds.isEmpty() || !requestedIds.contains(1085));

        // At most one automatic snapshot before interaction
        int autoSnaps = 0;
        for (const auto &args : snapSpy) if (args.at(0).toBool()) ++autoSnaps;
        QVERIFY(autoSnaps <= 1);

        // Exercise all 4 sort modes + page switch without any network calls
        const int reqsBeforeSort = int(server.requests.size());
        for (int sortMode = 0; sortMode < 4; ++sortMode) {
            page.setSortBy(sortMode);
            QTRY_COMPARE(page.total(), 85);
        }
        page.setPage(2);
        QTRY_COMPARE(page.page(), 2);
        QCOMPARE(int(server.requests.size()), reqsBeforeSort);

        // Warmup queue includes item beyond first 80 (id 1085) without opening its page
        library.classifyAnimation();
        bool has1085 = false;
        for (const auto &p : library.m_classifyTodo) if (p.first == 1085) has1085 = true;
        QVERIFY(has1085 || requestedIds.contains(1085) || library.m_posters.contains(posterCacheKey(library.item(1085)->posterQueries.first(), 1085)));
        QTRY_VERIFY_WITH_TIMEOUT(requestedIds.contains(1085), 10000);
        QVERIFY(maxClassifyInflight <= 2);
    }

    void lookupWatchTitleUsesPartOneForCollectionAndPreservesMovieAndSeriesContracts() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });

        const QString nestedPath = QStringLiteral("Коллекция/Фаза 2/02. Тор 2 & Царство тьмы + #1 [2013] 1080p.mkv");
        const QByteArray libraryJson = R"json({"magnets":[
            {"id":801,"name":"MCU Collection","statusCode":4,"tid":"magnet:801",
             "meta":{"source":"tmdb","kind":"collection"},
             "files":[
                {"name":"01. Iron Man (2008).mkv","path":"01. Iron Man (2008).mkv","size":4000000000},
                {"name":"02. Тор 2 & Царство тьмы + #1 [2013] 1080p.mkv","path":"Коллекция/Фаза 2/02. Тор 2 & Царство тьмы + #1 [2013] 1080p.mkv","size":4000000000}
             ]},
            {"id":802,"name":"Solo Movie (2022)","statusCode":4,"tid":"cid:m:solo",
             "files":[{"name":"Solo.mkv","path":"Solo.mkv","size":4000000000}]},
            {"id":803,"name":"Some Series S01","statusCode":4,"tid":"magnet:803",
             "files":[
                {"name":"Some.Series.S01E01.mkv","path":"Some.Series.S01E01.mkv","size":1000000000},
                {"name":"Some.Series.S01E02.mkv","path":"Some.Series.S01E02.mkv","size":1000000000}
             ]}
        ]})json";

        int mode = 0; // 0 = valid tid, 1 = empty tid, 2 = http 500
        QList<QUrlQuery> posterQueries;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"authenticated\":true}"};
            if (req.path == "/api/library")
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + libraryJson};
            if (req.path.startsWith("/api/poster?")) {
                const QUrl url(QString::fromUtf8(req.path));
                posterQueries << QUrlQuery(url);
                if (mode == 2)
                    return FakeServer::Response{"HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\n\r\n{\"error\":\"fail\"}"};
                if (mode == 1)
                    return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"poster\":null,\"tid\":null}"};
                const QString type = QUrlQuery(url).queryItemValue(QStringLiteral("type"));
                const QByteArray body = type == QStringLiteral("tv")
                    ? R"({"tid":"tmdb:tv:500"})"
                    : R"({"tid":"tmdb:movie:76338"})";
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + body};
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}"};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        library.refresh();
        QTRY_VERIFY(library.item(801) && library.item(802) && library.item(803));

        auto lookup = [&](qint64 id, const QString &q, bool series, bool collection) {
            std::optional<QString> out;
            library.lookupWatchTitle(id, q, series, collection, [&](const QString &tid) { out = tid; });
            QTest::qWait(0);
            for (int i = 0; i < 200 && !out; ++i) QTest::qWait(10);
            return out.value_or(QStringLiteral("<timeout>"));
        };

        // Collection: valid response, part=1, type=movie, no tid=, decoded nested q preserved.
        mode = 0;
        QCOMPARE(lookup(801, nestedPath, false, true), QStringLiteral("tmdb:movie:76338"));
        QCOMPARE(posterQueries.size(), 1);
        const auto colQ = posterQueries.last();
        QCOMPARE(colQ.queryItemValue(QStringLiteral("magnetId")), QStringLiteral("801"));
        QCOMPARE(colQ.queryItemValue(QStringLiteral("type")), QStringLiteral("movie"));
        QCOMPARE(colQ.queryItemValue(QStringLiteral("part")), QStringLiteral("1"));
        QVERIFY(!colQ.hasQueryItem(QStringLiteral("tid")));
        QCOMPARE(formDecode(colQ.queryItemValue(QStringLiteral("q"), QUrl::FullyEncoded)).value_or(QString()), nestedPath);

        // Collection: empty response and HTTP error keep empty fallback (never magnet:801 or release tid).
        mode = 1;
        QCOMPARE(lookup(801, nestedPath, false, true), QString());
        mode = 2;
        QCOMPARE(lookup(801, nestedPath, false, true), QString());

        // Regular movie: no part=1, type=movie, keeps release tid fallback on empty/error.
        mode = 0;
        QCOMPARE(lookup(802, QStringLiteral("Solo Movie"), false, false), QStringLiteral("tmdb:movie:76338"));
        QVERIFY(!posterQueries.last().hasQueryItem(QStringLiteral("part")));
        QCOMPARE(posterQueries.last().queryItemValue(QStringLiteral("type")), QStringLiteral("movie"));
        QCOMPARE(posterQueries.last().queryItemValue(QStringLiteral("magnetId")), QStringLiteral("802"));
        mode = 1;
        QCOMPARE(lookup(802, QStringLiteral("Solo Movie"), false, false), QStringLiteral("cid:m:solo"));
        mode = 2;
        QCOMPARE(lookup(802, QStringLiteral("Solo Movie"), false, false), QStringLiteral("cid:m:solo"));

        // Series: no part=1, type=tv, keeps magnet:<id> fallback on empty/error.
        mode = 0;
        QCOMPARE(lookup(803, QStringLiteral("Some Series"), true, false), QStringLiteral("tmdb:tv:500"));
        QVERIFY(!posterQueries.last().hasQueryItem(QStringLiteral("part")));
        QCOMPARE(posterQueries.last().queryItemValue(QStringLiteral("type")), QStringLiteral("tv"));
        QCOMPARE(posterQueries.last().queryItemValue(QStringLiteral("magnetId")), QStringLiteral("803"));
        mode = 1;
        QCOMPARE(lookup(803, QStringLiteral("Some Series"), true, false), QStringLiteral("magnet:803"));
        mode = 2;
        QCOMPARE(lookup(803, QStringLiteral("Some Series"), true, false), QStringLiteral("magnet:803"));
    }
};

QTEST_GUILESS_MAIN(LibraryPosterTest)
#include "LibraryPosterTest.moc"
