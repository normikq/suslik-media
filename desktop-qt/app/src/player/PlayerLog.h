#pragma once
#include <QString>

namespace suslik::core { struct ApiResult; }

/// Журнал плеера (PlayerLog.kt): %APPDATA%\SuslikMediaQt\player.log, строка с временем; больше 4 МБ — старый уходит
/// в player.old.log. Пишут любые потоки (запас BurstProxy, mpv, окно).
namespace suslik::app::PlayerLog {

void write(const QString &line);
void apiError(const QString &stage, const core::ApiResult &result, const QString &fallback = {});
QString file();

} // namespace suslik::app::PlayerLog
