#include "KinozalClient.h"
#include "BrowserBridge.h"
#include "../player/PlayerLog.h"

#include "suslik/core/Strings.h"
#include "suslik/core/Trackers.h"

#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QPointer>
#include <QRegularExpression>
#include <QUrl>

namespace suslik::app::kinozal {

using namespace suslik::core;

namespace {
QString S(const char *s) { return QString::fromUtf8(s); }

const QByteArray kUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0";

QNetworkAccessManager &nam() {
    static QNetworkAccessManager *m = new QNetworkAccessManager();
    return *m;
}

void get(const QString &url, const QString &cookie, int timeoutMs, const QList<std::pair<QByteArray, QByteArray>> &headers,
         QObject *ctx, std::function<void(int code, QByteArray body, QString error)> cb) {
    QNetworkRequest req{QUrl(url)};
    req.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
    req.setAttribute(QNetworkRequest::Http2AllowedAttribute, false);
    req.setTransferTimeout(timeoutMs);
    req.setRawHeader("User-Agent", kUserAgent);
    req.setRawHeader("Cookie", cookie.toUtf8());
    for (const auto &[k, v] : headers) req.setRawHeader(k, v);
    QNetworkReply *reply = nam().get(req);
    QPointer<QObject> guard(ctx);
    QObject::connect(reply, &QNetworkReply::finished, reply, [reply, guard, cb] {
        reply->deleteLater();
        if (!guard) return;
        const int code = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QByteArray body = reply->readAll();
        QString err;
        if (code == 0) err = reply->errorString().isEmpty() ? tx(S("trackers.connection_error")) : reply->errorString();
        cb(code, body, err);
    });
}

QString userFromPage(const QString &html, const QString &uid) {
    if (!uid.isEmpty()) {
        const QRegularExpression reUid(
            S(R"rx(href=['"]/?userdetails\.php\?id=)rx") + QRegularExpression::escape(uid) + S(R"rx([^'"]*['"][^>]*>([^<]+)<)rx"),
            QRegularExpression::CaseInsensitiveOption);
        if (const auto m = reUid.match(html); m.hasMatch()) return RuTracker::unescapeHtml(m.captured(1)).trimmed();
    }
    if (html.contains(S("logout"), Qt::CaseInsensitive) || html.contains(S("exit.php"), Qt::CaseInsensitive)) {
        static const QRegularExpression re1(S(R"rx(href=['"]/?userdetails\.php\?id=\d+[^'"]*['"][^>]*>([^<]+)<)rx"),
                                            QRegularExpression::CaseInsensitiveOption);
        if (const auto m = re1.match(html); m.hasMatch()) return RuTracker::unescapeHtml(m.captured(1)).trimmed();
        return S("Kinozal");
    }
    return {};
}

QString authorizationStatus(const QString &user) {
    return tx(S("trackers.kz_authorized_as"), {{"user", user}, {"note", browserNote()}});
}

void testDirect(const QString &base, const QString &cookie, QObject *ctx, std::function<void(bool, QString)> cb) {
    QString uid;
    for (const auto &[k, v] : Kinozal::parseCookieMap(cookie))
        if (k == S("uid")) { uid = v; break; }
    get(base + S("/my.php"), cookie, 10000, {{"Accept-Language", "ru,en;q=0.9"}}, ctx,
        [cb, uid](int code, const QByteArray &body, const QString &err) {
            if (code == 0) { cb(false, err); return; }
            if (code == 301 || code == 302) { cb(false, tx(S("trackers.session_rejected"))); return; }
            const QString html = Cp1251::decode(body);
            if (html.contains(S("Just a moment")) || html.contains(S("challenge-platform"))) {
                const QString tip = BrowserBridge::isAnyAvailable()
                                        ? tx(S("trackers.tip_login_button"), {{"browser", BrowserBridge::activeBrowserName()}}) : QString();
                cb(false, tx(S("trackers.cloudflare_check"), {{"tip", tip}}));
                return;
            }
            if (html.contains(S("name=\"password\"")) || html.contains(S("name='password'")) || html.contains(S("takelogin.php"))) {
                cb(false, tx(S("trackers.session_rejected")));
                return;
            }
            if (const QString user = userFromPage(html, uid); !user.isEmpty()) {
                cb(true, authorizationStatus(user));
                return;
            }
            cb(false, tx(S("trackers.failed_check_response")));
        });
}

void query(const QString &q, const QString &base, QObject *ctx, std::function<void(QList<SearchHit>, QString)> cb) {
    auto direct = [q, base, ctx, cb] {
        const QString c = Kinozal::normalizeCookie(Kinozal::cookie());
        const QString url = base + S("/browse.php?s=") + QString::fromLatin1(Cp1251::urlEncode(q)) +
                            S("&g=0&c=0&v=0&d=0&w=0&t=0&f=0");
        get(url, c, 15000,
            {{"Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"},
             {"Accept-Language", "ru,en;q=0.9"},
             {"Referer", (base + S("/browse.php")).toUtf8()}},
            ctx, [cb](int code, const QByteArray &body, const QString &err) {
                if (code == 0) { cb({}, err); return; }
                if (code == 403) { cb({}, S("Cloudflare 403 (защита от ботов)")); return; }
                if (code != 200) { cb({}, S("HTTP %1").arg(code)); return; }
                const QString html = Cp1251::decode(body);
                if (html.contains(S("Just a moment"), Qt::CaseInsensitive) || html.contains(S("challenge-platform"), Qt::CaseInsensitive)) {
                    cb({}, S("Cloudflare Turnstile проверка"));
                    return;
                }
                const bool hasLogin = html.contains(S("name=\"password\"")) || html.contains(S("name='password'"));
                const bool hasTable = html.contains(S("class=\"bg\"")) || html.contains(S("class='bg'")) || html.contains(S("details.php?id="));
                if (hasLogin && !hasTable && !html.contains(S("userdetails.php"))) {
                    cb({}, S("куки не приняты — обновите вход Kinozal в «Трекеры»"));
                    return;
                }
                cb(Kinozal::parseHtml(html), {});
            });
    };
    if (!BrowserBridge::isAvailable()) { direct(); return; }
    BrowserBridge::instance().searchKinozalHtml(base, q, Kinozal::parseCookieMap(Kinozal::cookie()), ctx,
        [cb, direct](std::optional<QString> json, const QString &error) {
            if (json) {
                const QString t = json->trimmed();
                cb(t.isEmpty() || t == S("[]") ? QList<SearchHit>{} : Kinozal::parseJsonResults(t), {});
                return;
            }
            if (!error.isEmpty()) { cb({}, error); return; }
            direct();
        });
}

} // namespace

QString browserNote() {
    const QString via = BrowserBridge::isAnyAvailable() ? BrowserBridge::activeBrowserName() : QString();
    const auto src = Browsers::fromKey(Kinozal::cookieSource());
    const QString from = src ? Browsers::displayName(*src) : QString();
    if (!from.isEmpty() && !via.isEmpty() && from != via) return tx(S("trackers.note_from_via"), {{"from", from}, {"via", via}});
    if (!from.isEmpty()) return S(" · ") + from;
    if (!via.isEmpty()) return S(" · ") + via;
    return {};
}

void testConnection(QObject *ctx, std::function<void(bool, QString)> cb) {
    const QString c = Kinozal::normalizeCookie(Kinozal::cookie());
    if (c.trimmed().isEmpty()) { cb(false, tx(S("trackers.no_cookies"))); return; }
    QString err;
    const QString base = Kinozal::validateUrl(Kinozal::url(), &err);
    if (base.isEmpty()) { cb(false, err.isEmpty() ? tx(S("trackers.invalid_url")) : err); return; }

    if (BrowserBridge::isAnyAvailable()) {
        QPointer<QObject> guard(ctx);
        BrowserBridge::instance().checkKinozalConnection(base, Kinozal::parseCookieMap(c), ctx,
            [guard, base, c, cb](bool ok, const QString &message, const QString &updated) {
                if (ok) {
                    if (!updated.isEmpty()) Kinozal::setCookie(updated);
                    cb(true, authorizationStatus(message));
                    return;
                }
                const bool rejected = message.contains(S("Сессия не принята")) || message.contains(tx(S("trackers.session_rejected")));
                const bool retry = message.contains(S("Cloudflare")) || message.contains(S("таймаут")) || message.contains(tx(S("trackers.timeout")));
                if (rejected || !retry || !guard) { cb(false, message); return; }
                testDirect(base, c, guard, cb);
            });
        return;
    }
    testDirect(base, c, ctx, cb);
}

void search(const QString &query_, QObject *ctx, std::function<void(QList<SearchHit>, QString)> cb) {
    const QString q = query_.trimmed();
    if (q.size() < 2 || !Kinozal::isReady()) { cb({}, {}); return; }
    QString err;
    const QString base = Kinozal::validateUrl(Kinozal::url(), &err);
    if (base.isEmpty()) { cb({}, err.isEmpty() ? tx(S("trackers.invalid_url")) : err); return; }
    QPointer<QObject> guard(ctx);
    query(q, base, ctx, [q, base, guard, cb](const QList<SearchHit> &hits, const QString &error) {
        if (!error.isEmpty() || !hits.isEmpty()) { cb(hits, error); return; }
        const auto year = RuTracker::yearOf(q);
        const QString clean = RuTracker::withoutYear(q);
        if (!year || clean.size() < 2 || !guard) { cb(hits, error); return; }
        query(clean, base, guard, [year, cb](const QList<SearchHit> &more, const QString &error2) {
            if (!error2.isEmpty()) { cb({}, error2); return; }
            QList<SearchHit> same;
            for (const auto &h : more)
                if (h.title.contains(*year)) same << h;
            cb(same.isEmpty() ? more : same, {});
        });
    });
}

void resolveMagnet(const QString &topicId, const QString &title, QObject *ctx, std::function<void(QString)> cb) {
    static const QRegularExpression digits(S("^\\d+$"));
    if (!digits.match(topicId).hasMatch() || !Kinozal::isReady()) { cb({}); return; }
    const QString base = Kinozal::validateUrl(Kinozal::url());
    if (base.isEmpty()) { cb({}); return; }
    QPointer<QObject> guard(ctx);
    auto direct = [base, topicId, title, guard, cb] {
        if (!guard) return;
        const QString c = Kinozal::normalizeCookie(Kinozal::cookie());
        if (c.isEmpty()) { cb({}); return; }
        const QByteArray referer = (base + S("/details.php?id=") + topicId).toUtf8();
        get(base + S("/get_srv_details.php?id=") + topicId + S("&action=2"), c, 12000,
            {{"Referer", referer}, {"X-Requested-With", "XMLHttpRequest"}}, guard,
            [base, topicId, title, c, guard, cb](int code, const QByteArray &body, const QString &) {
                if (code == 200) {
                    const QString hash = Kinozal::extractInfoHash(Cp1251::decode(body));
                    if (!hash.isEmpty()) { cb(Kinozal::buildMagnet(hash, title)); return; }
                }
                if (!guard) return;
                get(base + S("/details.php?id=") + topicId, c, 12000, {}, guard,
                    [title, cb](int code2, const QByteArray &body2, const QString &) {
                        if (code2 == 200) {
                            const QString hash = Kinozal::extractInfoHash(Cp1251::decode(body2));
                            if (!hash.isEmpty()) { cb(Kinozal::buildMagnet(hash, title)); return; }
                        }
                        cb({});
                    });
            });
    };
    if (!BrowserBridge::isAvailable()) { direct(); return; }
    BrowserBridge::instance().resolveKinozalHash(base, topicId, Kinozal::parseCookieMap(Kinozal::cookie()), ctx,
        [cb, direct, title, topicId](const QString &hash) {
            const QString magnet = Kinozal::buildMagnet(hash, title);
            if (!magnet.isEmpty()) { cb(magnet); return; }
            PlayerLog::write(S("[trackers] kinozal hash id=%1 через браузер пуст — пробую напрямую").arg(topicId));
            direct();
        });
}

void downloadTorrent(const QString &topicId, QObject *ctx, std::function<void(QByteArray)> cb) {
    static const QRegularExpression digits(S("^\\d+$"));
    auto head = [](const QByteArray &b) {
        QString t = QString::fromUtf8(b.left(160)).simplified();
        static const QRegularExpression tags(S("<[^>]*>"));
        static const QRegularExpression token(S("[A-Za-z0-9+/=_%.:?&-]{24,}"));
        t.replace(tags, S(" "));
        t.replace(token, S("…"));
        return t.simplified().left(100);
    };
    if (!digits.match(topicId).hasMatch() || !Kinozal::isReady()) {
        PlayerLog::write(S("[trackers] kinozal torrent id=%1: Kinozal не настроен").arg(topicId));
        cb({});
        return;
    }
    const QString base = Kinozal::validateUrl(Kinozal::url());
    if (base.isEmpty()) { cb({}); return; }
    const QString c = Kinozal::normalizeCookie(Kinozal::cookie());
    if (c.isEmpty()) { cb({}); return; }
    const QString dlUrl = Kinozal::downloadBaseUrl(base) + S("/download.php?id=") + topicId;
    get(dlUrl, c, 20000, {{"Referer", (base + S("/details.php?id=") + topicId).toUtf8()}}, ctx,
        [cb, topicId, head](int code, const QByteArray &body, const QString &err) {
            const bool ok = code == 200 && body.startsWith('d');
            if (!ok)
                PlayerLog::write(S("[trackers] kinozal torrent id=%1: HTTP %2, %3 байт%4, начало: %5")
                                     .arg(topicId).arg(code).arg(body.size())
                                     .arg(err.isEmpty() ? QString() : S(", ") + err).arg(head(body)));
            cb(ok ? body : QByteArray());
        });
}

} // namespace suslik::app::kinozal
