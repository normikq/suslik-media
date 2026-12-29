import QtQuick
import QtQuick.Controls.Basic as Controls

Rectangle {
    id: view
    color: Theme.night
    property string pendingAction
    property string error
    readonly property bool busy: pendingAction !== ""
    readonly property bool pairing: lib.pairingCode !== ""

    Connections {
        target: lib
        function onLoginFinished(message) {
            view.pendingAction = ""
            view.error = message
            pass.revealed = false
        }
        function onPairingChanged() { view.pendingAction = "" }
        function onAuthenticatedChanged() {
            if (lib.authenticated === 1) {
                pass.revealed = false
                pass.text = ""
            }
        }
    }

    Rectangle {
        id: header
        width: parent.width
        height: 80
        color: Theme.backdrop
        Rectangle { anchors.bottom: parent.bottom; width: parent.width; height: 1; color: Theme.line }
        Row {
            x: layout.x
            anchors.verticalCenter: parent.verticalCenter
            spacing: 11
            Image {
                width: 40; height: 40
                source: "qrc:/res/icons/brand-mark.png"
                sourceSize: Qt.size(88, 88)
                mipmap: true
            }
            Text {
                anchors.verticalCenter: parent.verticalCenter
                text: "Suslik Media"
                color: Theme.text
                font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 17
            }
        }
    }

    Item {
        id: layout
        anchors { top: header.bottom; bottom: parent.bottom; horizontalCenter: parent.horizontalCenter }
        width: Math.min(1320, parent.width - 2 * Math.max(32, parent.width * 0.045))
        readonly property real gap: Math.max(28, width * 0.035)

        Loader {
            anchors.verticalCenter: parent.verticalCenter
            x: intro.width + layout.gap
            width: layout.width - x
            height: Math.min(layout.height - 44, (layout.width - x) * 1.02)
            active: view.visible
            sourceComponent: LoginArtwork {}
        }

        Flickable {
            id: intro
            width: Math.min(548, layout.width * 0.49)
            height: Math.min(contentHeight, layout.height - 32)
            anchors.verticalCenter: parent.verticalCenter
            contentHeight: form.implicitHeight
            interactive: contentHeight > height
            boundsBehavior: Flickable.StopAtBounds
            clip: interactive

            Column {
                id: form
                width: intro.width

                Text {
                    width: parent.width
                    text: Ui.tx("login.hero_kicker")
                    color: Theme.muted
                    font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 13
                }
                Text {
                    topPadding: 9
                    text: Ui.tx("login.hero_title")
                    color: Theme.text
                    font.family: Theme.unbounded; font.weight: Font.Bold
                    font.pixelSize: Math.min(43, intro.width * 0.084)
                }
                Text {
                    text: Ui.tx("login.hero_accent")
                    color: Theme.accent
                    font.family: Theme.unbounded; font.weight: Font.Bold
                    font.pixelSize: Math.min(43, intro.width * 0.084)
                }
                Text {
                    width: parent.width
                    topPadding: 13; bottomPadding: 25
                    text: Ui.tx("login.hero_description")
                    color: Theme.muted
                    font.family: Theme.onest; font.pixelSize: 15
                    wrapMode: Text.WordWrap
                }

                Rectangle {
                    width: parent.width
                    height: card.implicitHeight + 40
                    radius: 17
                    border.color: "#303246"
                    gradient: Gradient {
                        GradientStop { position: 0; color: "#191B28" }
                        GradientStop { position: 1; color: "#141620" }
                    }

                    Column {
                        id: card
                        x: 20; y: 20
                        width: parent.width - 40
                        spacing: 13

                        Text {
                            width: parent.width
                            text: view.pairing ? Ui.tx("login.vhod_cherez_discord") : Ui.tx("login.sign_in_title")
                            color: Theme.text
                            font.family: Theme.unbounded; font.weight: Font.Medium; font.pixelSize: 18
                        }

                        Column {
                            width: parent.width
                            spacing: 12
                            visible: !view.pairing

                            LoginButton {
                                width: parent.width
                                text: Ui.tx("login.voyti_cherez_discord")
                                icon.name: "discord"
                                primary: true
                                enabled: !view.busy
                                onClicked: {
                                    view.pendingAction = "discord"
                                    view.error = ""
                                    pass.revealed = false
                                    lib.startDeviceAuth()
                                }
                            }

                            Row {
                                width: parent.width
                                Rectangle { width: (parent.width - divider.width) / 2; height: 1; color: Theme.line; anchors.verticalCenter: parent.verticalCenter }
                                Text {
                                    id: divider
                                    leftPadding: 12; rightPadding: 12
                                    text: Ui.tx("login.ili_po_parolyu")
                                    color: Theme.muted
                                    font.family: Theme.onest; font.pixelSize: 12
                                }
                                Rectangle { width: (parent.width - divider.width) / 2; height: 1; color: Theme.line; anchors.verticalCenter: parent.verticalCenter }
                            }

                            Field {
                                id: pass
                                width: parent.width
                                icon: "lock"
                                password: true
                                placeholder: Ui.tx("login.parol_dostupa")
                                placeholderColor: Theme.muted
                                trailingSpace: 32
                                input.activeFocusOnTab: true
                                input.readOnly: view.busy
                                onAccepted: view.submit()

                                Controls.Button {
                                    id: reveal
                                    anchors { right: parent.right; rightMargin: 5; verticalCenter: parent.verticalCenter }
                                    width: 34; height: 34
                                    padding: 0
                                    text: pass.revealed ? Ui.tx("login.hide_password") : Ui.tx("login.show_password")
                                    onClicked: pass.revealed = !pass.revealed
                                    background: Rectangle {
                                        radius: 8
                                        color: reveal.hovered || reveal.visualFocus ? Theme.accentSoft : "transparent"
                                        border.color: reveal.visualFocus ? Theme.accent : "transparent"
                                    }
                                    contentItem: Item {
                                        Icon {
                                            anchors.centerIn: parent
                                            name: pass.revealed ? "eyeOff" : "eye"
                                            size: 18
                                            color: reveal.hovered || reveal.visualFocus ? Theme.text : Theme.muted
                                        }
                                    }
                                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                                    Controls.ToolTip.visible: hovered
                                    Controls.ToolTip.delay: 450
                                    Controls.ToolTip.text: text
                                }
                            }

                            LoginButton {
                                width: parent.width
                                text: view.pendingAction === "password" ? Ui.tx("login.vypolnyaetsya_vhod") : Ui.tx("login.voyti")
                                enabled: !view.busy
                                onClicked: view.submit()
                            }
                        }

                        Column {
                            width: parent.width
                            spacing: 12
                            visible: view.pairing

                            Text {
                                width: parent.width
                                text: Ui.tx("login.podtverdite_v_brauzere")
                                color: Theme.muted
                                font.family: Theme.onest; font.pixelSize: 14
                                wrapMode: Text.WordWrap
                            }
                            Rectangle {
                                width: parent.width; height: 64
                                radius: 10; color: "#21243A"; border.color: Theme.accentEdge
                                Text {
                                    anchors.centerIn: parent
                                    text: lib.pairingCode
                                    color: Theme.text
                                    font.family: Theme.unbounded; font.weight: Font.Bold
                                    font.pixelSize: 28; font.letterSpacing: 4
                                }
                            }
                            Row {
                                width: parent.width
                                spacing: 10
                                LoginButton {
                                    width: parent.width - cancel.width - parent.spacing
                                    text: Ui.tx("login.otkryt_v_brauzere")
                                    primary: true
                                    onClicked: lib.openPairingPage()
                                }
                                LoginButton {
                                    id: cancel
                                    width: 102
                                    text: Ui.tx("login.otmena")
                                    onClicked: {
                                        view.error = ""
                                        lib.cancelDeviceAuth()
                                    }
                                }
                            }
                        }

                        Text {
                            visible: view.error !== ""
                            width: parent.width
                            text: view.error
                            textFormat: Text.PlainText
                            color: Theme.bad
                            font.family: Theme.onest; font.pixelSize: 14
                            wrapMode: Text.Wrap
                        }
                    }
                }
            }
        }
    }

    function submit() {
        if (busy) return
        if (pass.text.trim() === "") {
            error = Ui.tx("login.empty_password")
            pass.input.forceActiveFocus()
            return
        }
        pass.revealed = false
        pendingAction = "password"
        error = ""
        lib.login(pass.text)
    }

    component LoginButton: Controls.Button {
        id: button
        property bool primary: false
        implicitHeight: 44
        padding: 0
        opacity: enabled ? 1 : 0.55
        background: Rectangle {
            radius: 10
            border.color: button.visualFocus ? Theme.text : button.primary ? "#777AFF" : "#6D5E9D"
            gradient: Gradient {
                GradientStop {
                    position: 0
                    color: button.primary ? (button.down ? "#4C4ED1" : button.hovered ? "#6A70FF" : "#6268F4")
                                          : (button.down ? "#453965" : button.hovered ? "#6B5A9B" : "#594981")
                }
                GradientStop {
                    position: 1
                    color: button.primary ? (button.down ? "#443DB9" : button.hovered ? "#6159F6" : "#5148DA")
                                          : (button.down ? "#403456" : button.hovered ? "#5F5089" : "#4D406F")
                }
            }
        }
        contentItem: Item {
            Row {
                anchors.centerIn: parent
                spacing: 8
                Icon {
                    anchors.verticalCenter: parent.verticalCenter
                    visible: button.icon.name !== ""
                    name: button.icon.name
                    size: 21
                }
                Text {
                    text: button.text
                    color: Theme.text
                    font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 15
                }
            }
        }
        HoverHandler { cursorShape: button.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
    }
}
