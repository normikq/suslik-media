import QtQuick
import QtQuick.Controls as Controls
import QtQuick.Layouts
import QtQuick.Shapes

Column {
    id: room
    signal library()
    signal playRequested(var magnetId, string path)
    spacing: 18

    RowLayout {
        width: room.width
        spacing: 10

        Column {
            Layout.fillWidth: true
            spacing: 6
            Text {
                text: Ui.tx("party.room_title")
                color: Theme.text
                font.family: Theme.unbounded; font.weight: Font.Bold; font.pixelSize: 24
            }
            Row {
                spacing: 7
                Rectangle {
                    anchors.verticalCenter: parent.verticalCenter
                    width: 7; height: width; radius: width / 2
                    color: party.connected ? Theme.ok : Theme.lamp
                }
                Text {
                    text: party.connected ? Ui.tx("party.room_active") : Ui.tx("party.podklyuchaemsya")
                    color: party.connected ? Theme.ok : Theme.lamp
                    font.family: Theme.onest; font.pixelSize: 13
                }
            }
        }

        Glass {
            Layout.preferredWidth: invite.implicitWidth + 18
            Layout.preferredHeight: 47
            radius: 10
            Row {
                id: invite
                anchors.centerIn: parent
                spacing: 12

                Column {
                    anchors.verticalCenter: parent.verticalCenter
                    Text {
                        text: copyCode.copied ? Ui.tx("party.skopirovano") : Ui.tx("party.kod_komnaty")
                        color: copyCode.copied ? Theme.accentHover : Theme.muted
                        font.family: Theme.onest; font.pixelSize: 11
                    }
                    Text {
                        text: party.roomId
                        color: Theme.text
                        font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 16; font.letterSpacing: 1.8
                    }
                }
                Btn {
                    id: copyCode
                    property bool copied: false
                    readonly property string roomId: party.roomId
                    onRoomIdChanged: copied = false
                    function copy() {
                        Ui.copy(roomId)
                        copied = true
                        copiedOff.restart()
                    }
                    width: 32; height: 32
                    anchors.verticalCenter: parent.verticalCenter
                    Accessible.role: Accessible.Button
                    Accessible.name: Ui.tx("party.skopirovat")
                    Accessible.onPressAction: copy()
                    Controls.ToolTip.visible: hovered && !copied
                    Controls.ToolTip.delay: 450
                    Controls.ToolTip.text: Accessible.name
                    Rectangle {
                        anchors.fill: parent
                        radius: 8
                        color: copyCode.hovered ? Theme.glassFillHover : Theme.booth
                        border.color: Theme.line2
                    }
                    Icon { anchors.centerIn: parent; name: copyCode.copied ? "check" : "copy"; size: 15; color: Theme.text }
                    onClicked: copy()
                    Timer { id: copiedOff; interval: 1500; onTriggered: copyCode.copied = false }
                }
            }
        }

        Btn {
            id: exit
            Layout.preferredWidth: exitLabel.implicitWidth + 20
            Layout.preferredHeight: 38
            Accessible.role: Accessible.Button
            Accessible.name: Ui.tx("party.vyyti_iz_komnaty")
            Accessible.onPressAction: party.leave()
            onClicked: party.leave()
            Rectangle { anchors.fill: parent; radius: 8; color: exit.hovered ? Theme.glassFill : "transparent" }
            Text {
                id: exitLabel
                anchors.centerIn: parent
                text: Ui.tx("party.room_exit")
                color: exit.hovered ? Theme.text : Theme.muted
                font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 13
            }
        }
    }

    GridLayout {
        id: roomLayout
        readonly property bool wide: width >= 760
        width: room.width
        columns: wide ? 2 : 1
        columnSpacing: 16
        rowSpacing: 14

        Glass {
            id: film
            Layout.fillWidth: true
            Layout.alignment: Qt.AlignTop
            implicitHeight: Math.max(roomLayout.wide ? 382 : 320, filmInfo.implicitHeight + 52)
            radius: 15
            color: "#171923"

            readonly property string key: party.fileKey
            readonly property bool hasFilm: key !== ""
            readonly property int separator: key.indexOf("|")
            readonly property var magnetId: separator > 0 ? Number(key.substring(0, separator)) : 0
            readonly property string path: separator > 0 ? key.substring(separator + 1) : ""
            readonly property bool known: { lib.version; return hasFilm && lib.hasFile(magnetId, path) }
            readonly property int magnetCode: { lib.version; return hasFilm ? lib.magnetStatusCode(magnetId) : -1 }
            readonly property bool failed: magnetCode >= 5
            readonly property string fileTitle: party.fileTitle.trim() || path.split("/").pop() || Ui.tx("party.film")
            readonly property var episodeParts: /^(.*?)\s+[·•]\s+((?:Сезон \d+,\s*серия \d+|Спецвыпуск \d+|S\d+E\d+)(?:\s.*)?)$/i.exec(fileTitle)
            property string artwork: ""
            property int pollCount: 0

            function updateArtwork() {
                artwork = visible && magnetId ? lib.backdropFor(magnetId) : ""
            }
            function refreshFilm() {
                pollCount = 0
                lib.refresh()
            }
            onKeyChanged: {
                pollCount = 0
                if (hasFilm && !known) lib.refresh()
            }
            onMagnetIdChanged: updateArtwork()
            onVisibleChanged: updateArtwork()
            Connections {
                target: lib
                function onHeroReady() { film.updateArtwork() }
                function onVersionChanged() { film.updateArtwork() }
            }
            Timer {
                interval: 4000
                repeat: true
                running: party.inRoom && film.hasFilm && !film.known && !film.failed && film.pollCount < 15
                onTriggered: {
                    film.pollCount++
                    lib.refresh()
                }
            }

            Rounded {
                anchors.fill: parent
                anchors.margins: 1
                radius: film.radius - 1
                clip: true
                Rectangle {
                    anchors.fill: parent
                    gradient: Gradient {
                        orientation: Gradient.Horizontal
                        GradientStop { position: 0; color: "#161822" }
                        GradientStop { position: 1; color: "#2A273D" }
                    }
                }
                Item {
                    anchors.fill: parent
                    opacity: backdrop.status === Image.Ready ? 1 : 0
                    visible: opacity > 0
                    Behavior on opacity { enabled: !Theme.simple; NumberAnimation { duration: 200 } }
                    Image {
                        id: backdrop
                        anchors.fill: parent
                        source: film.artwork ? "image://suslik" + film.artwork : ""
                        sourceSize.width: 1024
                        fillMode: Image.PreserveAspectCrop
                        horizontalAlignment: Image.AlignRight
                        asynchronous: true
                    }
                    Rectangle {
                        anchors.fill: parent
                        gradient: Gradient {
                            orientation: Gradient.Horizontal
                            GradientStop { position: 0; color: "#F311141E" }
                            GradientStop { position: 0.39; color: "#A611141E" }
                            GradientStop { position: 0.78; color: "#2411141E" }
                            GradientStop { position: 1; color: "#1111141E" }
                        }
                    }
                    Rectangle {
                        anchors.fill: parent
                        gradient: Gradient {
                            GradientStop { position: 0.3; color: "#0011141E" }
                            GradientStop { position: 0.78; color: "#8311141E" }
                            GradientStop { position: 1; color: "#11141E" }
                        }
                    }
                }
            }

            // Программный рендерер рисует Rounded без шейдера, поэтому закрываем углы фоном страницы.
            Shape {
                id: corners
                anchors.fill: parent
                visible: film.GraphicsInfo.api === GraphicsInfo.Software
                ShapePath {
                    fillColor: Theme.backdrop
                    fillRule: ShapePath.OddEvenFill
                    strokeWidth: -1
                    startX: 0; startY: 0
                    PathLine { x: corners.width; y: 0 }
                    PathLine { x: corners.width; y: corners.height }
                    PathLine { x: 0; y: corners.height }
                    PathLine { x: 0; y: 0 }
                    PathMove { x: film.radius; y: 0 }
                    PathLine { x: corners.width - film.radius; y: 0 }
                    PathArc { x: corners.width; y: film.radius; radiusX: film.radius; radiusY: film.radius }
                    PathLine { x: corners.width; y: corners.height - film.radius }
                    PathArc { x: corners.width - film.radius; y: corners.height; radiusX: film.radius; radiusY: film.radius }
                    PathLine { x: film.radius; y: corners.height }
                    PathArc { x: 0; y: corners.height - film.radius; radiusX: film.radius; radiusY: film.radius }
                    PathLine { x: 0; y: film.radius }
                    PathArc { x: film.radius; y: 0; radiusX: film.radius; radiusY: film.radius }
                }
            }
            Rectangle {
                anchors.fill: parent
                radius: film.radius
                color: "transparent"
                border.color: Theme.line
            }

            Column {
                id: filmInfo
                anchors { left: parent.left; right: parent.right; bottom: parent.bottom; margins: 24 }
                spacing: 8

                Text {
                    visible: film.hasFilm
                    text: Ui.tx("party.room_now")
                    color: Theme.accentHover
                    font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 12
                }
                Text {
                    width: parent.width
                    text: !film.hasFilm ? Ui.tx("party.room_empty") : film.episodeParts ? film.episodeParts[1] : film.fileTitle
                    color: Theme.text
                    textFormat: Text.PlainText
                    wrapMode: Text.Wrap
                    maximumLineCount: 2
                    elide: Text.ElideRight
                    font.family: Theme.unbounded; font.weight: Font.Bold; font.pixelSize: film.width >= 490 ? 34 : 24
                }
                Text {
                    visible: !film.hasFilm || film.episodeParts !== null
                    width: parent.width
                    text: film.episodeParts ? film.episodeParts[2]
                          : party.isHost ? Ui.tx("party.ne_vybran_host")
                          : Ui.tx("party.ne_vybran_gost", { who: party.hostName.trim() || Ui.tx("party.sozdatel_komnaty_mal") })
                    color: "#D2CFDF"
                    font.family: Theme.onest; font.pixelSize: 14
                    textFormat: Text.PlainText
                    wrapMode: Text.Wrap
                }
                Flow {
                    visible: film.hasFilm
                    width: parent.width
                    spacing: 8
                    Rectangle {
                        width: Math.min(statusLabel.implicitWidth + 16, parent.width)
                        height: statusLabel.implicitHeight + 8
                        radius: 6
                        color: "#1CFFFFFF"
                        border.color: "#24FFFFFF"
                        Text {
                            id: statusLabel
                            anchors { fill: parent; leftMargin: 8; rightMargin: 8 }
                            verticalAlignment: Text.AlignVCenter
                            text: party.playbackStatus
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                            color: party.playing && party.waiting ? Theme.lamp : Theme.text
                            font.family: Theme.onest; font.pixelSize: 13
                        }
                    }
                    Text {
                        id: clock
                        height: 26
                        verticalAlignment: Text.AlignVCenter
                        property int tick: 0
                        Timer {
                            interval: 1000
                            repeat: true
                            running: film.visible && film.hasFilm && party.playing && !party.waiting
                            onTriggered: clock.tick++
                        }
                        Connections {
                            target: party
                            function onChanged() { clock.tick++ }
                        }
                        text: { tick; return party.playbackTime() }
                        color: Theme.text
                        font.family: Theme.onest; font.pixelSize: 13
                    }
                }
                Text {
                    visible: film.hasFilm && !film.known
                    width: parent.width
                    text: film.failed ? (lib.magnetStatus(film.magnetId)
                                         ? Ui.tx("add.oshibka_p", { p: lib.magnetStatus(film.magnetId) })
                                         : Ui.tx("search.oshibka")) : Ui.tx("party.net_v_mediateke")
                    textFormat: Text.PlainText
                    color: film.failed ? Theme.bad : Theme.muted
                    wrapMode: Text.Wrap
                    font.family: Theme.onest; font.pixelSize: 13
                }
                Text {
                    visible: film.hasFilm && !!party.currentWatchNotes
                    width: parent.width
                    text: party.currentWatchNotes
                    textFormat: Text.PlainText
                    color: Theme.muted
                    wrapMode: Text.Wrap
                    font.family: Theme.onest; font.pixelSize: 13
                }
                Flow {
                    visible: film.hasFilm || party.isHost
                    width: parent.width
                    topPadding: 4
                    spacing: 9
                    LampButton {
                        visible: film.known || (!film.hasFilm && party.isHost)
                        icon: film.hasFilm ? "play" : "film"
                        text: Ui.tx(film.hasFilm ? "party.smotret_vmeste" : "party.room_choose")
                        onClicked: {
                            if (!film.hasFilm) room.library()
                            else if (party.isHost) room.playRequested(film.magnetId, film.path)
                            else party.followed = ""
                        }
                    }
                    OutlineButton {
                        visible: film.hasFilm && !film.known
                        text: Ui.tx("library.obnovit")
                        onClicked: film.refreshFilm()
                    }
                    OutlineButton {
                        visible: film.hasFilm && party.isHost
                        text: Ui.tx("party.drugoy_film")
                        onClicked: room.library()
                    }
                }
            }
        }

        Glass {
            Layout.fillWidth: !roomLayout.wide
            Layout.preferredWidth: roomLayout.wide ? Math.round(roomLayout.width * 0.27) : roomLayout.width
            Layout.alignment: Qt.AlignTop
            implicitHeight: people.implicitHeight + 32
            color: "#191A24"
            border.color: Theme.line

            Column {
                id: people
                x: 16; y: 16
                width: parent.width - 32
                spacing: 7

                Column {
                    width: parent.width
                    visible: party.candidateWatchNotes.length > 0
                    spacing: 5
                    Text { text: Ui.tx("mine_tabs.candidates"); color: Theme.text; font.family: Theme.onest; font.pixelSize: 16 }
                    Repeater {
                        model: party.candidateWatchNotes
                        Text {
                            required property var modelData
                            width: people.width
                            text: modelData.name + (modelData.notes ? " · " + modelData.notes : "")
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                            color: Theme.muted
                            font.family: Theme.onest
                        }
                    }
                }
                RowLayout {
                    width: parent.width
                    Text {
                        Layout.fillWidth: true
                        text: Ui.tx("party.room_members")
                        color: Theme.text
                        font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 16
                    }
                    Text {
                        text: party.memberCount
                        color: Theme.muted
                        font.family: Theme.onest; font.pixelSize: 13
                    }
                }
                Repeater {
                    model: party.members
                    delegate: Item {
                        required property var modelData
                        required property int index
                        width: people.width; height: 43
                        Rectangle { visible: index > 0; width: parent.width; height: 1; color: Theme.line }
                        Avatar {
                            id: avatar
                            anchors.verticalCenter: parent.verticalCenter
                            url: modelData.avatar
                            name: modelData.name
                            size: 32
                            fallbackStart: "#30254A"
                            fallbackEnd: "#514487"
                        }
                        Column {
                            anchors { left: avatar.right; leftMargin: 10; right: parent.right; verticalCenter: parent.verticalCenter }
                            Text {
                                width: parent.width
                                text: modelData.displayName
                                textFormat: Text.PlainText
                                horizontalAlignment: Text.AlignLeft
                                maximumLineCount: 1; elide: Text.ElideRight
                                color: Theme.text
                                font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 13
                            }
                            Text {
                                width: parent.width
                                text: modelData.role
                                wrapMode: Text.NoWrap; elide: Text.ElideRight
                                color: Theme.muted
                                font.family: Theme.onest; font.pixelSize: 11
                            }
                        }
                    }
                }
                Text {
                    visible: party.hostOnly
                    width: parent.width
                    text: Ui.tx("party.room_host_only")
                    color: Theme.muted
                    wrapMode: Text.WordWrap
                    font.family: Theme.onest; font.pixelSize: 12
                }
            }
        }
    }
}
