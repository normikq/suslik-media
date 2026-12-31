#include "MpvVideo.h"

#include <QCoreApplication>
#include <QOpenGLContext>
#include <QPointer>
#include <QOpenGLFramebufferObject>
#include <QOpenGLFunctions>
#include <QQuickOpenGLUtils>
#include <QQuickWindow>
#include <atomic>
#include <memory>

namespace suslik::app {

namespace {

void *procAddress(void *, const char *name) {
    QOpenGLContext *ctx = QOpenGLContext::currentContext();
    return ctx ? reinterpret_cast<void *>(ctx->getProcAddress(QByteArray(name))) : nullptr;
}

/// Живёт в потоке отрисовки Qt Quick. Render context создаётся и освобождается здесь же (в его GL-контексте);
/// ядро держится ссылкой, пока render context не освобождён.
class MpvRenderer : public QQuickFramebufferObject::Renderer {
public:
    MpvRenderer(mpv::Handle h, MpvVideo *item) : m_item(item) { start(std::move(h)); }

    void start(mpv::Handle h) {
        m_h = std::move(h);
        if (!m_h) return;
        const mpv::Api *a = mpv::api();
        mpv_opengl_init_params gl{procAddress, nullptr};
        // Без ADVANCED_CONTROL: вывод mpv не блокирует поток отрисовки Qt.
        mpv_render_param params[] = {
            {MPV_RENDER_PARAM_API_TYPE, const_cast<char *>(MPV_RENDER_API_TYPE_OPENGL)},
            {MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &gl},
            {MPV_RENDER_PARAM_INVALID, nullptr}
        };
        if (a->render_context_create(&m_ctx, m_h.get(), params) < 0) {
            m_ctx = nullptr;
            return;
        }
        // Уведомление о готовности кадра из потока mpv — запрашиваем перерисовку в GUI-потоке с коалесингом.
        m_updatePending->store(false, std::memory_order_release);
        a->render_context_set_update_callback(m_ctx, [](void *p) {
            auto *self = static_cast<MpvRenderer *>(p);
            // Сам элемент из потока mpv не трогаем (GUI-поток может удалять его прямо сейчас): событие — приложению,
            // жив ли элемент, проверяется уже в GUI-потоке.
            if (!self || !qApp) return;
            if (self->m_updatePending->exchange(true, std::memory_order_acq_rel)) return;
            QPointer<MpvVideo> item = self->m_item;
            std::shared_ptr<std::atomic<bool>> pending = self->m_updatePending;
            QMetaObject::invokeMethod(qApp, [item, pending] {
                if (item) item->update();
                else pending->store(false, std::memory_order_release);
            }, Qt::QueuedConnection);
        }, this);
    }

    ~MpvRenderer() override {
        QObject::disconnect(m_swapConn);
        if (m_ctx) {
            const mpv::Api *a = mpv::api();
            a->render_context_set_update_callback(m_ctx, nullptr, nullptr);
            a->render_context_free(m_ctx);
            m_ctx = nullptr;
        }
    }

    // GUI-поток стоит: ядро можно взять у движка (libmpv могли докачать после открытия экрана, ядро — пересоздать).
    // Только готовое ядро: отпущенное после закрытия здесь не создаётся заново.
    void synchronize(QQuickFramebufferObject *item) override {
        auto *v = static_cast<MpvVideo *>(item);
        // Кадр показан (swap окна) — сообщить mpv: точнее расчёт времени кадров и пропусков.
        // frameSwapped — в потоке отрисовки, как и этот объект; связь прямая, рвётся в деструкторе.
        QQuickWindow *win = item ? item->window() : nullptr;
        if (win != m_boundWindow) {
            QObject::disconnect(m_swapConn);
            m_boundWindow = win;
            if (win) {
                m_swapConn = QObject::connect(win, &QQuickWindow::frameSwapped, [this] {
                    if (m_ctx && m_rendered) { m_rendered = false; mpv::api()->render_context_report_swap(m_ctx); }
                });
            }
        }
        if (v && v->takeForceUpdate()) {
            m_updatePending->store(false, std::memory_order_release);
        }
        if (!v || !v->engine()) return;
        mpv::Handle h = v->engine()->current();
        if (!h || (m_ctx && m_h.get() == h.get())) return;
        if (m_ctx) {
            const mpv::Api *a = mpv::api();
            a->render_context_set_update_callback(m_ctx, nullptr, nullptr);
            a->render_context_free(m_ctx);
            m_ctx = nullptr;
        }
        start(std::move(h));
    }

    QOpenGLFramebufferObject *createFramebufferObject(const QSize &size) override {
        QOpenGLFramebufferObjectFormat f;
        f.setAttachment(QOpenGLFramebufferObject::NoAttachment);
        return new QOpenGLFramebufferObject(size, f);
    }

    void render() override {
        if (!m_ctx) {
            auto *funcs = QOpenGLContext::currentContext() ? QOpenGLContext::currentContext()->functions() : nullptr;
            if (funcs) {
                funcs->glClearColor(0, 0, 0, 1);
                funcs->glClear(GL_COLOR_BUFFER_BIT);
            }
            return;
        }
        m_updatePending->store(false, std::memory_order_release);
        const mpv::Api *a = mpv::api();
        a->render_context_update(m_ctx);
        QOpenGLFramebufferObject *fbo = framebufferObject();
        if (!fbo) return;

        mpv_opengl_fbo target{static_cast<int>(fbo->handle()), fbo->width(), fbo->height(), 0};
        int flip = 0; // В OpenGL FBO координата Y естественная для Qt Quick
        int block = 0; // Кадр по готовности, без блокировки потока сцены
        mpv_render_param params[] = {
            {MPV_RENDER_PARAM_OPENGL_FBO, &target},
            {MPV_RENDER_PARAM_FLIP_Y, &flip},
            {MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, &block},
            {MPV_RENDER_PARAM_INVALID, nullptr}
        };
        // Состояние GL от сцены Qt Quick (scissor от clip, смешивание, привязанные текстуры) — сбросить до mpv:
        // FBO mpv привяжет сам (target выше)
        QQuickOpenGLUtils::resetOpenGLState();
        a->render_context_render(m_ctx, params);
        m_rendered = true;
        // mpv меняет состояние GL — восстанавливаем состояние для сцены Qt Quick
        QQuickOpenGLUtils::resetOpenGLState();
    }

private:
    mpv::Handle m_h;
    QPointer<MpvVideo> m_item;
    QPointer<QQuickWindow> m_boundWindow;
    mpv_render_context *m_ctx = nullptr;
    QMetaObject::Connection m_swapConn;
    std::shared_ptr<std::atomic<bool>> m_updatePending = std::make_shared<std::atomic<bool>>(false);
    bool m_rendered = false; // кадр mpv нарисован в этом проходе — после swap сообщить report_swap
};

} // namespace

MpvVideo::MpvVideo(QQuickItem *parent) : QQuickFramebufferObject(parent) {
    setMirrorVertically(false);
}

void MpvVideo::setEngine(MpvEngine *e) {
    if (m_engine == e) return;
    m_engine = e;
    emit engineChanged();
    update();
}

void MpvVideo::requestFrame() {
    m_forceUpdate.store(true, std::memory_order_release);
    update();
}

void MpvVideo::itemChange(ItemChange change, const ItemChangeData &value) {
    QQuickFramebufferObject::itemChange(change, value);
    if (change != ItemSceneChange) return;
    QObject::disconnect(m_screenConn);
    if (value.window) {
        m_screenConn = connect(value.window, &QQuickWindow::screenChanged, this, [this] {
            requestFrame();
        });
    }
}

QQuickFramebufferObject::Renderer *MpvVideo::createRenderer() const {
    return new MpvRenderer(m_engine ? m_engine->current() : mpv::Handle{}, const_cast<MpvVideo *>(this));
}

} // namespace suslik::app
