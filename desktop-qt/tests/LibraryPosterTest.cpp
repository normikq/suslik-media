#include "FakeServer.h"
#include "Library.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"

#include <QDateTime>
#include <QTemporaryDir>
#include <QUrlQuery>

using namespace suslik::app;
using namespace suslik::core;
using testutil::FakeServer;

class LibraryPosterTest : public QObject {
    Q_OBJECT

private slots:
    void fillsInYearForCachedPoster() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());

        const QString path = QStringLiteral("/api/poster/img/w500/blade-runner.jpg");
        const QString title = QStringLiteral("Blade Runner 2049");
        LibraryItem item;
        item.m.name = title;
        item.posterQueries = {title};
        Store::of(QStringLiteral("posters")).put(title.toLower(),
            QString::number(QDateTime::currentMSecsSinceEpoch()) + QLatin1Char('|') + path);

        FakeServer server;
        server.response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                          "{\"poster\":\"/api/poster/img/w500/blade-runner.jpg\",\"year\":\"2017\"}";
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            QCOMPARE(library.posterPath(item.posterQueries), path);
            QVERIFY(library.yearOf(item).isEmpty());
            QTRY_COMPARE(library.yearOf(item), QStringLiteral("2017"));
        }

        Store::resetForTests();
        {
            Library library(api, sync);
            QCOMPARE(library.posterPath(item.posterQueries), path);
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
            QStringLiteral(R"(|{"title":"Film","backdrop":"/api/poster/img/w1280/a.jpg","details":{"cast":"Old Actor","country":"France","directors":"","genres":["Drama"]}})"));
        FakeServer server;
        server.response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
                          R"({"tid":"tmdb:movie:42","title":"Film","cast":"Actor","country":"France","directors":"Director","genres":["Drama"],"details_version":2})";
        ApiClient api(server.base());
        CloudSync sync(api);
        {
            Library library(api, sync);
            QCOMPARE(library.heroFor(movie)->backdrop, QStringLiteral("/api/poster/img/w1280/a.jpg"));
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

};

QTEST_GUILESS_MAIN(LibraryPosterTest)
#include "LibraryPosterTest.moc"
