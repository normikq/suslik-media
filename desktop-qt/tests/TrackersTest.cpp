// RuTracker с ПК и выбор источников (desktop/.../trackers): разбор страниц и cookie, настройки.
#include "suslik/core/Store.h"
#include "suslik/core/Trackers.h"

#include <QJsonArray>
#include <QJsonObject>
#include <QTemporaryDir>
#include <QTest>

using namespace suslik::core;
#define S QStringLiteral

class TrackersTest : public QObject {
    Q_OBJECT
    QTemporaryDir dir;
private slots:
    void init() {
        Store::resetForTests();
        Store::setDirectory(dir.path());
    }

    void settingsDefaults() {
        QVERIFY(TrackerSettings::isEnabled(S("rutor")));        // по умолчанию включены
        QVERIFY(!TrackerSettings::isEnabled(S("rutracker")));   // RuTracker с ПК — нет
        QVERIFY(!TrackerSettings::isEnabled(S("kinozal")));     // Kinozal с ПК — нет
        TrackerSettings::setEnabled(S("tpb"), false);
        QVERIFY(!TrackerSettings::isProviderEnabled(S("The Pirate Bay")));
        QVERIFY(TrackerSettings::isProviderEnabled(S("Something new")));
        QVERIFY(TrackerSettings::isSourceEnabledForHit(S("Rutor + TPB")));   // хотя бы один включён
        QVERIFY(!TrackerSettings::isSourceEnabledForHit(S("TPB")));
        TrackerSettings::setOnlyRussian();
        QVERIFY(RuTracker::enabled());
        QVERIFY(Kinozal::enabled());
        QVERIFY(!TrackerSettings::isEnabled(S("nyaa")));
        QCOMPARE(TrackerSettings::enabledCount(), 4);
        TrackerSettings::setAll(true);
        QCOMPARE(TrackerSettings::enabledCount(), 6);
        QCOMPARE(Store::of(S("local_trackers")).get(S("tracker.nyaa.enabled")).value_or(QString()), S("true"));
    }

    void urlAndCookie() {
        QCOMPARE(RuTracker::url(), S("https://rutracker.org"));
        RuTracker::setUrl(S(" https://rutracker.net/ "));
        QCOMPARE(RuTracker::url(), S("https://rutracker.net"));
        QString err;
        QCOMPARE(RuTracker::validateUrl(S("https://rutracker.org/"), &err), S("https://rutracker.org"));
        QVERIFY(RuTracker::validateUrl(S("http://rutracker.org"), &err).isEmpty());
        QVERIFY(!err.isEmpty());
        QVERIFY(RuTracker::validateUrl(S("https://evil.com"), &err).isEmpty());
        QCOMPARE(RuTracker::validateUrl(S("https://m.rutracker.nl")), S("https://m.rutracker.nl"));

        QCOMPARE(RuTracker::normalizeCookie(S("Cookie: bb_session=abc")), S("bb_session=abc; bb_ssl=1"));
        // переводы строк из буфера обмена в заголовок запроса не попадают
        QCOMPARE(RuTracker::normalizeCookie(S("bb_session=abc\r\nX-Evil: 1; bb_ssl=1\n")), S("bb_session=abcX-Evil: 1; bb_ssl=1"));
        const auto map = RuTracker::parseCookieMap(S("bb_session=abc; empty=; bb_guid=g1; bb_session=xyz"));
        QCOMPARE(RuTracker::cookieHeader(map), S("bb_session=xyz; bb_guid=g1; bb_ssl=1"));
        QCOMPARE(RuTracker::cookieDomain(S("https://www.rutracker.org")), S("rutracker.org"));
        QCOMPARE(RuTracker::cookieDomain(S("https://m.rutracker.net")), S("rutracker.net"));
        QVERIFY(!RuTracker::isReady());
        RuTracker::setEnabled(true);
        RuTracker::setCookie(S(" bb_session=1 "));
        QVERIFY(RuTracker::isReady());
        QCOMPARE(RuTracker::cookie(), S("bb_session=1"));
    }

    void unescape() {
        QCOMPARE(RuTracker::unescapeHtml(S("Tom &amp; Jerry &quot;1&quot; &#1044;&#x44E;&nbsp;x")), S("Tom & Jerry \"1\" Дю x"));
    }

    void parsesTrackerPage() {
        const QString html = S(
            "<table id=\"tor-tbl\"><tr class=\"hl-tr\"><th>head</th></tr>"
            "<tr id=\"trs-tr-123\" class=\"tCenter hl-tr\">"
            "<td><a class=\"gen f\" href=\"tracker.php?f=313\">Зарубежное кино (HD Video)</a></td>"
            "<td><a class=\"med tLink\" href=\"viewtopic.php?t=123\">Дюна / Dune (2021) BDRip <b>1080p</b> &amp; Дубляж</a></td>"
            "<td class=\"row4 small nowrap tor-size\" data-ts_text=\"8589934592\"><a href=\"dl.php?t=123\">8 GB</a></td>"
            "<td class=\"row4 nowrap\" data-ts_text=\"1700000000\"><b class=\"seedmed\">42</b></td>"
            "<td class=\"row4 leechmed\">7</td>"
            "<td data-topic_hash=\"0123456789abcdef0123456789abcdef01234567\" data-ts_text=\"1700000000\">x</td></tr>"
            "<tr id=\"trs-tr-124\" class=\"tCenter\"><td><a href='viewforum.php?f=5'>Игры для ПК</a></td>"
            "<td><a class=\"tLink\" href=\"viewtopic.php?t=124\">Dune: Spice Wars</a></td></tr>"
            "<tr id=\"trs-tr-125\" class=\"tCenter\"><td><a class=\"gen f\" href=\"tracker.php?f=9\">Зарубежные сериалы</a></td>"
            "<td><a class=\"tLink\" href=\"viewtopic.php?t=125\">Дюна: Пророчество (Сезон 1) WEB-DL 1080p</a></td>"
            "<td><a href=\"magnet:?xt=urn:btih:ABC&amp;tr=udp%3A%2F%2Ft.example\">m</a></td></tr></table>");
        const auto hits = RuTracker::parseHtml(html);
        QCOMPARE(hits.size(), 2); // игра отсеяна
        const auto &h = hits[0];
        QCOMPARE(h.id, S("rt_123"));
        QCOMPARE(h.title, S("Дюна / Dune (2021) BDRip 1080p & Дубляж"));
        QCOMPARE(h.size, 8589934592LL);
        QCOMPARE(h.seeders, 42);
        QCOMPARE(h.leechers, 7);
        QCOMPARE(h.kind, S("movie"));
        QCOMPARE(h.source, S("RuTracker"));
        QVERIFY(h.ru);
        QCOMPARE(h.topicId.value_or(QString()), S("123"));
        QCOMPARE(h.localTrackerId.value_or(QString()), S("rutracker"));
        QVERIFY(h.magnet.value_or(QString()).startsWith(S("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=")));
        QVERIFY(!h.date.isEmpty());
        QCOMPARE(hits[1].kind, S("series"));
        // «&amp;» из атрибута href — обычный «&» в ссылке
        QCOMPARE(hits[1].magnet.value_or(QString()), S("magnet:?xt=urn:btih:ABC&tr=udp%3A%2F%2Ft.example"));
    }

    void parsesBrowserJson() {
        const QString j = S(R"([{"topicId":"55","title":"Король Лев (1994) BDRip 1080p","forum":"Мультфильмы","sizeBytes":4294967296,"seeds":9,"leeches":1,"magnet":""},{"topicId":"x","title":"bad"},{"topicId":"56","title":"FIFA 24","forum":"Игры для PS5"}])");
        const auto hits = RuTracker::parseJsonResults(j);
        QCOMPARE(hits.size(), 1);
        QCOMPARE(hits[0].kind, S("cartoon"));
        QCOMPARE(hits[0].forum, S("Мультфильмы"));
        QCOMPARE(hits[0].seeders, 9);
        QVERIFY(!hits[0].magnet);
        QCOMPARE(hits[0].size, 4294967296LL);
    }

    void browserCookies() {
        const QJsonArray arr{
            QJsonObject{{S("domain"), S(".rutracker.org")}, {S("name"), S("bb_session")}, {S("value"), S("s1")}},
            QJsonObject{{S("domain"), S(".google.com")}, {S("name"), S("NID")}, {S("value"), S("n")}},
            QJsonObject{{S("domain"), S("rutracker.org")}, {S("name"), S("cf_clearance")}, {S("value"), S("cf")}}};
        QCOMPARE(RuTracker::formatTrackerCookies(arr, S("https://rutracker.org")).value_or(QString()), S("bb_session=s1; cf_clearance=cf; bb_ssl=1"));
        QVERIFY(!RuTracker::formatTrackerCookies(QJsonArray{arr[1]}, S("https://rutracker.org")));
        // При наличии кук от двух зеркал выбираем точный домен из baseUrl
        QJsonArray both = arr;
        both.append(QJsonObject{{S("domain"), S(".rutracker.net")}, {S("name"), S("bb_session")}, {S("value"), S("s_net")}});
        QCOMPARE(RuTracker::formatTrackerCookies(both, S("https://rutracker.net")).value_or(QString()), S("bb_session=s_net; bb_ssl=1"));
    }

    void firefoxCookies() {
        QByteArray db("SQLite format 3\0\0junk", 22);
        db += QByteArray(".rutracker.org\x01\x02") + "bb_session\x03" + "0-12345678-AbCdEfGhIjKl" + QByteArray(1, '\0') + "bb_guid\x05" + "GUID123";
        QString err;
        QCOMPARE(RuTracker::extractFirefoxCookies(db, S("rutracker"), &err).value_or(QString()), S("bb_session=0-12345678-AbCdEfGhIjKl; bb_guid=GUID123; bb_ssl=1"));
        QVERIFY(!RuTracker::extractFirefoxCookies("nothing here", S("rutracker"), &err));
        QVERIFY(err.contains(S("rutracker")));
        QVERIFY(!RuTracker::extractFirefoxCookies("rutracker.org only", S("rutracker"), &err));
        QVERIFY(err.contains(S("bb_session")));

        // Host-only куки без ведущей точки (rutracker.net/) и выбор свежего зеркала при наличии старого rutracker.org
        QByteArray moz("SQLite format 3\0\0", 17);
        moz += "bb_session0-11111111-OldSessionOrg000.rutracker.org/";
        moz += "bb_session0-22222222-NewSessionNet000rutracker.net/";
        moz += "bb_guidGUIDNET123rutracker.net/";
        QCOMPARE(RuTracker::extractFirefoxCookies(moz, S("rutracker.net"), &err).value_or(QString()),
                 S("bb_session=0-22222222-NewSessionNet000; bb_guid=GUIDNET123; bb_ssl=1"));
    }

    void cp1251() {
        const QString s = S("Дюна №1 ёЁ «x»");
        QCOMPARE(Cp1251::decode(Cp1251::encode(s)), s);
        QCOMPARE(Cp1251::urlEncode(S("Дюна 2")), QByteArray("%C4%FE%ED%E0+2"));
    }

    void years() {
        QCOMPARE(RuTracker::yearOf(S("Дюна 2021")).value_or(QString()), S("2021"));
        QCOMPARE(RuTracker::withoutYear(S("Дюна 2021 часть")), S("Дюна часть"));
        QVERIFY(!RuTracker::yearOf(S("Дюна")));
    }

    void kinozalUrlAndCookie() {
        QCOMPARE(Kinozal::url(), S("https://kinozal.tv"));
        Kinozal::setUrl(S(" https://kinozal.me/ "));
        QCOMPARE(Kinozal::url(), S("https://kinozal.me"));
        QString err;
        QCOMPARE(Kinozal::validateUrl(S("https://kinozal.tv/"), &err), S("https://kinozal.tv"));
        QCOMPARE(Kinozal::validateUrl(S("https://kinozal.guru"), &err), S("https://kinozal.guru"));
        QVERIFY(Kinozal::validateUrl(S("http://kinozal.tv"), &err).isEmpty());
        QVERIFY(Kinozal::validateUrl(S("https://evil.com"), &err).isEmpty());
        QCOMPARE(Kinozal::downloadBaseUrl(S("https://kinozal.me")), S("https://dl.kinozal.me"));
        QCOMPARE(Kinozal::normalizeCookie(S("Cookie: uid=12; pass=abc\r\n")), S("uid=12; pass=abc"));
        const auto map = Kinozal::parseCookieMap(S("uid=12; pass=abc; uid=34"));
        QCOMPARE(RuTracker::cookieHeader(map), S("uid=34; pass=abc"));
        QVERIFY(!Kinozal::isReady());
        QVERIFY(Kinozal::partyAllowed()); // по умолчанию доступ для комнаты включён
        Kinozal::setPartyAllowed(false);
        QVERIFY(!Kinozal::partyAllowed());
        Kinozal::setPartyAllowed(true);
        QVERIFY(Kinozal::partyAllowed());
        Kinozal::setEnabled(true);
        Kinozal::setCookie(S("uid=1; pass=xyz"));
        QVERIFY(Kinozal::isReady());
    }

    void kinozalParsesPageAndJson() {
        const QString html = S(
            "<table class=\"t_peer\">"
            "<tr class=\"bg\"><td class=\"bt\">x</td>"
            "<td class=\"nam\"><a href=\"/details.php?id=2051234\">Дюна / Dune / 2021 / ДБ / BDRip (1080p)</a></td>"
            "<td class=\"s\">12</td><td class=\"s\">8.50 ГБ</td>"
            "<td class=\"sl_s\">54</td><td class=\"sl_p\">6</td><td class=\"s\">15.10.2025</td></tr>"
            "<tr class=\"bg\"><td class=\"bt\"><img onclick=\"location.href='/browse.php?c=23'\"></td>"
            "<td class=\"nam\"><a href=\"/details.php?id=2051235\">Cyberpunk 2077 (2020)</a></td>"
            "<td class=\"s\">1</td><td class=\"s\">4.2 ГБ</td>"
            "<td class=\"sl_s\">10</td><td class=\"sl_p\">1</td><td class=\"s\">16.10.2025</td></tr>"
            "</table>");
        const auto hits = Kinozal::parseHtml(html);
        QCOMPARE(hits.size(), 1);
        QCOMPARE(hits[0].id, S("kz_2051234"));
        QCOMPARE(hits[0].source, S("Kinozal"));
        QCOMPARE(hits[0].topicId.value_or(QString()), S("2051234"));
        QCOMPARE(hits[0].localTrackerId.value_or(QString()), S("kinozal"));
        QCOMPARE(hits[0].seeders, 54);
        QCOMPARE(hits[0].leechers, 6);
        QCOMPARE(hits[0].date, S("15.10.2025"));
        QVERIFY(hits[0].size > 8LL * 1024 * 1024 * 1024);

        const QString j = S(R"([
            {"topicId":"99","title":"Шрек / Shrek (2001) Мультфильм 1080p","sizeText":"4,5 ГБ","seeds":12,"leeches":2,"date":"01.02.2024","forum":"Мультфильмы"},
            {"topicId":"100","title":"Аркейн (2024) Сезон 2 WEB-DL","categoryId":3},
            {"topicId":"101","title":"Ведьмак (2023) Сезон гроз","categoryId":2}
        ])");
        const auto jhits = Kinozal::parseJsonResults(j);
        QCOMPARE(jhits.size(), 1);
        QCOMPARE(jhits[0].id, S("kz_99"));
        QCOMPARE(jhits[0].kind, S("cartoon"));
        QCOMPARE(jhits[0].forum, S("Мультфильмы"));
        QVERIFY(jhits[0].size > 4LL * 1024 * 1024 * 1024);
    }

    void kinozalHashAndCookies() {
        const QString hash = S("0123456789abcdef0123456789abcdef01234567");
        QCOMPARE(Kinozal::extractInfoHash(S("<li>Инфо хеш: ") + hash.toUpper() + S("</li>")), hash);
        QVERIFY(Kinozal::buildMagnet(hash, S("Дюна")).startsWith(S("magnet:?xt=urn:btih:") + hash + S("&dn=")));
        QVERIFY(Kinozal::buildMagnet(S("bad"), S("x")).isEmpty());

        const QJsonArray arr{
            QJsonObject{{S("domain"), S(".kinozal.tv")}, {S("name"), S("uid")}, {S("value"), S("42")}},
            QJsonObject{{S("domain"), S(".kinozal.tv")}, {S("name"), S("pass")}, {S("value"), S("secretpass123")}},
            QJsonObject{{S("domain"), S(".kinozal.me")}, {S("name"), S("uid")}, {S("value"), S("99")}},
            QJsonObject{{S("domain"), S(".kinozal.me")}, {S("name"), S("pass")}, {S("value"), S("otherMirrorPass")}},
            QJsonObject{{S("domain"), S(".google.com")}, {S("name"), S("NID")}, {S("value"), S("n")}}};
        // Куки от другого зеркала (.me) не должны перезаписывать выбранное (.tv) и наоборот
        QCOMPARE(Kinozal::formatTrackerCookies(arr, S("https://kinozal.tv")).value_or(QString()), S("uid=42; pass=secretpass123"));
        QCOMPARE(Kinozal::formatTrackerCookies(arr, S("https://kinozal.me")).value_or(QString()), S("uid=99; pass=otherMirrorPass"));
        QVERIFY(!Kinozal::formatTrackerCookies(arr, S("https://kinozal.guru")));
        QVERIFY(!Kinozal::formatTrackerCookies(QJsonArray{arr[0]}, S("https://kinozal.tv")));

        QByteArray db("SQLite format 3\0\0junk", 22);
        // Другой сайт с теми же именами кук (uid/pass) не должен перехватываться
        db += QByteArray("\x01") + "uid" + "11111" + ".other-site.com/";
        db += QByteArray("\x01") + "pass" + "WRONG_OTHER_SITE_PASS_VALUE" + ".other-site.com/";
        // Строки moz_cookies для kinozal.tv и kinozal.me (в SQLite name, value, host, path идут подряд)
        db += QByteArray("\x01") + "uid" + "98765" + ".kinozal.tv/";
        db += QByteArray("\x01") + "pass" + "AbCdEfGhIjKlMnOpQrSt" + ".kinozal.tv/";
        // Более свежая запись в WAL для .tv должна победить старую, а .me не должна подменить .tv
        db += QByteArray("\x01") + "pass" + "FreshWalPass12345678" + ".kinozal.tv/";
        db += QByteArray("\x01") + "uid" + "55555" + ".kinozal.me/";
        db += QByteArray("\x01") + "pass" + "MirrorMePass98765432" + ".kinozal.me/";
        QString err;
        QCOMPARE(Kinozal::extractFirefoxCookies(db, S("kinozal.tv"), &err).value_or(QString()), S("uid=98765; pass=FreshWalPass12345678"));
        QCOMPARE(Kinozal::extractFirefoxCookies(db, S("kinozal.me"), &err).value_or(QString()), S("uid=55555; pass=MirrorMePass98765432"));
    }
};

QTEST_GUILESS_MAIN(TrackersTest)
#include "TrackersTest.moc"
