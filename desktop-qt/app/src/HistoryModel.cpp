#include "HistoryModel.h"

#include <QPointer>
#include <QUrl>

namespace suslik::app {

using namespace Qt::StringLiterals;

HistoryModel::HistoryModel(core::ApiClient &api, QObject *parent)
    : WatchListModel(api, u"/api/history"_s, u"filter"_s, parent) {}

void HistoryModel::remove(const QString &tid) {
    if (!discordAccount()) return;
    auto url = u"/api/history"_s;
    if (!tid.isEmpty()) url += u"/"_s + QString::fromLatin1(QUrl::toPercentEncoding(tid));
    m_api.del(url, [self = QPointer(this), session = m_session](const core::ApiResult &result) {
        if (!self || self->m_session != session) return;
        self->report(result);
        if (result.ok()) self->refresh();
    });
}

void HistoryModel::clear() {
    remove({});
}

} // namespace suslik::app
