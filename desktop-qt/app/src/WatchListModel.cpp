#include "WatchListModel.h"

#include "suslik/core/UrlCoding.h"

#include <QJsonArray>
#include <QPointer>

namespace suslik::app {

using namespace Qt::StringLiterals;

WatchListModel::WatchListModel(core::ApiClient &api, QString route, QString option, QObject *parent)
    : QObject(parent), m_api(api), m_route(std::move(route)), m_optionName(std::move(option)) {}

void WatchListModel::applySession(const core::SessionInfo &session) {
    const auto previous = m_user;
    m_user = session.authenticated ? session.user : std::nullopt;
    if (previous == m_user) return;
    if (!previous || !m_user || previous->id != m_user->id) {
        ++m_session;
        ++m_request;
        m_offset = 0;
        m_busy = m_hasMore = m_loaded = false;
        m_items.clear();
        emit itemsChanged();
        m_error.clear();
        readPage({});
    }
    emit changed();
}

void WatchListModel::load(const QString &option, const QString &query) {
    if (!discordAccount()) return;
    const bool changedFilter = m_value != option || m_query != query;
    m_value = option;
    m_query = query;
    if (changedFilter) {
        m_items.clear();
        m_hasMore = false;
        emit itemsChanged();
    }
    requestPage(false);
}

void WatchListModel::more() {
    if (!m_busy && m_hasMore) requestPage(true);
}

void WatchListModel::refresh() {
    if (m_loaded && discordAccount()) requestPage(false);
}

void WatchListModel::requestPage(bool append) {
    if (!discordAccount()) return;
    m_loaded = true;
    const auto generation = ++m_request;
    const int offset = append ? m_offset : 0;
    m_busy = true;
    m_error.clear();
    emit changed();
    const QString url = m_route + u"?"_s + m_optionName + u"="_s + core::formEncode(m_value)
        + u"&q="_s + core::formEncode(m_query) + u"&offset="_s + QString::number(offset);
    m_api.get(url, [self = QPointer(this), generation, offset, append](const core::ApiResult &result) {
        if (!self || generation != self->m_request) return;
        self->m_busy = false;
        if (!result.ok()) {
            self->m_error = core::ApiClient::describe(result.error);
            emit self->changed();
            return;
        }
        QVariantList entries = result.json.value(u"items"_s).toArray().toVariantList();
        self->m_offset = offset + entries.size();
        self->m_hasMore = result.json.value(u"hasMore"_s).toBool();
        self->readPage(result.json);
        if (append) entries = self->m_items + entries;
        if (self->m_items != entries) {
            self->m_items = std::move(entries);
            emit self->itemsChanged();
        }
        emit self->changed();
    });
}

void WatchListModel::report(const core::ApiResult &result) {
    if (!result.ok()) emit failed(core::ApiClient::describe(result.error));
}

} // namespace suslik::app
