#pragma once

#include <QObject>
#include <QJsonObject>
#include <QVariantList>

#include "suslik/core/ApiClient.h"
#include "suslik/core/Auth.h"

namespace suslik::app {

class WatchListModel : public QObject {
    Q_OBJECT
    Q_PROPERTY(QVariantList items READ items NOTIFY itemsChanged)
    Q_PROPERTY(bool busy READ busy NOTIFY changed)
    Q_PROPERTY(bool discordAccount READ discordAccount NOTIFY changed)
    Q_PROPERTY(bool hasMore READ hasMore NOTIFY changed)
    Q_PROPERTY(QString error READ error NOTIFY changed)

public:
    WatchListModel(core::ApiClient &api, QString route, QString option, QObject *parent = nullptr);

    QVariantList items() const { return m_items; }
    bool busy() const { return m_busy; }
    bool discordAccount() const { return m_user && m_user->isDiscordAccount(); }
    bool hasMore() const { return m_hasMore; }
    QString error() const { return m_error; }

    virtual void applySession(const core::SessionInfo &session);
    Q_INVOKABLE void load(const QString &option, const QString &query);
    Q_INVOKABLE void more();
    Q_INVOKABLE void refresh();

signals:
    void changed();
    void itemsChanged();
    void failed(const QString &message);

protected:
    void requestPage(bool append);
    virtual void readPage(const QJsonObject &) {}
    void report(const core::ApiResult &result);
    core::ApiClient &m_api;
    std::optional<core::UserProfile> m_user;
    quint64 m_session = 0;

private:
    QString m_route, m_optionName, m_value, m_query, m_error;
    QVariantList m_items;
    quint64 m_request = 0;
    int m_offset = 0;
    bool m_busy = false, m_hasMore = false, m_loaded = false;
};

} // namespace suslik::app
