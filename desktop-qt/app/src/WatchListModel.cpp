#include "WatchListModel.h"

#include "suslik/core/UrlCoding.h"

#include <QJsonArray>
#include <QPointer>
#include <algorithm>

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
        m_offset = m_pageSize = 0;
        m_busy = m_hasMore = m_loaded = false;
        m_items.clear();
        m_years.clear();
        emit itemsChanged();
        m_error.clear();
        readPage({});
    }
    emit changed();
}

void WatchListModel::load(const QString &option, const QString &query, int year, const QString &kind) {
    if (!discordAccount()) return;
    const bool changedFilter = m_value != option || m_query != query || m_year != year || m_kind != kind;
    m_value = option;
    m_query = query;
    m_year = year;
    m_kind = kind;
    if (changedFilter) {
        m_offset = 0;
        m_items.clear();
        m_hasMore = false;
        emit itemsChanged();
    }
    requestPage(false, changedFilter ? 0 : std::max(m_offset, m_pageSize));
}

void WatchListModel::more() {
    if (!m_busy && m_hasMore) requestPage(true);
}

void WatchListModel::refresh() {
    if (m_loaded && discordAccount()) requestPage(false, std::max(m_offset, m_pageSize));
}

void WatchListModel::requestPage(bool append, int minimum) {
    if (!discordAccount()) return;
    m_loaded = true;
    const auto generation = ++m_request;
    m_busy = true;
    m_error.clear();
    emit changed();
    fetchPage(generation, append ? m_offset : 0, minimum, append ? m_items : QVariantList{});
}

void WatchListModel::fetchPage(quint64 generation, int offset, int minimum, QVariantList entries) {
    QString url = m_route + u"?"_s + m_optionName + u"="_s + core::formEncode(m_value)
        + u"&q="_s + core::formEncode(m_query) + u"&offset="_s + QString::number(offset);
    if (!m_kind.isEmpty()) url += u"&kind="_s + core::formEncode(m_kind);
    if (m_year > 0) url += u"&year="_s + QString::number(m_year);
    if (minimum > offset) url += u"&limit="_s + QString::number(std::min(100, minimum - offset));
    m_api.get(url, [self = QPointer(this), generation, offset, minimum, entries = std::move(entries)](const core::ApiResult &result) mutable {
        if (!self || generation != self->m_request) return;
        if (!result.ok()) {
            self->m_busy = false;
            self->m_error = core::ApiClient::describe(result.error);
            emit self->changed();
            return;
        }
        const auto page = result.json.value(u"items"_s).toArray().toVariantList();
        if (minimum == 0 && offset == 0) self->m_pageSize = result.json.value(u"limit"_s).toInt();
        const int next = offset + page.size();
        const bool hasMore = !page.isEmpty() && result.json.value(u"hasMore"_s).toBool();
        entries += page;
        if (hasMore && next < minimum) {
            self->fetchPage(generation, next, minimum, std::move(entries));
            return;
        }
        self->m_busy = false;
        self->m_offset = next;
        self->m_hasMore = hasMore;
        self->m_years = result.json.value(u"years"_s).toArray().toVariantList();
        self->readPage(result.json);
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
