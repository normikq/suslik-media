import QtQuick

// Значок крутится во время загрузки медиатеки и плавно завершает оборот.
PillButton {
    id: r
    property bool loading: false
    width: height
    icon: "refresh"
    active: loading
    enabled_: !loading
    Accessible.role: Accessible.Button
    Accessible.name: Ui.tx("library.obnovit")
    Accessible.onPressAction: if (enabled_) clicked()

    NumberAnimation on iconRotation {
        running: r.loading
        from: 0; to: 360; duration: 900; loops: Animation.Infinite
    }
    NumberAnimation {
        id: settle
        target: r; property: "iconRotation"
        to: 360; duration: 520
        easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease
        onFinished: r.iconRotation = 0
    }
    onLoadingChanged: {
        if (loading) {
            settle.stop()
        } else if (iconRotation !== 0) {
            settle.start()
        }
    }
}
