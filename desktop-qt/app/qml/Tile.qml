import QtQuick

// Плитка-постер (LibraryView.kt: Tile): наведение поднимает и чуть увеличивает, детали появляются снизу,
// в углах — «Мои фильмы» и избранное, справа сверху — версии и отметки (Dolby Vision, HDR, DTS); правая кнопка — меню.
Item {
    id: tile
    property var t: ({})
    property var page
    property bool libraryStyle: false
    property var menu: null       // общее TileMenu страницы (одно на все плитки)
    signal flyTo(int tab, var rect, string poster)   // постер летит в раздел боковой панели

    // место постера для вылета плеера (ExitFlight.kt: trackBounds); сменился фильм — старая запись уходит
    property var trackedId: 0
    function retrack() {
        const id = tile.t && tile.t.id ? tile.t.id : 0
        if (id === trackedId) return
        Theme.untrack(Theme.posters, trackedId, tile)
        trackedId = id
        Theme.track(Theme.posters, id, tile)
    }
    Component.onCompleted: retrack()
    Component.onDestruction: Theme.untrack(Theme.posters, trackedId, tile)
    onTChanged: retrack()

    readonly property bool hovered: hover.hovered
    readonly property int captionSpace: libraryStyle ? 57 : 48
    height: Math.round(width * (libraryStyle ? 1.28 : 1.32)) + captionSpace

    HoverHandler { id: hover }
    Column {
        y: card.height + 7
        width: parent.width; spacing: 2
        Text {
            width: parent.width; text: tile.t.title || ""
            color: Theme.text; font.family: Theme.onest; font.weight: tile.libraryStyle ? Font.Medium : Font.DemiBold
            font.pixelSize: tile.libraryStyle ? 16 : 15
            maximumLineCount: tile.libraryStyle ? 2 : 1
            wrapMode: tile.libraryStyle ? Text.Wrap : Text.NoWrap
            elide: Text.ElideRight
        }
        Text {
            width: parent.width; text: tile.t.subtitle || tile.t.specs1 || ""
            color: Theme.muted; font.family: Theme.onest; font.pixelSize: 13
            elide: Text.ElideRight
        }
    }

    Item {
        id: card
        anchors.fill: parent
        anchors.bottomMargin: tile.captionSpace
        transform: Translate { y: tile.hovered && !Theme.simple ? -4 : 0; Behavior on y { NumberAnimation { duration: Theme.simple ? 0 : 250; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } } }

        // Без слоя: фон и затемнения — Rectangle со скруглением, постер — RoundedImage (шейдер по текстуре)
        Rectangle { anchors.fill: parent; radius: 14; color: "#13161F" }
        Item {
            id: posterFrame
            anchors.fill: parent
            property var ownerId: tile.t && tile.t.id ? tile.t.id : 0
            property string shownSource: ""
            readonly property string desiredSource: tile.t && tile.t.poster ? "image://suslik" + tile.t.poster : ""
            function commitIfReady() {
                if (desiredSource !== "" && posterLoader.status === Image.Ready && posterLoader.source.toString() === desiredSource)
                    shownSource = desiredSource
            }
            onOwnerIdChanged: {
                shownSource = ""
                commitIfReady()
            }
            onDesiredSourceChanged: commitIfReady()
            Image {
                id: posterLoader
                anchors.fill: parent
                visible: false
                source: posterFrame.desiredSource
                sourceSize: Qt.size(240, 360)
                fillMode: Image.PreserveAspectCrop
                asynchronous: true; smooth: true; mipmap: false; cache: true
                onStatusChanged: if (status === Image.Ready) posterFrame.commitIfReady()
            }
        }
        Rectangle {
            anchors.fill: parent
            radius: 14
            visible: poster.status !== Image.Ready
            gradient: Gradient { GradientStop { position: 0; color: "#222838" } GradientStop { position: 1; color: "#10131B" } }
        }
        RoundedImage {
            id: poster
            anchors.fill: parent
            radius: 14
            source: posterFrame.shownSource
            sourceSize: Qt.size(240, 360)
            zoom: tile.hovered && !Theme.simple ? 1.06 : 1
            Behavior on zoom { NumberAnimation { duration: Theme.simple ? 0 : 320; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
        }
        // тень сверху под кнопками в углу
        Rectangle {
            width: parent.width; height: 60
            radius: 14
            gradient: Gradient { GradientStop { position: 0; color: "#99000000" } GradientStop { position: 1; color: "transparent" } }
        }
        // низ: тёмный переход под названием и деталями
        Rectangle {
            id: bottom
            anchors.bottom: parent.bottom
            width: parent.width
            height: info.height + 22
            opacity: details.opacity
            visible: opacity > 0
            radius: 14
            gradient: Gradient {
                GradientStop { position: 0; color: "transparent" }
                GradientStop { position: 0.5; color: "#CC0B0E14" }
                GradientStop { position: 1; color: "#FD0B0E14" }
            }
        }
        // полоска внизу: прогресс просмотра или загрузки
        Rectangle {
            visible: (tile.t.bar || 0) > 0
            // внутри скруглённых углов: отступ по краям
            anchors.bottom: parent.bottom; anchors.bottomMargin: 3
            x: 10; width: parent.width - 20; height: 3
            radius: 1.5
            color: "#55000000"
            Rectangle {
                width: parent.width * Math.min(1, tile.t.bar || 0); height: parent.height
                radius: 1.5
                gradient: Gradient {
                    orientation: Gradient.Horizontal
                    GradientStop { position: 0; color: Theme.accent }
                    GradientStop { position: 0.5; color: Theme.accent }
                    GradientStop { position: 1; color: Theme.accentHover }
                }
            }
        }
        Column {
            id: info
            x: 12
            anchors.bottom: parent.bottom; anchors.bottomMargin: 11
            width: parent.width - 24
            Item {
                id: details
                readonly property bool shown: tile.hovered || !tile.t.ready
                width: parent.width
                height: shown ? detailsCol.implicitHeight : 0
                opacity: shown ? 1 : 0
                clip: true
                Behavior on height { NumberAnimation { duration: Theme.simple ? 0 : (details.shown ? 240 : 200); easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
                Behavior on opacity { NumberAnimation { duration: Theme.simple ? 0 : (details.shown ? 200 : 140) } }
                Column {
                    id: detailsCol
                    width: parent.width
                    Text { topPadding: 2; bottomPadding: 5; text: tile.t.subtitle || ""; color: "#9BA4B5"; font.family: Theme.onest; font.pixelSize: 12; renderType: Text.NativeRendering }
                    Rectangle {
                        visible: !tile.t.ready && st.text.length > 0
                        width: st.implicitWidth + 14; height: st.implicitHeight + 4
                        radius: 6; color: "#181B24"; border.color: "#2A3040"
                        Text { id: st; anchors.centerIn: parent; text: tile.t.status || ""; color: "white"; font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 11; renderType: Text.NativeRendering }
                    }
                    Text { topPadding: 5; width: parent.width; elide: Text.ElideRight; text: tile.t.specs1 || ""; color: "#C0C7D5"; font.family: Theme.onest; font.pixelSize: 11; renderType: Text.NativeRendering }
                    Text { topPadding: 1; width: parent.width; elide: Text.ElideRight; text: tile.t.specs2 || ""; color: "#7A8294"; font.family: Theme.onest; font.pixelSize: 11; renderType: Text.NativeRendering }
                }
            }
        }
        Rectangle {
            anchors.fill: parent
            radius: 14
            color: "transparent"
            border.color: tile.hovered ? Theme.accent : Theme.line
            Behavior on border.color { ColorAnimation { duration: Theme.simple ? 0 : 240 } }
        }

        // большой треугольник с белым свечением по центру при наведении
        Item {
            visible: tile.t.canPlay && opacity > 0.005
            anchors.centerIn: parent
            width: 56; height: 56
            opacity: tile.hovered ? 1 : 0
            scale: Theme.simple ? 1 : (tile.hovered ? 1.05 : 0.72)
            Behavior on opacity { NumberAnimation { duration: Theme.simple ? 0 : 240; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
            Behavior on scale { NumberAnimation { duration: Theme.simple ? 0 : 260; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
            Repeater {
                model: 5
                Rectangle {
                    required property int index
                    anchors.centerIn: parent
                    width: 76 * (1 - index / 5); height: width; radius: width / 2
                    color: "white"
                    opacity: [0.02, 0.04, 0.06, 0.08, 0.1][index]
                }
            }
            Icon { anchors.centerIn: parent; name: "play"; size: 32; color: "white" }
        }

        MouseArea {
            id: tileMouse
            anchors.fill: parent
            anchors.bottomMargin: -tile.captionSpace
            acceptedButtons: Qt.LeftButton | Qt.RightButton
            cursorShape: tile.t.canPlay ? Qt.PointingHandCursor : Qt.ArrowCursor
            onClicked: (m) => {
                // меню — там, где щёлкнули (без координат Menu открывалось в углу плитки)
                if (m.button === Qt.RightButton) {
                    if (tile.menu) { tile.menu.t = tile.t; tile.menu.page = tile.page; tile.menu.openAt(tileMouse, m.x + 2, m.y + 2) }
                }
                else if (tile.t.canPlay) {
                    Theme.fromContinue = false
                    tile.page.open(tile.t.id)
                }
            }
        }

        // «Мои фильмы» и избранное: видны всегда, если включены, иначе — при наведении
        Row {
            x: 8; y: 8
            spacing: 6
            CornerButton {
                on: !!tile.t.mine; tileHovered: tile.hovered
                Icon { anchors.centerIn: parent; name: "bookmark"; filled: !!tile.t.mine; size: 15; color: tile.t.mine ? Theme.accent : "white" }
                onClicked: tile.toggleMine()
            }
            CornerButton {
                on: !!tile.t.favorite; tileHovered: tile.hovered
                Icon { anchors.centerIn: parent; name: "heart"; filled: !!tile.t.favorite; size: 16; color: tile.t.favorite ? "#FF6B8A" : "white" }
                onClicked: tile.page.setFavoriteGroup(tile.t.id, !tile.t.favorite)
            }
        }
        Column {
            anchors { right: parent.right; top: parent.top; margins: 8 }
            spacing: 4
            Rectangle {
                visible: !!tile.t.releaseBadge
                anchors.right: parent.right
                width: vt.implicitWidth + 16; height: vt.implicitHeight + 8
                radius: 10; color: "#99000000"; border.color: "#33FFFFFF"
                Text { id: vt; anchors.centerIn: parent; text: tile.t.releaseBadge || ""; color: "white"; font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 11 }
            }
            Repeater {
                model: tile.t.tags || []
                Rectangle {
                    required property string modelData
                    readonly property color c: modelData.startsWith("Dolby") ? "#B794F6" : modelData === "HDR" ? "#FFC857" : "#7DD3FC"
                    anchors.right: parent.right
                    width: tg.implicitWidth + 18; height: 22
                    radius: 8; color: "#CC0E0B1A"
                    border.color: Qt.rgba(c.r, c.g, c.b, 0.7)
                    Text { id: tg; anchors.centerIn: parent; text: modelData; color: parent.c; font.family: Theme.onest; font.weight: Font.Bold; font.pixelSize: 12 }
                }
            }
        }
    }

    function toggleMine() {
        // добавили — постер летит в «Мои фильмы»; убрали там — обратно в «Библиотеку»
        const to = !t.mine ? 1 : (page.mine ? 0 : -1)
        if (to >= 0) tile.flyTo(to, tile.mapToItem(null, 0, 0, tile.width, tile.height), t.poster || "")
        page.setMineGroup(t.id, !t.mine)
    }

}
