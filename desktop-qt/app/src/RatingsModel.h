#pragma once

#include "WatchListModel.h"

namespace suslik::app {

class RatingsModel final : public WatchListModel {
    Q_OBJECT
    Q_PROPERTY(int count READ count NOTIFY changed)
    Q_PROPERTY(double average READ average NOTIFY changed)
    Q_PROPERTY(bool privateRatings READ privateRatings NOTIFY changed)
    Q_PROPERTY(QVariantMap detail READ detail NOTIFY detailChanged)
    Q_PROPERTY(QVariantMap prompt READ prompt NOTIFY promptChanged)

public:
    explicit RatingsModel(core::ApiClient &api, QObject *parent = nullptr);
    int count() const { return m_count; }
    double average() const { return m_average; }
    bool privateRatings() const { return m_user && m_user->ratingsPrivate; }
    QVariantMap detail() const { return m_detail.toVariantMap(); }
    QVariantMap prompt() const { return m_prompt.toVariantMap(); }
    void applySession(const core::SessionInfo &session) override;

    Q_INVOKABLE void loadTitle(const QString &tid);
    Q_INVOKABLE void rate(const QString &tid, int score, const QString &title);
    Q_INVOKABLE void removeRating(const QString &tid);
    Q_INVOKABLE void setPrivate(bool value);
    Q_INVOKABLE void markWatched(const QString &tid, bool completed, const QString &title, qint64 magnetId, int season, int episode,
                                 const QString &fileKey = {});
    Q_INVOKABLE void dismiss(bool permanent = true);
    void requestPrompt(const QString &tid, const QString &title);

signals:
    void detailChanged();
    void promptChanged();
    void ratingsChanged();
    void privacyChanged(const QString &userId, bool value);
    void historyChanged();
    void progressReset(const QString &tid, qint64 magnetId, const QString &fileKey,
                       const QString &lastFileKey, int season, int episode, qint64 requestedAt);

private:
    void readPage(const QJsonObject &data) override;
    void finishMutation(const QString &tid, const core::ApiResult &result);
    void checkPrompt(const QString &tid, const QString &title, quint64 generation, int retries);
    int m_count = 0;
    double m_average = 0;
    quint64 m_detailRequest = 0, m_promptRequest = 0;
    QString m_tid;
    QJsonObject m_detail, m_prompt;
};

} // namespace suslik::app
