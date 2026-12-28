#pragma once

#include "WatchListModel.h"

namespace suslik::app {

class HistoryModel final : public WatchListModel {
    Q_OBJECT
public:
    explicit HistoryModel(core::ApiClient &api, QObject *parent = nullptr);
    Q_INVOKABLE void remove(const QString &tid);
    Q_INVOKABLE void clear();
};

} // namespace suslik::app
