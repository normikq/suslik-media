#include "FakeServer.h"
#include "Library.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"

#include <QDateTime>
#include <QTemporaryDir>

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
};

QTEST_GUILESS_MAIN(LibraryPosterTest)
#include "LibraryPosterTest.moc"
