import QtQuick
import QtQuick.Controls.Basic

// Выпадающее меню в цветах приложения (как DropdownMenu прежней версии).
// Ширина и высота раскладываются до показа (fit), чтобы меню появлялось плавно без скачков,
// а короткая мёртвая зона после открытия не даёт случайному повторному срабатыванию ПКМ сразу его закрыть.
Menu {
    id: m
    padding: 4
    margins: 8
    implicitWidth: 220
    transformOrigin: Item.TopLeft
    property bool fitted: false   // fit() уже позвали перед popup() — второй раз не нужен
    property int deadZoneMs: 300  // мёртвая зона после открытия/закрытия от дребезга клика и повторного ПКМ
    property double closedAt: 0

    Timer {
        id: deadZone
        interval: m.deadZoneMs
        repeat: false
        onTriggered: if (m.visible) m.closePolicy = Popup.CloseOnEscape | Popup.CloseOnPressOutside
    }

    function fit() {
        let w = 220
        let h = 0
        for (let i = 0; i < count; ++i) {
            const it = itemAt(i)    // скрытые (shown: false) не в счёт; visible до показа меню всегда false
            if (!it || it.shown === false) continue
            w = Math.max(w, Math.ceil(it.implicitWidth))
            h += Math.ceil(it.implicitHeight)
        }
        implicitWidth = w + leftPadding + rightPadding
        if (h > 0) implicitHeight = h + topPadding + bottomPadding
        if (contentItem && contentItem.forceLayout) contentItem.forceLayout()
        fitted = true
    }

    function openAt(item, px, py) {
        if (visible && deadZone.running) return
        fit()
        popup(item, Math.round(px), Math.round(py))
    }

    function toggleFrom(btn, alignRight, gap) {
        if (visible && deadZone.running) return
        if (Date.now() - closedAt < deadZoneMs) return
        fit()
        const px = alignRight ? (btn.width - implicitWidth) : 0
        const dy = btn.height + (gap === undefined ? 4 : gap)
        // привязываемся к родителю кнопки: сама Btn в момент клика меняет scale (0.96 → 1.02), иначе меню прыгает
        if (btn.parent) popup(btn.parent, Math.round(btn.x + px), Math.round(btn.y + dy))
        else popup(btn, Math.round(px), Math.round(dy))
    }

    onAboutToShow: {
        if (!fitted) fit()
        closePolicy = Popup.CloseOnEscape
        deadZone.restart()
    }
    onAboutToHide: {
        closedAt = Date.now()
    }
    onClosed: {
        fitted = false
        deadZone.stop()
        closePolicy = Popup.CloseOnEscape | Popup.CloseOnPressOutside
        closedAt = Date.now()
    }

    background: Rectangle {
        implicitWidth: 220
        implicitHeight: 40
        color: Theme.menu
        border.color: Theme.menuEdge
        radius: 8
    }

    enter: Transition {
        ParallelAnimation {
            NumberAnimation {
                property: "opacity"
                from: 0; to: 1
                duration: Theme.simple ? 0 : 220
                easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease
            }
            NumberAnimation {
                property: "scale"
                from: Theme.simple ? 1 : 0.94; to: 1
                duration: Theme.simple ? 0 : 220
                easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease
            }
        }
    }
    exit: Transition {
        ParallelAnimation {
            NumberAnimation {
                property: "opacity"
                from: 1; to: 0
                duration: Theme.simple ? 0 : 140
                easing.type: Easing.OutCubic
            }
            NumberAnimation {
                property: "scale"
                from: 1; to: Theme.simple ? 1 : 0.96
                duration: Theme.simple ? 0 : 140
                easing.type: Easing.OutCubic
            }
        }
    }
}
