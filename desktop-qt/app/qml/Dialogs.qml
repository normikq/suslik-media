import QtQuick

// Окна поверх медиатеки: «Какую версию включить?», «Смотреть», ответы ИИ.
Item {
    id: d
    property var page   // страница, с которой открыли (выбор версии ведёт обратно в неё)
    property var defaultPage
    readonly property bool modalOpen: versionPicker.open || playDialog.open || aiDialog.open
    signal play(var request)
    signal findRequested(string title)
    signal showRoom()

    function openWatchEntry(entry) {
        if (entry.inLibrary && entry.magnetId) {
            play_(entry.magnetId, entry.targetPath || "")
        } else {
            playDialog.showStandalone(entry)
        }
    }

    function versions(p, title, ids) { const targetPage = p || d.page || d.defaultPage; d.page = targetPage; versionPicker.page = targetPage; versionPicker.title = title; versionPicker.ids = ids; versionPicker.open = true }
    function play_(magnetId, path) {
        playDialog.show(magnetId, path)
    }
    function watchTogether(magnetId, path) {
        if (party.busy) return
        if (party.guest && (party.pollActive || party.spinActive)) {
            d.say(Ui.tx(party.pollActive ? "party.room_poll_active" : "party.room_spin_active"))
            return
        }
        if (playDialog.model.watchTogether(magnetId, path)) d.showRoom()
        else d.say(Ui.tx("party.net_v_mediateke"))
    }

    Connections {
        target: lib
        function onAiPanelRequested(ids, message) { aiDialog.show(ids, message) }
    }

    function say(text) { toast.show(text) }
    Connections { target: historyModel; function onFailed(message) { d.say(message) } }
    Connections { target: ratingsModel; function onFailed(message) { d.say(message) } }
    Connections {
        target: party
        function onQueueActionFailed(message) { d.say(message) }
        function onSuggestionAdded() { d.say(Ui.tx("party.card_added")) }
    }

    PlayDialog {
        id: playDialog
        onPlay: player.start(playDialog.model)
        onRoomFilmSelected: d.showRoom()
        onFindRequested: title => d.findRequested(title)
        onChangeVersion: (title, ids) => d.versions(d.page || d.defaultPage, title, ids)
    }
    VersionPicker {
        id: versionPicker
        seriesModel: playDialog.open && playDialog.model.kind === 1 ? playDialog.model : null
    }
    AiDialog { id: aiDialog }

    // Короткая подсказка снизу.
    Rectangle {
        id: toast
        function show(text) { label.text = text; opacity = 1; hide.restart() }
        anchors.horizontalCenter: parent.horizontalCenter
        anchors.bottom: parent.bottom; anchors.bottomMargin: 28
        // длинный текст (ошибка сети, трекера) переносится, плашка не шире окна
        width: Math.min(label.implicitWidth, Math.min(640, d.width - 48) - 32) + 32; height: label.height + 20
        radius: 12; color: Theme.sheet; border.color: Theme.sheetEdge
        opacity: 0
        visible: opacity > 0
        z: 20
        Behavior on opacity { NumberAnimation { duration: 200 } }
        Text {
            id: label
            anchors.centerIn: parent
            width: toast.width - 32
            wrapMode: Text.Wrap
            horizontalAlignment: Text.AlignHCenter
            maximumLineCount: 6; elide: Text.ElideRight
            color: Theme.text; font.family: Theme.onest; font.pixelSize: 14
        }
        // длинное сообщение висит дольше
        Timer { id: hide; interval: Math.min(8000, 3500 + label.text.length * 25); onTriggered: toast.opacity = 0 }
    }
}
