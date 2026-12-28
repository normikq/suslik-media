import QtQuick
import Suslik.Native

// Гость комнаты: когда ведущий запускает фильм (включает плеер или открывает из Discord Activity),
// плеер больше не запускается автоматически — один раз на файл показывается уведомление с кнопкой «Смотреть вместе».
// По нажатию (здесь или на странице комнаты) открывается файл ведущего на месте комнаты. Прогресс гостя сохраняется как обычно.
Item {
    id: root
    property string lastTriedKey: ""
    property bool toastOpen: false
    property string toastKey: ""
    property string toastTitle: ""
    property string key: ""
    property double settleUntil: 0

    PlayModel {
        id: m
        library: lib
        onPlayRequested: { sheet.open = false; player.start(m) }
    }

    // Ведущий только что включил фильм: место комнаты ещё 0 (он сообщит своё через пару секунд). Открыть сейчас значило бы
    // грузить начало файла и тут же перематывать — ждём место не дольше 2,5 с от начала загрузки
    function go() {
        if (sheet.open && m.canWatch && party.guest && party.fileKey === root.key)
            m.playAt(party.roomMs())
    }
    function tryGo() {
        if (!sheet.open || !m.canWatch || !party.guest || party.fileKey !== root.key) return
        const remaining = settleUntil - Date.now()
        if (remaining > 0 && party.roomMs() < 2000) {
            if (!settle.running) {
                settle.interval = remaining
                settle.start()
            }
        } else {
            settle.stop()
            go()
        }
    }
    Timer { id: settle; onTriggered: root.go() }
    Connections {
        target: m
        function onChanged() { root.tryGo() }
    }
    Connections {
        target: party
        function onChanged() { if (settle.running) root.tryGo() }
    }

    function joinCurrent() {
        const k = party.fileKey
        if (!party.guest || k === "") return
        const bar = k.indexOf("|")
        const id = Number(k.substring(0, bar)), path = k.substring(bar + 1)
        if (!lib.hasFile(id, path)) {
            if (k !== lastTriedKey) {
                lastTriedKey = k
                lib.refresh()
            }
            return
        }
        party.followed = k
        lastTriedKey = ""
        toastOpen = false
        root.key = k
        settleUntil = Date.now() + 2500
        settle.stop()
        m.load(id, path)
        sheet.open = true
        tryGo()
    }

    function check() {
        const k = party.fileKey
        if (sheet.open && k !== root.key) {
            settle.stop()
            sheet.open = false
        }
        if (toastOpen && k !== toastKey) {
            toastOpen = false
        }
        if (!party.guest || k === "") {
            settle.stop()
            sheet.open = false
            toastOpen = false
            if (k === "") { party.followed = ""; lastTriedKey = ""; toastKey = ""; toastTitle = "" }
            return
        }
        // ведущий перешёл к серии этой же очереди: плеер идёт за ним сам (PartySync)
        if (player.followsRoomFile()) { toastOpen = false; return }
        if (k === party.followed || player.open) return
        // Не уведомляем при простом выборе/добавлении фильма: ждём, пока ведущий запустит воспроизведение
        if (!party.playing) return
        const bar = k.indexOf("|")
        const id = Number(k.substring(0, bar)), path = k.substring(bar + 1)
        if (!lib.hasFile(id, path)) {
            if (k !== lastTriedKey) {
                lastTriedKey = k
                lib.refresh()
            }
            return
        }
        party.followed = k
        lastTriedKey = ""
        toastKey = k
        toastTitle = party.fileTitle.trim() || path.split(/[\\/]/).pop()
        toastTitle = toastTitle.replace(/(\s+[·•]\s+Сезон\s+\d+),\s*серия\s+\d+.*$/i, "$1")
        toastOpen = true
    }
    Connections { target: party; function onChanged() { root.check() } }
    Connections { target: lib; function onVersionChanged() { root.check() } }
    Connections {
        target: player
        function onOpenChanged() {
            if (player.open) root.toastOpen = false
            root.check()
        }
        function onQueueStateChanged() { root.check() }
    }

    Rectangle {
        id: toast
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 24
        z: 85
        width: Math.max(0, Math.min(535, parent.width - 48))
        height: Math.max(poster.height, toastContent.implicitHeight) + 2 * inset
        radius: 13
        color: "#161822"
        border.color: "#282A3C"
        visible: root.toastOpen && !sheet.open && !player.open
        onVisibleChanged: Ui.setPartyNotificationSound(visible)

        readonly property int inset: 13
        readonly property var host: visible ? party.members.find(member => member.host) : null
        readonly property string hostName: (host?.name || party.hostName)
            .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
            .replace(/\s+/g, " ").trim()
        property int heroRevision: 0
        readonly property var info: {
            lib.version
            heroRevision
            return visible ? lib.roomFilm(root.toastKey) : ({})
        }
        readonly property string metadata: {
            const genres = (info.genres || []).slice(0, 3).join(", ")
            return [info.year, genres.charAt(0).toUpperCase() + genres.slice(1)]
                .filter(Boolean).join(" · ")
        }

        Connections {
            target: lib
            function onHeroReady() { if (toast.visible) toast.heroRevision++ }
        }

        Rectangle {
            id: poster
            anchors { left: parent.left; top: parent.top; margins: toast.inset }
            width: 73
            height: 110
            radius: 7
            color: "#222535"

            Icon {
                anchors.centerIn: parent
                name: "film"
                size: 20
                color: Theme.muted
                visible: posterImage.status !== Image.Ready
            }
            RoundedImage {
                id: posterImage
                anchors.fill: parent
                radius: poster.radius
                source: toast.info.poster ? "image://suslik" + toast.info.poster : ""
                sourceSize: Qt.size(146, 220)
            }
        }
        Btn {
            id: closeBtn
            anchors { right: parent.right; top: parent.top; margins: toast.inset }
            width: 28
            height: width
            Accessible.role: Accessible.Button
            Accessible.name: Ui.tx("app.okno_zakryt")
            Accessible.onPressAction: clicked()
            onClicked: root.toastOpen = false
            Rectangle {
                anchors.fill: parent
                radius: width / 2
                color: closeBtn.hovered ? "#33364B" : "#232637"
            }
            Icon {
                anchors.centerIn: parent
                name: "close"
                size: 13
                color: closeBtn.hovered ? Theme.text : "#A7AABD"
            }
        }
        Column {
            id: toastContent
            anchors {
                left: poster.right; leftMargin: 16
                right: parent.right; rightMargin: toast.inset
                top: parent.top; topMargin: toast.inset
            }
            spacing: 6
            Item {
                width: Math.max(0, parent.width - closeBtn.width - 10)
                height: 28
                Avatar {
                    id: hostAvatar
                    anchors { left: parent.left; verticalCenter: parent.verticalCenter }
                    size: 25
                    url: toast.host ? toast.host.avatar : ""
                    name: toast.hostName
                    fallbackStart: "#353052"
                    fallbackEnd: "#544A80"

                    Rectangle {
                        anchors { right: parent.right; bottom: parent.bottom; rightMargin: -2; bottomMargin: -1 }
                        width: 12
                        height: width
                        radius: width / 2
                        color: toast.color
                        Icon { anchors.centerIn: parent; name: "bell"; size: 9; color: "#A7AABD" }
                    }
                }
                Text {
                    anchors {
                        left: hostAvatar.right; leftMargin: 9
                        right: parent.right; verticalCenter: parent.verticalCenter
                    }
                    text: toast.hostName
                          ? "\u200e" + Ui.tx("party.vedushchiy_zapustil", { who: "\u2068" + toast.hostName + "\u2069" })
                          : Ui.tx("party.sozdatel_zapustil")
                    textFormat: Text.PlainText
                    horizontalAlignment: Text.AlignLeft
                    elide: Text.ElideMiddle
                    color: "#D1D1DF"
                    font.family: Theme.onest
                    font.pixelSize: 16
                }
            }
            Text {
                width: parent.width
                text: root.toastTitle
                textFormat: Text.PlainText
                horizontalAlignment: Text.AlignLeft
                wrapMode: Text.Wrap
                maximumLineCount: 2
                elide: Text.ElideRight
                color: Theme.text
                font.family: Theme.onest
                font.weight: Font.Bold
                font.pixelSize: 19
            }
            Text {
                visible: !!text
                width: parent.width
                text: toast.metadata
                textFormat: Text.PlainText
                elide: Text.ElideRight
                color: "#A1A2B6"
                font.family: Theme.onest
                font.pixelSize: 14
            }
            Btn {
                id: joinBtn
                width: joinContent.implicitWidth + 32
                height: 36
                Accessible.role: Accessible.Button
                Accessible.name: joinLabel.text
                Accessible.onPressAction: clicked()
                onClicked: root.joinCurrent()
                Rectangle {
                    anchors.fill: parent
                    radius: 8
                    color: joinBtn.hovered ? "#6A5BA6" : "#594E91"
                }
                Row {
                    id: joinContent
                    anchors.centerIn: parent
                    spacing: 8
                    Icon { anchors.verticalCenter: parent.verticalCenter; name: "play"; size: 14; color: Theme.text }
                    Text {
                        id: joinLabel
                        anchors.verticalCenter: parent.verticalCenter
                        text: Ui.tx("party.smotret_vmeste")
                        color: Theme.text
                        font.family: Theme.onest
                        font.pixelSize: 14
                        font.weight: Font.Medium
                    }
                }
            }
        }
    }

    Sheet {
        id: sheet
        anchors.fill: parent
        maxWidth: 460
        onDismissed: open = false

        Item {
            width: parent.width
            height: Math.max(head.implicitHeight, 32)
            Column {
                id: head
                width: parent.width - 44
                Text { text: Ui.tx("party.otkryvaem_film_vedushchego"); color: "#8E96A8"; font.family: Theme.onest; font.pixelSize: 13 }
                Text {
                    width: parent.width
                    topPadding: 4
                    text: m.currentTitle
                    color: "white"
                    wrapMode: Text.Wrap; maximumLineCount: 2; elide: Text.ElideRight
                    font.family: Theme.unbounded; font.weight: Font.Bold; font.pixelSize: 18
                }
            }
            CloseCircle { anchors.right: parent.right; onClicked: sheet.open = false }
        }
        Text {
            topPadding: 14
            width: parent.width
            text: m.loading || m.canWatch ? Ui.tx("library.gotovim") : m.status
            color: Theme.muted; wrapMode: Text.Wrap
            font.family: Theme.onest; font.pixelSize: 13
        }
    }
}
