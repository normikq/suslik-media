import QtQuick

Column {
    id: signIn
    spacing: 8

    property bool busy: false
    property string error: ""

    Connections {
        target: lib
        function onPairingChanged() {
            signIn.busy = false
            if (lib.pairingCode !== "") signIn.error = ""
        }
        function onLoginFinished(message) {
            if (!signIn.visible) return
            signIn.busy = false
            signIn.error = message
        }
    }

    Text {
        width: parent.width
        text: Ui.tx("mine_tabs.sign_in_hint")
        wrapMode: Text.Wrap
        color: Theme.muted
        font.family: Theme.onest
    }
    PillButton {
        visible: lib.pairingCode === ""
        enabled_: !signIn.busy
        text: Ui.tx("mine_tabs.login")
        onClicked: {
            signIn.busy = true
            signIn.error = ""
            lib.startDeviceAuth()
        }
    }
    Text {
        visible: lib.pairingCode !== ""
        text: lib.pairingCode
        color: Theme.text
        font.family: Theme.unbounded
        font.pixelSize: 24
        textFormat: Text.PlainText
    }
    TextEdit {
        visible: lib.pairingCode !== "" && lib.pairingUrl !== ""
        width: parent.width
        text: lib.pairingUrl
        color: Theme.muted
        font.family: Theme.onest
        readOnly: true
        textFormat: TextEdit.PlainText
        selectByMouse: true
        wrapMode: TextEdit.WrapAnywhere
    }
    Flow {
        width: parent.width
        visible: lib.pairingCode !== ""
        spacing: 8
        PillButton { text: Ui.tx("login.otkryt_v_brauzere"); onClicked: lib.openPairingPage() }
        PillButton {
            text: Ui.tx("login.otmena")
            onClicked: {
                signIn.error = ""
                lib.cancelDeviceAuth()
            }
        }
    }
    Text {
        visible: signIn.error !== ""
        width: parent.width
        text: signIn.error
        textFormat: Text.PlainText
        wrapMode: Text.Wrap
        color: Theme.bad
        font.family: Theme.onest
    }
}
