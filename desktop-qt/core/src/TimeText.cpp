#include "suslik/core/TimeText.h"
#include <algorithm>

namespace suslik::core {
static QString clockText(qint64 ms, bool showHours) {
    const qint64 t = (ms < 0 ? 0 : ms) / 1000;
    const qint64 h = t / 3600, m = (t % 3600) / 60, s = t % 60;
    const auto two = [](qint64 n) { return QString::number(n).rightJustified(2, QLatin1Char('0')); };
    return h > 0 || showHours ? QString::number(h) + QLatin1Char(':') + two(m) + QLatin1Char(':') + two(s) : two(m) + QLatin1Char(':') + two(s);
}

QString clockText(qint64 ms) { return clockText(ms, false); }

QString roomTimeText(qint64 positionMs, qint64 lengthMs) {
    if (lengthMs <= 0) return clockText(positionMs);
    const bool showHours = lengthMs >= 3600000;
    return clockText(std::min(positionMs, lengthMs), showHours) + QStringLiteral(" / ") + clockText(lengthMs, showHours);
}
} // namespace suslik::core
