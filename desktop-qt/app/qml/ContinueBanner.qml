import QtQuick

// «Продолжить просмотр» (LibraryView.kt: ContinueRow): широкий кадр фильма, логотип или название, описание, прогресс,
// «Продолжить»; справа — постеры остальных начатых фильмов. Баннеры сменяются сами раз в 9 с (не под курсором).
Item {
    id: b
    property var page
    signal togetherRequested(var magnetId, string path)
    readonly property var entries: page ? page.continueEntries : []
    property var chosen: null
    property var lastShown: null
    readonly property var e: {
        for (const x of entries) if (x.id === chosen) return x
        return entries.length > 0 ? entries[0] : lastShown
    }
    // карточка — место фильма для вылета плеера (ExitFlight.kt: TileBounds.cont)
    property var trackedId: 0
    function retrack() {
        const id = e && e.id ? e.id : 0
        if (id === trackedId) return
        Theme.untrack(Theme.conts, trackedId, frame)
        trackedId = id
        Theme.track(Theme.conts, id, frame)
    }
    onEChanged: { if (e) lastShown = e; retrack() }
    Component.onCompleted: retrack()
    Component.onDestruction: Theme.untrack(Theme.conts, trackedId, frame)

    readonly property bool shown: entries.length > 0
    property bool compact: false
    height: shown ? frame.height + 28 : 0
    opacity: shown ? 1 : 0
    visible: height > 0
    Behavior on height { NumberAnimation { duration: b.shown ? 320 : 260; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
    Behavior on opacity { NumberAnimation { duration: b.shown ? 300 : 200 } }

    HoverHandler { id: bannerHover }
    Timer {
        id: advance
        interval: 9000
        running: b.entries.length > 1 && !bannerHover.hovered && b.visible
        repeat: true
        onTriggered: {
            let cur = 0
            for (let i = 0; i < b.entries.length; ++i) if (b.entries[i].id === b.chosen) cur = i
            b.chosen = b.entries[(cur + 1) % b.entries.length].id
        }
    }

    Item {
        id: frame
        y: 6
        width: parent.width; height: b.compact ? 302 : 360
        readonly property string backdrop: b.e ? b.e.backdrop : ""

        Rounded {
            anchors.fill: parent
            radius: 20
            Rectangle { anchors.fill: parent; color: "#131622" }
            Image {
                id: sharp
                source: frame.backdrop !== "" ? "image://suslik" + frame.backdrop : ""
                sourceSize.width: 1280
                asynchronous: true
                smooth: true
                mipmap: false // mipmap — +33 % памяти к большому кадру
                anchors.right: parent.right
                width: parent.width * 0.8
                height: parent.height
                fillMode: Image.PreserveAspectCrop
                clip: true
                opacity: status === Image.Ready ? 1 : 0
                Behavior on opacity { NumberAnimation { duration: 350 } }
            }
            Rectangle {
                anchors.fill: parent
                gradient: Gradient {
                    orientation: Gradient.Horizontal
                    GradientStop { position: 0; color: "#131622" }
                    GradientStop { position: 0.34; color: "#F2131622" }
                    GradientStop { position: 0.72; color: "#33131622" }
                    GradientStop { position: 1; color: "#00131622" }
                }
            }
            Rectangle {
                anchors.fill: parent
                gradient: Gradient {
                    GradientStop { position: 0.6; color: "transparent" }
                    GradientStop { position: 1; color: "#AA131622" }
                }
            }
        }
        Rectangle { anchors.fill: parent; radius: 20; color: "transparent"; border.color: Theme.glassEdge }

        readonly property real thumbsW: b.entries.length > 1 ? Math.min(420, width * 0.45) : 0
        readonly property real textW: Math.max(260, Math.min(560, width - thumbsW - (b.entries.length > 1 ? 60 : 0)))

        Item {
            x: 28; y: 24
            width: frame.textW - 28
            height: parent.height - 48
            Column {
                width: parent.width
                Text {
                    text: Ui.tx("library.prodolzhit_prosmotr").toUpperCase()
                    color: Theme.accent
                    font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 12; font.letterSpacing: 1.6
                }
                // логотип фильма (прозрачная картинка), как у стриминговых сервисов; без него — название
                Item {
                    width: parent.width
                    height: titleLogo.visible ? 76 : titleText.height + 8
                    Image {
                        id: titleLogo
                        visible: status === Image.Ready
                        y: 8; height: 68
                        width: Math.min(360, parent.width)
                        source: b.e && b.e.logo ? "image://suslik" + b.e.logo : ""
                        sourceSize.height: 136
                        fillMode: Image.PreserveAspectFit
                        horizontalAlignment: Image.AlignLeft
                        asynchronous: true
                        smooth: true; mipmap: true
                    }
                    Text {
                        id: titleText
                        visible: !titleLogo.visible
                        y: 8
                        width: parent.width
                        text: b.e ? b.e.title : ""
                        color: "white"
                        font.family: Theme.unbounded; font.weight: Font.Bold; font.pixelSize: frame.width > 860 ? 36 : 28
                        lineHeight: font.pixelSize + 6; lineHeightMode: Text.FixedHeight
                        maximumLineCount: 2; wrapMode: Text.Wrap; elide: Text.ElideRight
                    }
                }
                Row {
                    clip: true
                    height: 37
                    topPadding: 10
                    width: parent.width
                    spacing: 8
                    Repeater {
                        model: b.e ? b.e.chips : []
                        Rectangle {
                            required property string modelData
                            width: ct.implicitWidth + 20; height: ct.implicitHeight + 8
                            radius: 8; color: "#1AFFFFFF"; border.color: "#26FFFFFF"
                            Text { id: ct; anchors.centerIn: parent; text: modelData; color: "#D6DBE4"; font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 13 }
                        }
                    }
                    Text {
                        visible: !!(b.e && b.e.rating)
                        height: 26; verticalAlignment: Text.AlignVCenter
                        text: "★ " + (b.e ? b.e.rating : "")
                        color: "#FACC15"
                        font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 13
                    }
                }
                Text {
                    visible: !!(b.e && b.e.overview) && (!b.compact || (!titleLogo.visible && titleText.lineCount === 1))
                    topPadding: 12
                    width: parent.width
                    text: b.e ? b.e.overview : ""
                    color: "#C3C9D6"
                    font.family: Theme.onest; font.pixelSize: 15
                    lineHeight: 21; lineHeightMode: Text.FixedHeight
                    maximumLineCount: b.compact ? 1 : 2; wrapMode: Text.Wrap; elide: Text.ElideRight
                }
            }
            Column {
                anchors.bottom: parent.bottom
                width: parent.width
                Item {
                    width: parent.width; height: sub.implicitHeight + 6
                    Text {
                        id: sub
                        width: parent.width - (left.visible ? left.implicitWidth + 12 : 0)
                        text: b.e ? (b.e.sub || b.e.label) : ""
                        color: "#C3C9D6"; font.family: Theme.onest; font.pixelSize: 13
                        elide: Text.ElideRight
                    }
                    Text {
                        id: left
                        visible: !!(b.e && b.e.left)
                        anchors.right: parent.right
                        text: b.e && b.e.left ? b.e.left : ""
                        color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13
                    }
                }
                Rectangle {
                    width: parent.width; height: 4; radius: 2
                    color: "#33FFFFFF"
                    Rectangle {
                        width: parent.width * Math.max(0, Math.min(1, b.e ? b.e.fraction : 0)); height: 4; radius: 2
                        color: Theme.accent
                    }
                }
                Item { width: 1; height: 16 }
                Row {
                    spacing: 10
                    LampButton {
                        height: 46
                        text: "▶   " + Ui.tx("library.prodolzhit")
                        onClicked: if (b.e) {
                            Theme.fromContinue = true
                            b.page.openContinue(b.e.id, b.e.path)
                        }
                    }
                    OutlineButton {
                        height: 46
                        text: Ui.tx("party.smotret_vmeste")
                        visible: frame.textW >= 394
                        enabled_: b.shown && !!b.e && !party.busy
                        onClicked: b.togetherRequested(b.e.id, b.e.path)
                    }
                }
            }
        }

        // остальные начатые фильмы: щелчок выбирает; показанного в баннере здесь нет
        Item {
            visible: b.entries.length > 1
            anchors { right: parent.right; rightMargin: 14; bottom: parent.bottom; bottomMargin: 18 }
            width: Math.min(frame.thumbsW, thumbs.implicitWidth); height: 150
            clip: true
            Row {
                id: thumbs
                anchors.right: parent.right
                anchors.bottom: parent.bottom
                spacing: 0 // промежуток — внутри миниатюры: при уходе она сжимается вместе с ним, без рывка в конце
                Repeater {
                    model: b.entries
                    Thumb {
                        id: itemThumb
                        required property var modelData
                        x_: modelData
                        shown: !b.e || modelData.id !== b.e.id
                        onChoose: { b.chosen = modelData.id; advance.restart() }
                        onRemove: {
                            removing = true
                            removeTimer.restart()
                        }
                        Timer {
                            id: removeTimer
                            interval: 340
                            onTriggered: { lib.hideContinue([itemThumb.modelData.id]); restoreTimer.restart() }
                        }
                        // не убралась (ряд не обновился) — вернуть на место
                        Timer { id: restoreTimer; interval: 2000; onTriggered: itemThumb.removing = false }
                    }
                }
            }
        }
    }

    component Thumb: Item {
        id: th
        property var x_
        property bool shown: true
        property bool removing: false
        property bool ready: false
        Component.onCompleted: ready = true
        signal choose()
        signal remove()
        readonly property bool active: shown && !removing

        width: active ? 106 : 0
        height: 147
        opacity: active ? 1 : 0
        visible: width > 0
        clip: true
        Behavior on width { enabled: th.ready && !Theme.simple; NumberAnimation { duration: 320; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
        Behavior on opacity { enabled: th.ready && !Theme.simple; NumberAnimation { duration: 260 } }

        HoverHandler { id: th_hover }
        Item {
            x: 10
            width: 96; height: 144
            y: th_hover.hovered ? 0 : 3
            Behavior on y { NumberAnimation { duration: 220; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
            Rounded {
                anchors.fill: parent
                radius: 10
                Rectangle { anchors.fill: parent; color: "#222736" }
                Image {
                    anchors.fill: parent
                    source: th.x_ && th.x_.poster ? "image://suslik" + th.x_.poster : ""
                    sourceSize: Qt.size(192, 288)
                    fillMode: Image.PreserveAspectCrop
                    asynchronous: true
                }
                Rectangle { anchors.bottom: parent.bottom; height: 3; width: parent.width * Math.max(0, Math.min(1, th.x_ ? th.x_.fraction : 0)); color: Theme.accent }
            }
            Rectangle { anchors.fill: parent; radius: 10; color: "transparent"; border.color: th_hover.hovered ? "#66FFFFFF" : "#26FFFFFF" }
            MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: th.choose() }
            Btn {
                visible: th_hover.hovered
                anchors { right: parent.right; top: parent.top; margins: 3 }
                width: 20; height: 20; hoverUp: 1
                Rectangle { anchors.fill: parent; radius: 10; color: "#B3000000" }
                Icon { anchors.centerIn: parent; name: "close"; size: 8; color: "white" }
                onClicked: th.remove()
            }
        }
    }
}
