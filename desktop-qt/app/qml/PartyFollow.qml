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
        if (k === party.followed) return
        // ведущий перешёл к серии этой же очереди: плеер идёт за ним сам (PartySync)
        if (player.followsRoomFile()) { toastOpen = false; return }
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
        toastTitle = party.fileTitle || path.split(/[\\/]/).pop()
        toastOpen = true
    }
    Connections { target: party; function onChanged() { root.check() } }
    Connections { target: lib; function onVersionChanged() { root.check() } }
    Connections {
        target: player
        function onOpenChanged() { root.check() }
        function onQueueStateChanged() { root.check() }
    }

    Rectangle {
        id: toast
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: 24
        z: 85
        width: Math.min(390, parent.width - 48)
        height: toastInner.implicitHeight + 32
        radius: 15
        color: Theme.sheet
        border.color: Theme.sheetEdge
        visible: root.toastOpen && !sheet.open && !(player.open && player.hasWatchKey(root.toastKey))

        CloseCircle {
            anchors.right: parent.right
            anchors.top: parent.top
            anchors.margins: 12
            onClicked: root.toastOpen = false
        }
        Column {
            id: toastInner
            anchors { left: parent.left; right: parent.right; top: parent.top; margins: 16 }
            spacing: 10
            Column {
                width: parent.width - 38
                spacing: 4
                Text {
                    width: parent.width
                    text: party.hostName
                          ? Ui.tx("party.vedushchiy_zapustil", { who: party.hostName })
                          : Ui.tx("party.sozdatel_zapustil")
                    textFormat: Text.PlainText
                    color: "#8E96A8"
                    font.family: Theme.onest
                    font.pixelSize: 13
                }
                Text {
                    width: parent.width
                    text: root.toastTitle
                    textFormat: Text.PlainText
                    color: "white"
                    wrapMode: Text.Wrap
                    maximumLineCount: 2
                    elide: Text.ElideRight
                    font.family: Theme.unbounded
                    font.weight: Font.Bold
                    font.pixelSize: 16
                }
            }
            Btn {
                id: joinBtn
                implicitWidth: joinRow.implicitWidth + 24
                implicitHeight: 38
                Accessible.role: Accessible.Button
                Accessible.name: joinLabel.text
                Accessible.onPressAction: clicked()
                onClicked: root.joinCurrent()
                Rectangle {
                    anchors.fill: parent
                    radius: 9
                    color: joinBtn.hovered ? Qt.lighter("#5B5097", 1.3) : "#5B5097"
                    border.color: joinBtn.hovered ? Theme.text : "#7467B3"
                }
                Row {
                    id: joinRow
                    anchors.centerIn: parent
                    spacing: 8
                    Icon { name: "play"; size: 15; color: Theme.text; anchors.verticalCenter: parent.verticalCenter }
                    Text {
                        id: joinLabel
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
