#pragma once

#include "Library.h"

#include <QAbstractListModel>
#include <QDeadlineTimer>
#include <QElapsedTimer>
#include <QJsonArray>

namespace suslik::app {

class DownloadsModel : public QAbstractListModel {
    Q_OBJECT
    Q_PROPERTY(Library *library READ library WRITE setLibrary NOTIFY libraryChanged)
    Q_PROPERTY(bool active READ active WRITE setActive NOTIFY activeChanged)
    Q_PROPERTY(int count READ count NOTIFY summaryChanged)
    Q_PROPERTY(QString summary READ summary NOTIFY summaryChanged)
    Q_PROPERTY(bool loaded READ loaded NOTIFY statusChanged)
    Q_PROPERTY(QString error READ error NOTIFY statusChanged)
    Q_PROPERTY(bool legacy READ legacy NOTIFY statusChanged)

public:
    explicit DownloadsModel(QObject *parent = nullptr);
    Library *library() const { return m_library; }
    void setLibrary(Library *library);
    bool active() const { return m_active; }
    void setActive(bool active);
    int count() const { return rowCount(); }
    QString summary() const;
    bool loaded() const { return m_loaded; }
    QString error() const { return m_error; }
    bool legacy() const { return m_legacy; }

    int rowCount(const QModelIndex &parent = {}) const override;
    QVariant data(const QModelIndex &index, int role) const override;
    QHash<int, QByteArray> roleNames() const override;

    Q_INVOKABLE void refresh();
    Q_INVOKABLE void retry(qint64 id);
    Q_INVOKABLE void cancel(qint64 id);
    Q_INVOKABLE void track(qint64 id, const QString &name);
    Q_INVOKABLE void observe(qint64 id, const QVariantMap &status);

signals:
    void libraryChanged();
    void activeChanged();
    void summaryChanged();
    void statusChanged();
    void actionFailed(const QString &error);

private:
    void resetSession();
    void apply(const QJsonArray &downloads);
    void syncLegacy();
    void renderRows();
    void change(qint64 id, bool retrying);
    QVariantMap fields(const QJsonObject &download) const;
    void updateDisplay();

    struct Row {
        qint64 id;
        QJsonObject download;
        QVariantMap fields;
    };
    Library *m_library = nullptr;
    QList<Row> m_rows;
    QJsonArray m_snapshot;
    struct Submission { QJsonObject download; QDeadlineTimer deadline; };
    QHash<qint64, Submission> m_recent;
    QHash<qint64, Submission> m_observed;
    QHash<qint64, QString> m_titleHints;
    QElapsedTimer m_legacyPoll;
    QHash<qint64, bool> m_actions;
    QTimer m_timer;
    quint64 m_session = 0;
    bool m_active = false;
    bool m_pending = false;
    bool m_refreshAfterRequest = false;
    bool m_loaded = false;
    bool m_legacy = false;
    QString m_error;
};

} // namespace suslik::app
