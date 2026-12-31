#include "RatingsModel.h"

#include <QDateTime>
#include <QPointer>
#include <QTimer>
#include <QUrl>

namespace suslik::app {

using namespace Qt::StringLiterals;

namespace {
QString encoded(const QString &tid) { return QString::fromLatin1(QUrl::toPercentEncoding(tid)); }
QString rating(const QString &tid) { return u"/api/ratings/"_s + encoded(tid); }
QString titleDetails(const QString &tid) { return u"/api/ratings/title/"_s + encoded(tid); }
}

RatingsModel::RatingsModel(core::ApiClient &api, QObject *parent)
    : WatchListModel(api, u"/api/ratings/me"_s, u"sort"_s, parent) {}

void RatingsModel::applySession(const core::SessionInfo &session) {
    const auto generation = m_session;
    WatchListModel::applySession(session);
    if (generation == m_session) return;
    ++m_detailRequest;
    ++m_promptRequest;
    m_tid.clear();
    m_detail = {};
    m_prompt = {};
    emit detailChanged();
    emit promptChanged();
}

void RatingsModel::readPage(const QJsonObject &data) {
    m_count = data.value(u"count"_s).toInt();
    m_average = data.value(u"average"_s).toDouble();
}

void RatingsModel::loadTitle(const QString &tid) {
    const auto generation = ++m_detailRequest;
    if (m_tid != tid) {
        m_tid = tid;
        m_detail = {};
        emit detailChanged();
    }
    if (tid.isEmpty() || !m_user) return;
    m_api.get(titleDetails(tid), [self = QPointer(this), generation](const core::ApiResult &result) {
        if (!self || self->m_detailRequest != generation || !result.ok() || self->m_detail == result.json) return;
        self->m_detail = result.json;
        emit self->detailChanged();
    });
}

void RatingsModel::finishMutation(const QString &tid, const core::ApiResult &result) {
    report(result);
    if (!result.ok()) return;
    if (m_tid == tid || m_detail.value(u"tid"_s).toString() == tid) {
        ++m_detailRequest;
        m_detail = result.json;
        emit detailChanged();
    }
    if (m_prompt.value(u"tid"_s).toString() == tid) {
        m_prompt = {};
        emit promptChanged();
    }
    refresh();
    emit ratingsChanged();
}

void RatingsModel::rate(const QString &tid, int score, const QString &title) {
    if (!discordAccount() || tid.isEmpty() || score < 1 || score > 10) return;
    m_api.put(rating(tid), {{u"score"_s, score}, {u"title"_s, title}},
        [self = QPointer(this), session = m_session, tid](const core::ApiResult &result) {
            if (self && self->m_session == session) self->finishMutation(tid, result);
        });
}

void RatingsModel::removeRating(const QString &tid) {
    if (!discordAccount() || tid.isEmpty()) return;
    m_api.del(rating(tid), [self = QPointer(this), session = m_session, tid](const core::ApiResult &result) {
        if (self && self->m_session == session) self->finishMutation(tid, result);
    });
}

void RatingsModel::setPrivate(bool value) {
    if (!discordAccount()) return;
    m_api.post(u"/api/ratings/privacy"_s, {{u"private"_s, value}},
        [self = QPointer(this), session = m_session](const core::ApiResult &result) {
            if (!self || self->m_session != session) return;
            self->report(result);
            if (!result.ok()) return;
            self->m_user->ratingsPrivate = result.json.value(u"private"_s).toBool();
            emit self->privacyChanged(self->m_user->id, self->m_user->ratingsPrivate);
            emit self->changed();
        });
}

void RatingsModel::markWatched(const QString &tid, bool completed, const QString &title, qint64 magnetId, int season, int episode,
                               const QString &fileKey) {
    if (!discordAccount() || tid.isEmpty()) return;
    QJsonObject body{{u"completed"_s, completed}, {u"title"_s, title}};
    if (magnetId > 0) body.insert(u"magnetId"_s, magnetId);
    if (season >= 0) body.insert(u"s"_s, season);
    if (episode >= 0) body.insert(u"e"_s, episode);
    const auto watched = m_detail.value(u"tid"_s).toString() == tid ? m_detail.value(u"watched"_s).toObject() : QJsonObject{};
    const int resetEpisode = episode >= 0 ? episode : watched.value(u"e"_s).toInt(-1);
    const int resetSeason = season >= 0 ? season : watched.value(u"s"_s).toInt(1);
    const auto unit = resetEpisode >= 0
        ? watched.value(u"episodes"_s).toObject().value(u"S%1E%2"_s.arg(resetSeason).arg(resetEpisode)).toObject() : watched;
    const QString lastFileKey = unit.value(u"lastFileKey"_s).toString();
    const qint64 requestedAt = QDateTime::currentMSecsSinceEpoch();
    m_api.post(u"/api/history/"_s + encoded(tid) + u"/watched"_s, body,
        [self = QPointer(this), session = m_session, tid, completed, magnetId, fileKey, lastFileKey,
         resetSeason, resetEpisode, requestedAt](const core::ApiResult &result) {
            if (!self || self->m_session != session) return;
            self->report(result);
            if (!result.ok()) return;
            if (!completed && result.json.value(u"progressReset"_s).toBool(true))
                emit self->progressReset(tid, magnetId, fileKey, lastFileKey, resetSeason, resetEpisode, requestedAt);
            if (self->m_tid == tid || self->m_detail.value(u"tid"_s).toString() == tid)
                self->loadTitle(self->m_tid);
            emit self->historyChanged();
        });
}

void RatingsModel::requestPrompt(const QString &tid, const QString &title) {
    if (!discordAccount() || tid.isEmpty()) return;
    checkPrompt(tid, title, ++m_promptRequest, 3);
}

void RatingsModel::checkPrompt(const QString &tid, const QString &title, quint64 generation, int retries) {
    m_api.get(titleDetails(tid), [self = QPointer(this), tid, title, generation, retries](const core::ApiResult &result) {
        if (!self || self->m_promptRequest != generation || !result.ok() || result.json.value(u"myRating"_s).isDouble()) return;
        const QString canonical = result.json.value(u"tid"_s).toString(tid);
        self->m_api.post(rating(canonical) + u"/prompt-seen"_s, {{u"dismissed"_s, false}},
            [self, canonical, title, generation, retries](const core::ApiResult &claim) {
                if (!self || self->m_promptRequest != generation || !claim.ok()) return;
                if (claim.json.value(u"ok"_s).toBool()) {
                    self->m_prompt = {{u"tid"_s, canonical}, {u"title"_s, title}};
                    emit self->promptChanged();
                } else if (retries > 0 && claim.json.value(u"reason"_s).toString() == u"not_completed"_s) {
                    QTimer::singleShot(1000, self, [self, canonical, title, generation, retries] {
                        if (self->m_promptRequest == generation) self->checkPrompt(canonical, title, generation, retries - 1);
                    });
                }
            });
    });
}

void RatingsModel::dismiss(bool permanent) {
    const QString tid = m_prompt.value(u"tid"_s).toString();
    if (tid.isEmpty()) return;
    m_prompt = {};
    emit promptChanged();
    if (permanent) m_api.post(rating(tid) + u"/prompt-seen"_s, {{u"dismissed"_s, true}}, [](const core::ApiResult &) {});
}

} // namespace suslik::app
