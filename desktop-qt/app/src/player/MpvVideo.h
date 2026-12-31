#pragma once
#include "MpvEngine.h"

#include <QPointer>
#include <QQuickFramebufferObject>
#include <atomic>

namespace suslik::app {

/// Видео в сцене QML: нативный рендеринг mpv в OpenGL Framebuffer Object Qt Quick.
/// Единый OpenGL контекст исключает междрайверные накладные расходы и гарантирует минимальное потребление ОЗУ.
class MpvVideo : public QQuickFramebufferObject {
    Q_OBJECT
    Q_PROPERTY(suslik::app::MpvEngine *engine READ engine WRITE setEngine NOTIFY engineChanged)

public:
    explicit MpvVideo(QQuickItem *parent = nullptr);

    MpvEngine *engine() const { return m_engine; }
    void setEngine(MpvEngine *e);
    Q_INVOKABLE void requestFrame();
    bool takeForceUpdate() { return m_forceUpdate.exchange(false, std::memory_order_acq_rel); }

    Renderer *createRenderer() const override;

protected:
    void itemChange(ItemChange change, const ItemChangeData &value) override;

signals:
    void engineChanged();

private:
    QPointer<MpvEngine> m_engine;
    std::atomic<bool> m_forceUpdate{false};
    QMetaObject::Connection m_screenConn;
};

} // namespace suslik::app
