import QtQuick
import QtQuick.Controls as Controls
import QtQuick.Layouts
import QtQuick.Shapes

Column {
    id: room
    signal library()
    signal playRequested(var magnetId, string path)
    spacing: 22
    readonly property bool wide: width >= 780
    readonly property var host: party.members.find(m => m.host)
    readonly property var me: party.members.find(m => m.self)
    readonly property bool selectionActive: party.pollActive || party.spinActive
    property int heroRevision: 0
    onVisibleChanged: if (!visible) { picker.close(); details.close() }

    function duration(ms) {
        const minutes = Math.floor(ms / 60000)
        return minutes ? (minutes >= 60 ? Math.floor(minutes / 60) + " " + Ui.tx("party.room_hours") + " " : "")
                          + minutes % 60 + " " + Ui.tx("party.room_minutes") : ""
    }
    function fullTime(ms) {
        const seconds = Math.floor(ms / 1000)
        return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
                .map(n => String(n).padStart(2, "0")).join(":")
    }
    function metadata(key) {
        lib.version
        heroRevision
        return visible && key ? lib.roomFilm(key) : ({})
    }
    Connections {
        target: lib
        function onHeroReady() { room.heroRevision++ }
    }

    component Label: Text {
        color: Theme.text
        font.family: Theme.onest
        font.pixelSize: 15
        textFormat: Text.PlainText
        elide: Text.ElideRight
    }
    component Badge: Rectangle {
        id: badge
        property alias text: caption.text
        property alias ink: caption.color
        property alias size: caption.font.pixelSize
        property int score: 0
        implicitWidth: badgeRow.implicitWidth + 16
        implicitHeight: badgeRow.implicitHeight + 6
        color: "#252633"
        radius: 7
        Row {
            id: badgeRow
            anchors.centerIn: parent; spacing: 4
            Label { id: caption; visible: !!text; font.pixelSize: 12; color: Theme.muted }
            Icon { visible: !!badge.score; name: "star"; size: 13; filled: true; color: caption.color; anchors.verticalCenter: parent.verticalCenter }
            Label { visible: !!badge.score; text: badge.score; color: caption.color; font.pixelSize: caption.font.pixelSize }
        }
    }
    component ActionButton: Btn {
        id: button
        property alias text: title.text
        property string icon: ""
        property color ink: Theme.text
        property color fill: "#232531"
        property color edge: Theme.line2
        property int size: 15
        implicitHeight: 40
        implicitWidth: row.implicitWidth + 24
        Accessible.role: Accessible.Button
        Accessible.name: text
        Accessible.onPressAction: if (enabled) clicked()
        Rectangle {
            anchors.fill: parent; radius: 9
            color: button.hovered ? Qt.lighter(button.fill, 1.3) : button.fill
            border.color: button.hovered ? button.ink : button.edge
        }
        Row {
            id: row
            anchors.centerIn: parent; spacing: 8
            Icon { visible: !!button.icon; name: button.icon; size: 15; color: button.ink; anchors.verticalCenter: parent.verticalCenter }
            Label { id: title; visible: !!text; color: button.ink; font.pixelSize: button.size; font.weight: Font.Medium }
        }
    }
    component PanelHeader: Item {
        property string title
        property int count
        width: parent.width; height: 57
        Label { x: 17; anchors.verticalCenter: parent.verticalCenter; text: parent.title; font.pixelSize: 18; font.weight: Font.DemiBold }
        Label { anchors { right: parent.right; rightMargin: 17; verticalCenter: parent.verticalCenter }
            text: parent.count; color: Theme.muted }
        Rectangle { width: parent.width; height: 1; y: parent.height - 1; color: Theme.line }
    }

    GridLayout {
        width: parent.width
        columns: width >= 610 ? 3 : 2
        columnSpacing: 12
        Column {
            Layout.columnSpan: room.width >= 610 ? 1 : 2
            Layout.fillWidth: true
            spacing: 5
            Label { text: Ui.tx("party.room_title"); font.family: Theme.unbounded; font.weight: Font.Bold; font.pixelSize: 26 }
            Row {
                spacing: 8
                Rectangle { width: 8; height: 8; radius: 4; color: status.color; anchors.verticalCenter: parent.verticalCenter }
                Label { id: status; text: Ui.tx(party.connected ? "party.room_active" : "party.podklyuchaemsya"); color: party.connected ? "#55CFA7" : Theme.lamp; font.pixelSize: 14 }
            }
        }
        Glass {
            Layout.preferredWidth: invite.implicitWidth + 26
            Layout.preferredHeight: 54
            radius: 11; color: Theme.booth
            Row {
                id: invite
                anchors.centerIn: parent; spacing: 12
                Icon { name: "copy"; size: 19; color: Theme.muted; anchors.verticalCenter: parent.verticalCenter }
                Column {
                    Label { text: Ui.tx("party.kod_komnaty") + ":"; color: Theme.muted; font.pixelSize: 11 }
                    Label { text: party.roomId; font.pixelSize: 18; font.weight: Font.DemiBold }
                }
                ActionButton {
                    id: copyCode
                    property string code: party.roomId
                    onCodeChanged: copiedOff.stop()
                    anchors.verticalCenter: parent.verticalCenter
                    height: 34; size: 14
                    text: Ui.tx(copiedOff.running ? "party.skopirovano" : "party.room_copy")
                    icon: copiedOff.running ? "check" : "copy"
                    onClicked: { Ui.copy(code); copiedOff.restart() }
                    Timer { id: copiedOff; interval: 1800 }
                }
            }
        }
        ActionButton {
            text: Ui.tx("party.room_exit"); icon: "logout"
            height: 34; ink: "#F27D7D"; fill: "#2A171F"; edge: "#63313C"
            onClicked: party.leave()
        }
    }

    GridLayout {
        width: parent.width
        columns: room.wide ? 2 : 1
        columnSpacing: 16; rowSpacing: 16

        Column {
            Layout.fillWidth: true
            Layout.alignment: Qt.AlignTop
            Layout.minimumWidth: 0
            Layout.preferredWidth: 700
            spacing: 16

            Glass {
                id: film
                width: parent.width
                height: Math.max(room.wide ? Math.max(382, Math.min(490, width * 0.578)) : 330, filmInfo.height + 96)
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
                readonly property var info: room.metadata(key)
                readonly property string artwork: info.backdrop || ""
                readonly property real lengthMs: (room.host && room.host.duration) || info.duration || (info.runtime || 0) * 60000
                property int pollCount: 0

                function refreshFilm() {
                    pollCount = 0
                    lib.refresh()
                }
                onKeyChanged: {
                    pollCount = 0
                    if (hasFilm && !known) lib.refresh()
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
                            horizontalAlignment: Image.AlignHCenter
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

                Badge {
                    visible: film.hasFilm
                    x: 24; y: 24
                    text: Ui.tx("party.room_now").toUpperCase()
                    size: 14; ink: "white"; color: "#2BFFFFFF"; border.color: "#45FFFFFF"
                }
                Column {
                    id: filmInfo
                    anchors { left: parent.left; right: parent.right; bottom: parent.bottom; margins: 24 }
                    spacing: 6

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
                    Label {
                        width: parent.width
                        text: [film.info.year, (film.info.genres || []).slice(0, 2).join(", "), room.duration(film.lengthMs),
                               film.info.rating ? "TMDB  " + film.info.rating.toFixed(1) : ""].filter(Boolean).join(" · ")
                        visible: !!text
                        color: "#C2C1CE"; font.pixelSize: 14
                        bottomPadding: 10
                    }
                    Flow {
                        visible: film.hasFilm
                        width: parent.width; spacing: 9
                        Rectangle {
                            width: Math.min(statusLabel.implicitWidth + 38, parent.width)
                            height: 28; radius: 6; color: "#32FFFFFF"; border.color: "#45FFFFFF"
                            Icon { x: 9; anchors.verticalCenter: parent.verticalCenter; name: party.playing && !party.waiting ? "play" : "pause"; size: 13 }
                            Label {
                                id: statusLabel
                                x: 29; width: parent.width - 37; anchors.verticalCenter: parent.verticalCenter
                                text: !party.playing && party.guest ? Ui.tx("party.room_host_pause") : party.playbackStatus
                                font.pixelSize: 14
                                color: party.playing && party.waiting ? Theme.lamp : Theme.text
                            }
                        }
                        Label {
                            id: clock
                            height: 28; verticalAlignment: Text.AlignVCenter
                            property int tick: 0
                            readonly property real position: { tick; return party.roomMs() }
                            Timer {
                                interval: 1000; repeat: true
                                running: film.visible && film.hasFilm && party.playing && !party.waiting
                                onTriggered: clock.tick++
                            }
                            Connections { target: party; function onChanged() { clock.tick++ } }
                            text: { tick; return party.playbackTime() + (film.lengthMs ? " / " + room.fullTime(film.lengthMs) : "") }
                            color: "#C2C1CE"; font.pixelSize: 14
                        }
                    }
                    Item {
                        width: parent.width; height: 10
                        visible: film.hasFilm && film.lengthMs > 0
                        readonly property real progress: Math.max(0, Math.min(1, clock.position / Math.max(1, film.lengthMs)))
                        Rectangle { y: 3; width: parent.width; height: 4; radius: 2; color: "#42FFFFFF" }
                        Rectangle { y: 3; width: parent.width * parent.progress; height: 4; radius: 2; color: Theme.text }
                        Rectangle { x: (parent.width - width) * parent.progress; width: 10; height: 10; radius: 5; color: Theme.text }
                    }
                    Label {
                        visible: film.hasFilm
                        width: parent.width
                        text: [!party.playing && clock.position === 0 && party.guest ? Ui.tx("party.room_waiting") : "",
                               party.hostName ? Ui.tx("party.room_controls") + " " + party.hostName : Ui.tx("party.room_host_only")].filter(Boolean).join(" · ")
                        color: "#C2C1CE"; font.pixelSize: 13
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
                    Badge {
                        visible: film.hasFilm && (!!text || score > 0)
                        score: room.me ? room.me.score : 0
                        text: room.me && room.me.watched ? Ui.tx("party.room_watched") + (score ? " ·" : "") : ""
                        color: "#663F2A08"; ink: Theme.lamp; size: 14
                    }
                    Flow {
                        visible: film.hasFilm || party.isHost
                        width: parent.width
                        topPadding: 4
                        spacing: 9
                        ActionButton {
                            height: 43; size: 16; fill: "#5B5097"; edge: "#7467B3"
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
                        ActionButton {
                            visible: film.hasFilm && film.known
                            height: 43; size: 16; fill: "#440D0E14"; edge: "transparent"
                            text: Ui.tx("party.room_card")
                            onClicked: details.open()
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
                visible: film.hasFilm
                width: parent.width; height: about.height + 40
                color: "#16161F"; border.color: "#333341"; radius: 16
                Column {
                    id: about
                    x: 20; y: 20; width: parent.width - 40; spacing: 13
                    Label { text: Ui.tx("party.room_about"); font.weight: Font.DemiBold; font.pixelSize: 18 }
                    Label {
                        visible: !!text; width: parent.width
                        text: film.info.overview || ""; wrapMode: Text.Wrap
                        lineHeight: 1.18
                    }
                    GridLayout {
                        width: parent.width
                        columns: width >= 580 ? 2 : 1
                        columnSpacing: 20; rowSpacing: 9
                        Repeater {
                            model: [
                                ["genre", (film.info.genres || []).join(", ")], ["cast", film.info.cast],
                                ["country", film.info.country],
                                film.info.creators ? ["creators", film.info.creators] : ["directors", film.info.directors]
                            ]
                            RowLayout {
                                required property var modelData
                                Layout.fillWidth: true; Layout.preferredWidth: 1
                                Layout.alignment: Qt.AlignTop
                                spacing: 9
                                Label {
                                    Layout.preferredWidth: 86; Layout.alignment: Qt.AlignTop
                                    text: Ui.tx("party.room_" + modelData[0]); color: Theme.muted
                                    font.pixelSize: 14; wrapMode: Text.WordWrap
                                }
                                Label { Layout.fillWidth: true; text: modelData[1] || "—"; wrapMode: Text.Wrap }
                            }
                        }
                    }
                }
            }
        }

        Column {
            Layout.alignment: Qt.AlignTop
            Layout.fillWidth: !room.wide
            Layout.preferredWidth: room.wide ? Math.max(278, Math.min(350, room.width * 0.255)) : room.width
            Layout.minimumWidth: room.wide ? Layout.preferredWidth : 0
            spacing: 16
            Glass {
                width: parent.width; height: people.height + 17
                color: "#16161F"; border.color: "#333341"; radius: 16
                Column {
                    id: people
                    width: parent.width; spacing: 10
                    PanelHeader { title: Ui.tx("party.room_members"); count: party.memberCount }
                    Repeater {
                        model: party.members
                        RowLayout {
                            id: member
                            required property var modelData
                            x: 17; width: people.width - 34; height: 43; spacing: 8
                            Avatar {
                                url: member.modelData.avatar; name: member.modelData.name; size: 37
                                Layout.rightMargin: 3
                                Shape {
                                    visible: member.modelData.host
                                    x: 24; y: 27; width: 15; height: 12
                                    ShapePath {
                                        fillColor: Theme.lamp; strokeColor: Theme.booth
                                        PathSvg { path: "M1 2 L5 5 L7.5 1 L10 5 L14 2 L12 11 H3 Z" }
                                    }
                                }
                            }
                            Column {
                                Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 1
                                Label { width: parent.width; text: member.modelData.displayName; font.weight: Font.DemiBold; horizontalAlignment: Text.AlignLeft }
                                Label {
                                    width: parent.width; visible: member.modelData.self || member.modelData.buffering
                                    text: member.modelData.role; color: Theme.muted; font.pixelSize: 12
                                }
                            }
                            Badge {
                                visible: !member.modelData.self && !member.modelData.buffering
                                text: member.modelData.role
                                ink: member.modelData.host ? "#B8AFEB" : Theme.muted
                                color: member.modelData.host ? "#29263F" : "#252633"
                            }
                            Badge {
                                visible: !!member.modelData.score
                                ink: Theme.lamp; color: "#362A20"; score: member.modelData.score
                            }
                        }
                    }
                    ActionButton {
                        x: 17; width: parent.width - 34
                        fill: "transparent"; edge: "transparent"
                        text: copiedOff.running ? Ui.tx("party.skopirovano") : "+  " + Ui.tx("party.room_invite")
                        onClicked: copyCode.clicked()
                        Shape {
                            id: dash
                            anchors.fill: parent
                            ShapePath {
                                fillColor: "transparent"; strokeColor: Theme.line2; strokeWidth: 1
                                strokeStyle: ShapePath.DashLine; dashPattern: [6, 4]
                                PathSvg {
                                    path: "M9 1 H" + (dash.width - 9) + " q8 0 8 8 v22 q0 8 -8 8 H9 q-8 0 -8 -8 V9 q0 -8 8 -8 Z"
                                }
                            }
                        }
                    }
                }
            }
            Glass {
                width: parent.width; height: queue.height + 17
                color: "#16161F"; border.color: "#333341"; radius: 16
                Column {
                    id: queue
                    width: parent.width; spacing: 16
                    PanelHeader { title: Ui.tx("party.room_queue"); count: party.queueEntries.length }
                    Label {
                        visible: room.selectionActive
                        x: 17; width: parent.width - 34; wrapMode: Text.Wrap
                        text: party.pollActive ? Ui.tx("party.room_poll_active") : Ui.tx("party.room_spin_active")
                        color: Theme.muted
                    }
                    Label {
                        visible: !party.queueEntries.length
                        x: 17; text: Ui.tx("party.room_empty_queue"); color: Theme.muted
                    }
                    Repeater {
                        model: party.queueEntries
                        RowLayout {
                            id: entry
                            required property var modelData
                            readonly property var info: room.metadata(modelData.key)
                            readonly property int separator: modelData.key.indexOf("|")
                            readonly property real magnetId: Number(modelData.key.substring(0, separator))
                            readonly property string path: modelData.key.substring(separator + 1)
                            readonly property bool canOpen: {
                                lib.version
                                return party.isHost && separator > 0 && lib.hasFile(magnetId, path)
                            }
                            x: 17; width: queue.width - 34; height: Math.max(60, summary.implicitHeight); spacing: 10
                            Rectangle {
                                Layout.preferredWidth: 40; Layout.preferredHeight: 60
                                radius: 5; color: Theme.glassFill
                                Icon { anchors.centerIn: parent; name: "film"; visible: poster.status !== Image.Ready }
                                Rounded {
                                    anchors.fill: parent; radius: 5; clip: true
                                    Image {
                                        id: poster
                                        anchors.fill: parent; fillMode: Image.PreserveAspectCrop
                                        asynchronous: true; sourceSize.width: 120
                                        source: entry.info.poster ? "image://suslik" + entry.info.poster : ""
                                    }
                                }
                            }
                            Column {
                                id: summary
                                Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 3
                                RowLayout {
                                    width: parent.width
                                    Label {
                                        Layout.fillWidth: true; Layout.minimumWidth: 0
                                        text: entry.modelData.name; maximumLineCount: 2; wrapMode: Text.Wrap
                                        color: titleHover.hovered ? Theme.accentHover : Theme.text
                                        HoverHandler { id: titleHover; enabled: entry.canOpen; cursorShape: Qt.PointingHandCursor }
                                        TapHandler { enabled: entry.canOpen; onTapped: room.playRequested(entry.magnetId, entry.path) }
                                        font.weight: Font.DemiBold
                                    }
                                    Badge { visible: !entry.modelData.canRemove; text: Ui.tx("party.room_queued"); Layout.alignment: Qt.AlignTop }
                                    ActionButton {
                                        visible: entry.canOpen
                                        icon: "play"; implicitWidth: 25; implicitHeight: 25
                                        Accessible.name: Ui.tx("party.room_play_queue")
                                        Controls.ToolTip.visible: hovered
                                        Controls.ToolTip.text: Accessible.name
                                        onClicked: room.playRequested(entry.magnetId, entry.path)
                                    }
                                    ActionButton {
                                        visible: entry.modelData.canRemove
                                        enabled: !room.selectionActive; opacity: enabled ? 1 : 0.5
                                        text: "×"; implicitWidth: 25; implicitHeight: 25
                                        Accessible.name: Ui.tx("party.room_remove")
                                        Controls.ToolTip.visible: hovered
                                        Controls.ToolTip.text: Accessible.name
                                        onClicked: party.removeSuggestion(entry.modelData.key)
                                    }
                                }
                                Label {
                                    width: parent.width; color: Theme.muted; font.pixelSize: 13
                                    visible: !!text
                                    wrapMode: Text.Wrap; maximumLineCount: 2
                                    text: entry.modelData.addedBy ? Ui.tx("party.room_added", { name: entry.modelData.addedBy }) : ""
                                }
                            }
                        }
                    }
                    ActionButton {
                        x: 17; width: parent.width - 34
                        enabled: !room.selectionActive; opacity: enabled ? 1 : 0.5
                        text: "+  " + Ui.tx("party.room_suggest")
                        onClicked: picker.open()
                    }
                }
            }
        }
    }

    component RoomPopup: Controls.Popup {
        parent: Controls.Overlay.overlay
        anchors.centerIn: parent
        readonly property real maxPopupHeight: Math.max(0, (parent ? parent.height : 594) - 44)
        width: Math.max(0, Math.min(540, (parent ? parent.width : 580) - 40))
        modal: true; focus: true; padding: 22
        background: Glass { color: Theme.sheet; border.color: Theme.line2 }
    }
    RoomPopup {
        id: picker
        height: Math.min(550, maxPopupHeight)
        property var choices: []
        readonly property string query: search.text.trim().toLowerCase()
        onOpened: { choices = lib.roomChoices(); search.clear(); search.forceActiveFocus() }
        onClosed: choices = []
        contentItem: ColumnLayout {
            spacing: 12
            Label { text: Ui.tx("party.room_suggest"); font.pixelSize: 20; font.weight: Font.DemiBold }
            Controls.TextField {
                id: search
                Layout.fillWidth: true
                placeholderText: Ui.tx("party.room_search")
                color: Theme.text; placeholderTextColor: Theme.muted
                font.family: Theme.onest; font.pixelSize: 15; padding: 10
                background: Rectangle { radius: 8; color: Theme.night; border.color: Theme.line2 }
            }
            ListView {
                id: results
                Layout.fillWidth: true; Layout.fillHeight: true; clip: true; spacing: 4
                model: picker.choices.filter(c => c.key !== party.fileKey && !party.queueEntries.some(e => e.key === c.key)
                                             && (c.name.toLowerCase().includes(picker.query)
                                                 || c.file.toLowerCase().includes(picker.query)))
                Label { visible: !results.count; text: Ui.tx("party.room_no_results"); color: Theme.muted }
                delegate: Btn {
                    required property var modelData
                    enabled: !room.selectionActive; opacity: enabled ? 1 : 0.5
                    width: results.width; height: 57; hoverUp: 1
                    Rectangle { anchors.fill: parent; radius: 8; color: parent.hovered ? Theme.glassFillHover : Theme.glassFill }
                    Column {
                        x: 10; width: parent.width - 20; anchors.verticalCenter: parent.verticalCenter
                        Label { width: parent.width; text: modelData.name }
                        Label { width: parent.width; text: modelData.file; color: Theme.muted; font.pixelSize: 12 }
                    }
                    onClicked: {
                        party.suggest(modelData.key, modelData.name, modelData.canonical_id || "",
                                      modelData.poster || "", modelData.year || 0)
                        picker.close()
                    }
                }
            }
            ActionButton { text: Ui.tx("party.room_close"); onClicked: picker.close() }
        }
    }
    RoomPopup {
        id: details
        height: Math.min(maxPopupHeight, card.height + padding * 2)
        contentItem: Flickable {
            contentHeight: card.height; clip: true
            Column {
                id: card
                width: parent.width; spacing: 14
                Image {
                    visible: !!film.info.poster; anchors.horizontalCenter: parent.horizontalCenter
                    width: 130; height: 195; fillMode: Image.PreserveAspectFit
                    source: details.visible && film.info.poster ? "image://suslik" + film.info.poster : ""
                }
                Label { width: parent.width; text: film.fileTitle; font.pixelSize: 21; font.weight: Font.DemiBold; wrapMode: Text.Wrap }
                Label { width: parent.width; visible: !!text; text: film.info.overview || ""; wrapMode: Text.Wrap }
                Label {
                    width: parent.width; visible: !!text; color: Theme.muted; wrapMode: Text.Wrap
                    text: ["quality", "audio", "subs"].filter(k => !!film.info[k])
                          .map(k => Ui.tx("party.room_" + k) + " — " + film.info[k]).join(" · ")
                }
                Label { width: parent.width; text: film.info.filename || film.path; color: Theme.muted; wrapMode: Text.Wrap }
                Label { width: parent.width; visible: !!text; text: party.currentWatchNotes; color: Theme.lamp; wrapMode: Text.Wrap }
                ActionButton { text: Ui.tx("party.room_close"); onClicked: details.close() }
            }
        }
    }
}
